package lodestone

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestHTTPClient_NilHTTPClientFallsBackToDefault(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		_, _ = rw.Write([]byte("hello " + r.URL.Path))
	}))
	defer srv.Close()

	client := &HTTPClient{Server: srv.URL}
	body, err := client.Request("/lodestone/character/1/")
	if err != nil {
		t.Fatalf("request with nil HTTPClient failed: %v", err)
	}
	defer body.Close()
	b, _ := io.ReadAll(body)
	if string(b) != "hello /lodestone/character/1/" {
		t.Fatalf("unexpected body %q", b)
	}
	client.Invalidate("/lodestone/character/1/") // must not panic without a caching transport
}

func TestHTTPClient_UserAgentIsConsistent(t *testing.T) {
	var ua string
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		ua = r.Header.Get("User-Agent")
	}))
	defer srv.Close()

	body, err := (&HTTPClient{Server: srv.URL, HTTPClient: srv.Client()}).Request("/")
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	_ = body.Close()
	if !strings.Contains(ua, "rv:140.0") || !strings.Contains(ua, "Firefox/140.0") {
		t.Fatalf("expected matching rv and Firefox versions, got %q", ua)
	}
}

func TestHTTPClient_InvalidateReachesCache(t *testing.T) {
	var calls int32
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		_, _ = rw.Write([]byte("page"))
	}))
	defer srv.Close()

	cache := &CacheRoundTripper{MaxAge: time.Minute, RoundTripper: srv.Client().Transport}
	client := &HTTPClient{Server: srv.URL + "/", HTTPClient: &http.Client{Transport: cache}}
	const query = "/lodestone/character/?page=1&q=shin+sakura&worldname="

	fetch := func() {
		t.Helper()
		body, err := client.Request(query)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		_, _ = io.ReadAll(body)
		_ = body.Close()
	}
	fetch()
	fetch()
	if got := atomic.LoadInt32(&calls); got != 1 {
		t.Fatalf("expected cache hit, got %d upstream calls", got)
	}
	client.Invalidate(query)
	fetch()
	if got := atomic.LoadInt32(&calls); got != 2 {
		t.Fatalf("expected refetch after Invalidate, got %d upstream calls", got)
	}
}

func TestRedirectPolicy(t *testing.T) {
	server, _ := url.Parse("https://eu.finalfantasyxiv.com")
	policy := RedirectPolicy(server)
	mk := func(raw string) *http.Request {
		r, _ := http.NewRequest(http.MethodGet, raw, nil)
		return r
	}

	if err := policy(mk("https://eu.finalfantasyxiv.com/lodestone/character/1/"), []*http.Request{mk("https://eu.finalfantasyxiv.com/x")}); err != nil {
		t.Fatalf("same-host redirect rejected: %v", err)
	}
	if err := policy(mk("https://evil.example/"), nil); err == nil {
		t.Fatal("cross-host redirect allowed")
	}
	if err := policy(mk("http://eu.finalfantasyxiv.com/"), nil); err == nil {
		t.Fatal("scheme-downgrade redirect allowed")
	}
	via := make([]*http.Request, MaxRedirects)
	if err := policy(mk("https://eu.finalfantasyxiv.com/"), via); err == nil {
		t.Fatal("redirect beyond the hop limit allowed")
	}
	if err := RedirectPolicy(nil)(mk("https://eu.finalfantasyxiv.com/"), nil); err == nil {
		t.Fatal("RedirectPolicy(nil) should reject redirects instead of panicking")
	}
	if err := policy(nil, nil); err == nil {
		t.Fatal("nil request should be rejected")
	}
	if err := policy(&http.Request{}, nil); err == nil {
		t.Fatal("nil request URL should be rejected")
	}
}

func TestHTTPClient_FailsFastOn429WhenRetryAfterExceedsDeadline(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		rw.Header().Set("Retry-After", "30")
		rw.WriteHeader(http.StatusTooManyRequests)
	}))
	defer srv.Close()

	client := &HTTPClient{Server: srv.URL, HTTPClient: srv.Client()}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	start := time.Now()
	_, err := client.RequestContext(ctx, "/lodestone/character/1/")
	var herr HTTPError
	if !errors.As(err, &herr) || herr != http.StatusTooManyRequests {
		t.Fatalf("expected HTTPError(429), got %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("expected immediate fail-fast on long Retry-After, took %v", elapsed)
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("expected 1 upstream hit without retrying past deadline, got %d", got)
	}
}

func TestHTTPClient_RedactsQueryInURLError(t *testing.T) {
	client := &HTTPClient{
		Server: "https://example.test",
		HTTPClient: &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return nil, errors.New("dial failure")
			}),
		},
	}
	_, err := client.RequestContext(context.Background(), "/lodestone/character/?page=1&q=SuperSecretQuery")
	if err == nil {
		t.Fatal("expected error")
	}
	if strings.Contains(err.Error(), "SuperSecretQuery") || strings.Contains(err.Error(), "q=") {
		t.Fatalf("expected query string to be redacted from error, got %q", err.Error())
	}
}

func TestHTTPClient_BotChallenge202IsNotRetried(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		rw.Header().Set("X-Amzn-Waf-Action", "challenge")
		rw.WriteHeader(http.StatusAccepted)
		_, _ = rw.Write([]byte("<html>challenge</html>"))
	}))
	defer srv.Close()

	client := &HTTPClient{Server: srv.URL, HTTPClient: srv.Client()}
	_, err := client.RequestContext(context.Background(), "/lodestone/character/?q=cloud")
	if !errors.Is(err, ErrBlocked) {
		t.Fatalf("expected ErrBlocked, got %v", err)
	}
	var herr HTTPError
	if !errors.As(err, &herr) || herr != http.StatusAccepted {
		t.Fatalf("expected BlockedError to unwrap to HTTPError(202), got %v", err)
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("expected exactly 1 upstream hit (no retry on 202), got %d", got)
	}
}

func TestHTTPClient_Forbidden403IsTreatedAsBlockedWithoutRetry(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		rw.Header().Set("Server", "CloudFront")
		rw.WriteHeader(http.StatusForbidden)
	}))
	defer srv.Close()

	client := &HTTPClient{Server: srv.URL, HTTPClient: srv.Client()}
	_, err := client.RequestContext(context.Background(), "/lodestone/character/?q=cloud")
	if !errors.Is(err, ErrBlocked) {
		t.Fatalf("expected ErrBlocked on 403, got %v", err)
	}
	var herr HTTPError
	if !errors.As(err, &herr) || herr != http.StatusForbidden {
		t.Fatalf("expected BlockedError unwrapping to HTTPError(403), got %v", err)
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("expected 1 upstream hit (no retry on 403), got %d", got)
	}
}
