package http

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"roob.re/ffxivapi"
	"roob.re/ffxivapi/lodestone"
)

type stubLodestoneClient struct {
	html  string
	err   error
	block bool // wait for the request context to end
	calls atomic.Int32
}

func (s *stubLodestoneClient) Request(query string) (io.ReadCloser, error) {
	return s.RequestContext(context.Background(), query)
}

func (s *stubLodestoneClient) RequestContext(ctx context.Context, query string) (io.ReadCloser, error) {
	s.calls.Add(1)
	if s.block {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.err != nil {
		return nil, s.err
	}
	return io.NopCloser(bytes.NewBufferString(s.html)), nil
}

const zeroResultsHTML = `<p class="parts__zero">None</p>`

func newTestAPI(client *stubLodestoneClient) *Api {
	return NewWithApi(&ffxivapi.FFXIVAPI{Lodestone: client})
}

func do(api *Api, method, target, key string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	if key != "" {
		req.Header.Set("X-Api-Key", key)
	}
	rec := httptest.NewRecorder()
	api.ServeHTTP(rec, req)
	return rec
}

func TestAPIKeyMethodAndPaginationValidation(t *testing.T) {
	api := newTestAPI(&stubLodestoneClient{html: zeroResultsHTML})
	api.SetAPIKey("secret-key")

	// Health check is public, for GET and HEAD (GET patterns cover HEAD)
	if rec := do(api, http.MethodGet, "/", ""); rec.Code != http.StatusOK || rec.Body.String() != "OK" {
		t.Fatalf("expected 200 OK on GET /, got %d %q", rec.Code, rec.Body.String())
	}
	if rec := do(api, http.MethodHead, "/", ""); rec.Code != http.StatusOK || rec.Body.Len() != 0 {
		t.Fatalf("expected 200 with empty body on HEAD /, got %d %q", rec.Code, rec.Body.String())
	}

	// Missing and wrong API keys rejected
	if rec := do(api, http.MethodGet, "/character/search?name=Cloud", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without API key, got %d", rec.Code)
	}
	if rec := do(api, http.MethodGet, "/character/search?name=Cloud", "secret-ke"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 with wrong API key, got %d", rec.Code)
	}

	// POST and HEAD rejected on GET-only scrape endpoints without calling upstream
	if rec := do(api, http.MethodPost, "/character/search?name=Cloud", "secret-key"); rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for POST, got %d", rec.Code)
	}
	client := &stubLodestoneClient{html: zeroResultsHTML}
	headAPI := newTestAPI(client)
	headAPI.SetAPIKey("secret-key")
	for _, target := range []string{"/character/search?name=Cloud", "/character/42"} {
		rec := do(headAPI, http.MethodHead, target, "secret-key")
		if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != http.MethodGet {
			t.Fatalf("expected 405 Allow: GET for HEAD %s, got %d Allow=%q", target, rec.Code, rec.Header().Get("Allow"))
		}
	}
	if got := client.calls.Load(); got != 0 {
		t.Fatalf("HEAD on scrape endpoints must not invoke upstream, got %d calls", got)
	}

	// Unauthenticated requests to nonexistent or wrong-method paths still get 401 (no route probing)
	if rec := do(api, http.MethodPost, "/does-not-exist", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauthenticated unknown route, got %d", rec.Code)
	}

	// Invalid pages rejected (including signed, leading-zero, and whitespace values)
	for _, page := range []string{"0", "21", "abc", "+1", "-1", "01", "%201", "1%20", "%20"} {
		if rec := do(api, http.MethodGet, "/character/search?name=Cloud&page="+page, "secret-key"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for page=%s, got %d", page, rec.Code)
		}
	}

	// Valid authorized paginated search returns structured payload
	rec := do(api, http.MethodGet, "/character/search?name=Cloud&page=1", "secret-key")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid authorized search, got %d", rec.Code)
	}
	var payload ffxivapi.SearchPageResult
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("failed to decode paginated JSON: %v", err)
	}
	if payload.Page != 1 || payload.TotalPages != 1 || len(payload.Results) != 0 {
		t.Fatalf("unexpected search response payload: %+v", payload)
	}
}

func TestNoAPIKeyConfiguredAllowsRequests(t *testing.T) {
	api := newTestAPI(&stubLodestoneClient{html: zeroResultsHTML})
	if rec := do(api, http.MethodGet, "/character/search?name=Cloud", ""); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 without a configured key, got %d", rec.Code)
	}
	api.SetAPIKey("k")
	api.SetAPIKey("") // clearing the key disables the check again
	if rec := do(api, http.MethodGet, "/character/search?name=Cloud", "anything"); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 after clearing the key, got %d", rec.Code)
	}
}

func TestCharacterIDValidation(t *testing.T) {
	cases := map[string]bool{
		"8165427":       true,
		"1":             true,
		"999999999999":  true,  // 12 digits
		"1234567890123": false, // 13 digits
		"-5":            false,
		"+5":            false,
		"0":             false,
		"08165427":      false,
		"12a":           false,
		"1_000":         false,
		"":              false,
	}
	for raw, want := range cases {
		if _, ok := parseCharacterID(raw); ok != want {
			t.Errorf("parseCharacterID(%q) ok = %v, want %v", raw, ok, want)
		}
	}

	api := newTestAPI(&stubLodestoneClient{err: lodestone.HTTPError(http.StatusNotFound)})
	for _, bad := range []string{"-5", "+5", "0", "08165427", "1234567890123", "12a"} {
		if rec := do(api, http.MethodGet, "/character/"+bad, ""); rec.Code != http.StatusBadRequest {
			t.Errorf("expected 400 for ID %q, got %d", bad, rec.Code)
		}
	}
	if rec := do(api, http.MethodGet, "/character/8165427", ""); rec.Code != http.StatusNotFound {
		t.Errorf("expected 404 for a Lodestone 404, got %d", rec.Code)
	}
}

func TestSearchNameValidation(t *testing.T) {
	api := newTestAPI(&stubLodestoneClient{html: zeroResultsHTML})

	// Valid FFXIV names (1-2 ASCII words with apostrophes/hyphens, <= 15 chars each) and valid worlds across all regions
	for _, target := range []string{
		"/character/search?name=Y%27shtola+Rhul&world=tonberry",
		"/character/search?name=G-raha+Tia&world=_dc_mana",
		"/character/search?name=Cloud&world=Faerie",
	} {
		if rec := do(api, http.MethodGet, target, ""); rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for valid query %q, got %d", target, rec.Code)
		}
	}

	// Reject junk queries, pure punctuation, non-ASCII scripts, over-long words, 3-word queries, and invalid worlds
	for _, target := range []string{
		"/character/search?name=" + strings.Repeat("a", 16),
		"/character/search?name=Cloud123",
		"/character/search?name=---",
		"/character/search?name=%27%27%27",
		"/character/search?name=%E3%82%AF%E3%83%A9%E3%82%A6%E3%83%89",
		"/character/search?name=Shin+Sakura+Extra",
		"/character/search?name=Cloud&world=NotAWorld",
		"/character/search?name=Cloud&world=_dc_FakeDC",
	} {
		if rec := do(api, http.MethodGet, target, ""); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid query %q, got %d", target, rec.Code)
		}
	}
}

func TestCharacterSummaryMode(t *testing.T) {
	const html = `<html><body>
		<p class="frame__chara__name">Shin Sakura</p>
		<p class="frame__chara__world">Faerie (Aether)</p>
		<div class="frame__chara__face"><img src="https://img2.finalfantasyxiv.com/f/avatar.jpg" /></div>
		<div class="character__detail__image"><a href="#"><img src="https://img2.finalfantasyxiv.com/f/portrait.jpg" /></a></div>
	</body></html>`
	api := newTestAPI(&stubLodestoneClient{html: html})

	rec := do(api, http.MethodGet, "/character/42?summary=1", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for summary mode, got %d", rec.Code)
	}
	var c ffxivapi.Character
	if err := json.Unmarshal(rec.Body.Bytes(), &c); err != nil {
		t.Fatalf("decode failed: %v", err)
	}
	if c.Name != "Shin Sakura" || c.World != "Faerie (Aether)" || c.Avatar != "https://img2.finalfantasyxiv.com/f/avatar.jpg" {
		t.Fatalf("unexpected summary character: %+v", c)
	}
	if c.Portrait != "" || len(c.ClassJobs) != 0 {
		t.Fatalf("expected summary mode to skip portrait and class jobs, got %+v", c)
	}
}

func TestCharacterRefreshParamBypassesCache(t *testing.T) {
	stub := &stubLodestoneClient{html: `<html><body>
		<p class="frame__chara__name">Old Name</p>
		<p class="frame__chara__world">Faerie (Aether)</p>
		<div class="frame__chara__face"><img src="https://img2.finalfantasyxiv.com/f/a.jpg" /></div>
	</body></html>`}
	xiv := &ffxivapi.FFXIVAPI{Lodestone: stub, CacheTTL: time.Hour, CacheMaxEntries: 10}
	api := NewWithApi(xiv)

	if rec := do(api, http.MethodGet, "/character/42?summary=1", ""); rec.Code != http.StatusOK {
		t.Fatalf("initial fetch failed: %d", rec.Code)
	}
	stub.html = `<html><body>
		<p class="frame__chara__name">New Name</p>
		<p class="frame__chara__world">Cactuar (Aether)</p>
		<div class="frame__chara__face"><img src="https://img2.finalfantasyxiv.com/f/b.jpg" /></div>
	</body></html>`

	rec := do(api, http.MethodGet, "/character/42?summary=1&refresh=1", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("refresh fetch failed: %d", rec.Code)
	}
	var c ffxivapi.Character
	if err := json.Unmarshal(rec.Body.Bytes(), &c); err != nil {
		t.Fatalf("decode failed: %v", err)
	}
	if c.Name != "New Name" || c.World != "Cactuar (Aether)" {
		t.Fatalf("expected refreshed character, got %+v", c)
	}
}

func TestUpstreamErrorMapping(t *testing.T) {
	cases := []struct {
		name        string
		err         error
		wantStatus  int
		retryAfter  string
		wantBlocked bool
	}{
		{"bot challenge", fmt.Errorf("wrapped: %w", &lodestone.BlockedError{Status: http.StatusAccepted}), http.StatusServiceUnavailable, "", true},
		{"rate limited", fmt.Errorf("wrapped: %w", lodestone.HTTPError(http.StatusTooManyRequests)), http.StatusTooManyRequests, "", false},
		{"throttle saturated", &lodestone.SaturatedError{RetryAfter: 2500 * time.Millisecond}, http.StatusServiceUnavailable, "3", false},
		{"bare saturated sentinel", fmt.Errorf("x: %w", lodestone.ErrThrottleSaturated), http.StatusServiceUnavailable, "5", false},
		{"timeout", fmt.Errorf("x: %w", context.DeadlineExceeded), http.StatusGatewayTimeout, "", false},
		{"parse", fmt.Errorf("x: %w", ffxivapi.ErrParse), http.StatusBadGateway, "", false},
		{"upstream 500", lodestone.HTTPError(http.StatusInternalServerError), http.StatusBadGateway, "", false},
		{"other", errors.New("boom"), http.StatusBadGateway, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			api := newTestAPI(&stubLodestoneClient{err: tc.err})
			for _, target := range []string{"/character/search?name=Cloud", "/character/42"} {
				rec := do(api, http.MethodGet, target, "")
				if rec.Code != tc.wantStatus {
					t.Fatalf("%s: expected %d, got %d", target, tc.wantStatus, rec.Code)
				}
				if got := rec.Header().Get("Retry-After"); got != tc.retryAfter {
					t.Fatalf("%s: Retry-After = %q, want %q", target, got, tc.retryAfter)
				}
				if got := rec.Header().Get("X-Lodestone-Blocked") == "1"; got != tc.wantBlocked {
					t.Fatalf("%s: X-Lodestone-Blocked present = %v, want %v", target, got, tc.wantBlocked)
				}
			}
		})
	}
}

func TestClientCancelWrites503(t *testing.T) {
	api := newTestAPI(&stubLodestoneClient{html: zeroResultsHTML})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := httptest.NewRequest(http.MethodGet, "/character/42", nil).WithContext(ctx)
	rec := httptest.NewRecorder()
	api.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for a cancelled client request, got %d", rec.Code)
	}
}

func TestRequestTimeoutBudget(t *testing.T) {
	api := newTestAPI(&stubLodestoneClient{block: true})
	api.SetRequestTimeout(20 * time.Millisecond)
	for _, target := range []string{"/character/search?name=Cloud", "/character/42"} {
		if rec := do(api, http.MethodGet, target, ""); rec.Code != http.StatusGatewayTimeout {
			t.Fatalf("%s: expected 504 once the request budget is spent, got %d", target, rec.Code)
		}
	}
}

type fakeCooldown struct{ until time.Time }

func (f fakeCooldown) CoolingDownUntil() time.Time { return f.until }

func TestHealthAndStatusEndpoints(t *testing.T) {
	api := newTestAPI(&stubLodestoneClient{html: zeroResultsHTML})
	api.SetAPIKey("secret-key")

	// /status requires API key authentication
	if rec := do(api, http.MethodGet, "/status", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauthenticated GET /status, got %d", rec.Code)
	}
	if rec := do(api, http.MethodGet, "/status", "wrong-key"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on wrong key GET /status, got %d", rec.Code)
	}

	// Expired cooldown -> both / and /status return 200 OK
	api.SetCooldownReporter(fakeCooldown{until: time.Now().Add(-time.Second)})
	if rec := do(api, http.MethodGet, "/", ""); rec.Code != http.StatusOK || rec.Body.String() != "OK" {
		t.Fatalf("expected 200 OK on GET / after cooldown expired, got %d %q", rec.Code, rec.Body.String())
	}
	if rec := do(api, http.MethodGet, "/status", "secret-key"); rec.Code != http.StatusOK || rec.Body.String() != "OK" {
		t.Fatalf("expected 200 OK on GET /status after cooldown expired, got %d %q", rec.Code, rec.Body.String())
	}

	// Active cooldown -> / MUST stay 200 OK (liveness), while /status returns 503 + Retry-After + RATE LIMITED
	api.SetCooldownReporter(fakeCooldown{until: time.Now().Add(10 * time.Second)})
	if rec := do(api, http.MethodGet, "/", ""); rec.Code != http.StatusOK || rec.Body.String() != "OK" {
		t.Fatalf("expected GET / to stay 200 OK during cooldown, got %d %q", rec.Code, rec.Body.String())
	}
	if rec := do(api, http.MethodHead, "/", ""); rec.Code != http.StatusOK || rec.Body.Len() != 0 {
		t.Fatalf("expected HEAD / to stay 200 with empty body during cooldown, got %d %q", rec.Code, rec.Body.String())
	}

	rec := do(api, http.MethodGet, "/status", "secret-key")
	if rec.Code != http.StatusServiceUnavailable || rec.Body.String() != "RATE LIMITED" {
		t.Fatalf("expected 503 RATE LIMITED on GET /status during cooldown, got %d %q", rec.Code, rec.Body.String())
	}
	if ra := rec.Header().Get("Retry-After"); ra != "10" && ra != "9" {
		t.Fatalf("unexpected Retry-After %q", ra)
	}

	headStatus := do(api, http.MethodHead, "/status", "secret-key")
	if headStatus.Code != http.StatusServiceUnavailable || headStatus.Body.Len() != 0 {
		t.Fatalf("expected 503 with empty body on HEAD /status during cooldown, got %d %q", headStatus.Code, headStatus.Body.String())
	}
	if ra := headStatus.Header().Get("Retry-After"); ra != "10" && ra != "9" {
		t.Fatalf("unexpected HEAD /status Retry-After %q", ra)
	}

	// Works with the real throttle as reporter
	api.SetCooldownReporter(&lodestone.ThrottledRoundTripper{})
	if rec := do(api, http.MethodHead, "/status", "secret-key"); rec.Code != http.StatusOK || rec.Body.Len() != 0 {
		t.Fatalf("expected 200 with empty body on HEAD /status with idle throttle, got %d %q", rec.Code, rec.Body.String())
	}

	// Active bot-challenge pause -> /status returns 503 BLOCKED with the blocked header
	api.SetCooldownReporter(fakeBlocked{until: time.Now().Add(10 * time.Minute)})
	blocked := do(api, http.MethodGet, "/status", "secret-key")
	if blocked.Code != http.StatusServiceUnavailable || blocked.Body.String() != "BLOCKED" || blocked.Header().Get("X-Lodestone-Blocked") != "1" {
		t.Fatalf("expected 503 BLOCKED with X-Lodestone-Blocked during block pause, got %d %q", blocked.Code, blocked.Body.String())
	}
}

type fakeBlocked struct{ until time.Time }

func (fakeBlocked) CoolingDownUntil() time.Time { return time.Time{} }
func (f fakeBlocked) BlockedUntil() time.Time   { return f.until }

func TestRateLimit429EmitsRetryAfterDuringCooldown(t *testing.T) {
	api := newTestAPI(&stubLodestoneClient{err: lodestone.HTTPError(http.StatusTooManyRequests)})
	api.SetCooldownReporter(fakeCooldown{until: time.Now().Add(15 * time.Second)})

	rec := do(api, http.MethodGet, "/character/42", "")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429, got %d", rec.Code)
	}
	if ra := rec.Header().Get("Retry-After"); ra != "15" && ra != "14" {
		t.Fatalf("expected Retry-After ~15 on 429 during cooldown, got %q", ra)
	}
}

type capturedRecord struct {
	level slog.Level
	msg   string
	text  string
}

type captureHandler struct {
	mu      sync.Mutex
	records []capturedRecord
}

func (h *captureHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h *captureHandler) Handle(_ context.Context, r slog.Record) error {
	var b strings.Builder
	b.WriteString(r.Message)
	r.Attrs(func(a slog.Attr) bool {
		b.WriteByte(' ')
		b.WriteString(a.Key)
		b.WriteByte('=')
		b.WriteString(a.Value.String())
		return true
	})
	h.mu.Lock()
	h.records = append(h.records, capturedRecord{level: r.Level, msg: r.Message, text: b.String()})
	h.mu.Unlock()
	return nil
}
func (h *captureHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *captureHandler) WithGroup(string) slog.Handler      { return h }

func TestLoggingLevelsAndRedaction(t *testing.T) {
	prev := slog.Default()
	cap := &captureHandler{}
	slog.SetDefault(slog.New(cap))
	t.Cleanup(func() { slog.SetDefault(prev) })

	urlErr := &url.Error{
		Op:  "Get",
		URL: "https://eu.finalfantasyxiv.com/lodestone/character/?page=1&q=SecretQuery&worldname=Faerie",
		Err: errors.New("connection reset"),
	}
	api := newTestAPI(&stubLodestoneClient{err: urlErr})
	api.SetAPIKey("expected-secret")

	// 1. Health probes (GET / and HEAD /) log at DEBUG, not INFO
	do(api, http.MethodGet, "/", "")
	do(api, http.MethodHead, "/", "")

	// 2. 401 logs at WARN and never logs the supplied key
	do(api, http.MethodGet, "/status", "wrong-secret-value-123")

	// 3. Upstream error redacts raw ?q=... search queries from logs
	if rec := do(api, http.MethodGet, "/character/search?name=SecretQuery&world=Faerie", "expected-secret"); rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 from upstream urlErr, got %d", rec.Code)
	}

	cap.mu.Lock()
	records := append([]capturedRecord(nil), cap.records...)
	cap.mu.Unlock()

	var sawHealthDebug, sawUnauthWarn, sawUpstreamErr bool
	for _, rec := range records {
		if strings.Contains(rec.text, "wrong-secret-value-123") {
			t.Fatalf("supplied API key leaked into log: %s", rec.text)
		}
		if strings.Contains(rec.text, "SecretQuery") || strings.Contains(rec.text, "q=") {
			t.Fatalf("raw search query leaked into log: %s", rec.text)
		}
		if rec.msg == "http request" && strings.Contains(rec.text, "path=/ ") {
			if rec.level != slog.LevelDebug {
				t.Fatalf("expected GET/HEAD / 200 to log at DEBUG, got %v (%s)", rec.level, rec.text)
			}
			sawHealthDebug = true
		}
		if rec.msg == "unauthenticated request" {
			if rec.level != slog.LevelWarn {
				t.Fatalf("expected 401 to log at WARN, got %v (%s)", rec.level, rec.text)
			}
			sawUnauthWarn = true
		}
		if rec.msg == "lodestone request failed" {
			sawUpstreamErr = true
		}
	}
	if !sawHealthDebug || !sawUnauthWarn || !sawUpstreamErr {
		t.Fatalf("missing expected log records: healthDebug=%v unauthWarn=%v upstreamErr=%v", sawHealthDebug, sawUnauthWarn, sawUpstreamErr)
	}
}
