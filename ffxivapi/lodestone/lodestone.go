package lodestone

import (
	"context"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"strings"
	"time"

	log "github.com/sirupsen/logrus"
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

// HTTPError is a non-200 status code from the lodestone server implemented as error
type HTTPError int

func (lhe HTTPError) Error() string {
	return fmt.Sprintf("lodestone returned status %d %s", lhe, http.StatusText(int(lhe)))
}

const LodestoneHTTPTimeout = 20 * time.Second

func CanonServerFromRegion(region string) string {
	return "https://" + region + ".finalfantasyxiv.com"
}

// HTTPClient uses an http.Client to connect to the Lodestone and retrieve data
type HTTPClient struct {
	Server     string
	HTTPClient *http.Client
}

func (hlp *HTTPClient) Request(query string) (io.ReadCloser, error) {
	return hlp.RequestContext(context.Background(), query)
}

func (hlp *HTTPClient) RequestContext(ctx context.Context, query string) (io.ReadCloser, error) {
	u := strings.TrimSuffix(hlp.Server, "/") + "/" + strings.TrimPrefix(query, "/")

	reqCtx, cancel := context.WithTimeout(ctx, LodestoneHTTPTimeout)
	request, err := http.NewRequestWithContext(reqCtx, http.MethodGet, u, nil)
	if err != nil {
		cancel()
		return nil, err
	}

	request.Header.Add("accept-language", "en-US,en;q=0.5")
	request.Header.Add("user-agent", "Mozilla/5.0 (Windows NT 10.0; WOW64; rv:77.0) Gecko/20100101 Firefox/81.0")
	request.Header.Add("DNT", "1")

	var response *http.Response
	var lastStatusCode int
	try := 1
	start := time.Now()
	for {
		response, err = hlp.HTTPClient.Do(request)
		if err != nil {
			cancel()
			if lastStatusCode != 0 && ctx.Err() == nil {
				return nil, HTTPError(lastStatusCode)
			}
			return nil, err
		}

		if response.StatusCode == http.StatusOK {
			break
		}

		// The body of a non-200 response is never used
		_ = response.Body.Close()
		lastStatusCode = response.StatusCode

		if !shouldRetry(response.StatusCode) || time.Since(start) > LodestoneHTTPTimeout {
			cancel()
			return nil, HTTPError(response.StatusCode)
		}

		// Linear backoff, wait between n and n+3 seconds where n is the attempt number
		wait := time.Second * time.Duration(retryMultiplier(response.StatusCode)*float64(1+rand.Intn(try+2)))
		log.Warnf("Lodestone replied with %d, retrying in %fs", response.StatusCode, wait.Seconds())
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
