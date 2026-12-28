package lodestone

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Client is an object capable of returning HTML from the Lodestone
type Client interface {
	// Request returns an io.ReadCloser from which the HTML response associated to the given query can be read
	Request(query string) (io.ReadCloser, error)
}

// ContextClient is an optional extension of Client that honors context cancellation.
type ContextClient interface {
	RequestContext(ctx context.Context, query string) (io.ReadCloser, error)
}

// Invalidator is an optional extension of Client that drops any cached copy of the response for
// the given query, so a page that turned out to be unparseable is refetched next time.
type Invalidator interface {
	Invalidate(query string)
}

// HTTPError is a non-200 status code from the lodestone server implemented as error
type HTTPError int

func (lhe HTTPError) Error() string {
	return fmt.Sprintf("lodestone returned status %d %s", lhe, http.StatusText(int(lhe)))
}

// ErrBlocked is matched (via errors.Is) when the Lodestone's edge protection answered with a
// bot challenge (HTTP 202 Accepted) instead of the requested page. Such responses are never retried.
var ErrBlocked = errors.New("lodestone edge protection blocked the request")

// BlockedError reports a bot-challenge response. It matches ErrBlocked via errors.Is and unwraps
// to the HTTPError carrying the upstream status.
type BlockedError struct {
	Status int
}

func (e *BlockedError) Error() string {
	return fmt.Sprintf("%v (status %d %s)", ErrBlocked, e.Status, http.StatusText(e.Status))
}

func (e *BlockedError) Is(target error) bool { return target == ErrBlocked }

func (e *BlockedError) Unwrap() error { return HTTPError(e.Status) }

const (
	LodestoneHTTPTimeout  = 20 * time.Second
	maxErrorBodyDrainSize = 64 << 10 // 64 KiB cap when draining non-200 bodies for keep-alive reuse
	// MaxRedirects is the maximum number of redirect hops followed by RedirectPolicy.
	MaxRedirects = 5

	userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0"
)

func CanonServerFromRegion(region string) string {
	return "https://" + strings.ToLower(strings.TrimSpace(region)) + ".finalfantasyxiv.com"
}

// RedirectPolicy returns an http.Client CheckRedirect function that only follows up to MaxRedirects
// redirects that stay on the same scheme and host as server.
func RedirectPolicy(server *url.URL) func(req *http.Request, via []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		if server == nil || server.Scheme == "" || server.Host == "" {
			return errors.New("refusing redirect: no allowed server configured")
		}
		if req == nil || req.URL == nil {
			return errors.New("refusing redirect: missing request URL")
		}
		if len(via) >= MaxRedirects {
			return fmt.Errorf("stopped after %d redirects", MaxRedirects)
		}
		if !strings.EqualFold(req.URL.Scheme, server.Scheme) || !strings.EqualFold(req.URL.Host, server.Host) {
			return fmt.Errorf("refusing redirect to %s://%s (only %s://%s allowed)", req.URL.Scheme, req.URL.Host, server.Scheme, server.Host)
		}
		return nil
	}
}

func stripURLQuery(raw string) string {
	if parsed, err := url.Parse(raw); err == nil {
		parsed.RawQuery = ""
		parsed.Fragment = ""
		return parsed.String()
	}
	before, _, _ := strings.Cut(raw, "?")
	return before
}

// sanitizeURLError strips query strings from *url.Error so raw search terms are not logged downstream.
func sanitizeURLError(err error) error {
	var uerr *url.Error
	if errors.As(err, &uerr) && strings.Contains(uerr.URL, "?") {
		if top, ok := err.(*url.Error); ok {
			sanitized := *top
			sanitized.URL = stripURLQuery(sanitized.URL)
			return &sanitized
		}
	}
	return err
}

// HTTPClient uses an http.Client to connect to the Lodestone and retrieve data
type HTTPClient struct {
	Server     string
	HTTPClient *http.Client
}

func (hlp *HTTPClient) Request(query string) (io.ReadCloser, error) {
	return hlp.RequestContext(context.Background(), query)
}

func (hlp *HTTPClient) client() *http.Client {
	if hlp.HTTPClient != nil {
		return hlp.HTTPClient
	}
	return http.DefaultClient
}

func (hlp *HTTPClient) url(query string) string {
	return strings.TrimSuffix(hlp.Server, "/") + "/" + strings.TrimPrefix(query, "/")
}

// Invalidate drops the cached response for query when the underlying transport supports it.
func (hlp *HTTPClient) Invalidate(query string) {
	inv, ok := hlp.client().Transport.(interface{ Invalidate(url string) })
	if !ok {
		return
	}
	// Normalize the same way http.NewRequest does so the key matches the cache's rq.URL.String()
	parsed, err := url.Parse(hlp.url(query))
	if err != nil {
		return
	}
	inv.Invalidate(parsed.String())
}

func (hlp *HTTPClient) RequestContext(ctx context.Context, query string) (io.ReadCloser, error) {
	u := hlp.url(query)
	client := hlp.client()

	reqCtx, cancel := context.WithTimeout(ctx, LodestoneHTTPTimeout)
	request, err := http.NewRequestWithContext(reqCtx, http.MethodGet, u, nil)
	if err != nil {
		cancel()
		return nil, fmt.Errorf("building lodestone request: %w", err)
	}

	request.Header.Add("accept-language", "en-US,en;q=0.5")
	request.Header.Add("user-agent", userAgent)
	request.Header.Add("DNT", "1")

	var response *http.Response
	var lastStatusCode int
	try := 1
	for {
		response, err = client.Do(request)
		if err != nil {
			cancel()
			// A retry that ran out of time reports the upstream status that caused the retry
			if lastStatusCode != 0 && ctx.Err() == nil &&
				(errors.Is(err, context.DeadlineExceeded) || errors.Is(err, ErrThrottleSaturated)) {
				return nil, HTTPError(lastStatusCode)
			}
			return nil, sanitizeURLError(err)
		}

		if response.StatusCode == http.StatusOK {
			break
		}

		// Drain a bounded prefix before closing so HTTP/1.1 keep-alive connections can be reused
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxErrorBodyDrainSize))
		_ = response.Body.Close()
		lastStatusCode = response.StatusCode

		// A 202 or 403 on a plain page GET is edge bot protection, not a page; fail fast and log
		// diagnostic headers so operators can see what is answering.
		if isBlockStatus(response.StatusCode) {
			cancel()
			slog.Warn("lodestone answered with a bot challenge instead of the page; not retrying",
				"status", response.StatusCode,
				"wafAction", response.Header.Get("X-Amzn-Waf-Action"),
				"cfMitigated", response.Header.Get("Cf-Mitigated"),
				"server", response.Header.Get("Server"),
				"contentType", response.Header.Get("Content-Type"),
			)
			return nil, &BlockedError{Status: response.StatusCode}
		}

		if !shouldRetry(response.StatusCode) {
			cancel()
			return nil, HTTPError(response.StatusCode)
		}

		// Linear jittered backoff: (try .. try+2) seconds scaled by status severity
		wait := time.Second * time.Duration(retryMultiplier(response.StatusCode)*float64(try+rand.IntN(3)))
		now := time.Now()
		retryAfterHeader := strings.TrimSpace(response.Header.Get("Retry-After"))
		if response.StatusCode == http.StatusTooManyRequests ||
			(response.StatusCode == http.StatusServiceUnavailable && retryAfterHeader != "") {
			if ra := parseRetryAfter(retryAfterHeader, now); ra > wait {
				wait = ra
			}
		}
		if br, ok := client.Transport.(interface{ BlockedUntil() time.Time }); ok {
			if rem := time.Until(br.BlockedUntil()); rem > 0 {
				cancel()
				return nil, &PausedError{Remaining: rem}
			}
		}
		if cr, ok := client.Transport.(interface{ CoolingDownUntil() time.Time }); ok {
			if rem := time.Until(cr.CoolingDownUntil()); rem > wait {
				wait = rem
			}
		}
		if deadline, ok := reqCtx.Deadline(); ok && now.Add(wait+MinRequestBudget).After(deadline) {
			cancel()
			return nil, HTTPError(lastStatusCode)
		}

		slog.Warn("lodestone transient status, retrying", "status", response.StatusCode, "wait", wait.String())
		timer := time.NewTimer(wait)
		select {
		case <-timer.C:
		case <-reqCtx.Done():
			timer.Stop()
			cancel()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, HTTPError(lastStatusCode)
		}
		try++
	}

	return &cancelOnCloseBody{ReadCloser: response.Body, cancel: cancel}, nil
}

type cancelOnCloseBody struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (b *cancelOnCloseBody) Close() error {
	defer b.cancel()
	return b.ReadCloser.Close()
}

// shouldRetry returns whether the non-200 status code is considered transient, and therefore the request should be retried
func shouldRetry(statusCode int) bool {
	switch statusCode {
	case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	default:
		return false
	}
}

// retryMultiplier returns a factor for the naive linear backoff algorithm
func retryMultiplier(statusCode int) float64 {
	switch statusCode {
	case http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return 2
	case http.StatusBadGateway:
		return 3
	default:
		return 1
	}
}
