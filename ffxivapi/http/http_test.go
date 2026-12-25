package http

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"roob.re/ffxivapi"
	"roob.re/ffxivapi/lodestone"
)

type stubLodestoneClient struct {
	html  string
	err   error
	block bool // wait for the request context to end
}

func (s *stubLodestoneClient) Request(query string) (io.ReadCloser, error) {
	return s.RequestContext(context.Background(), query)
}

func (s *stubLodestoneClient) RequestContext(ctx context.Context, query string) (io.ReadCloser, error) {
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
	if rec := do(api, http.MethodHead, "/", ""); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on HEAD /, got %d", rec.Code)
	}

	// Missing and wrong API keys rejected
	if rec := do(api, http.MethodGet, "/character/search?name=Cloud", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without API key, got %d", rec.Code)
	}
	if rec := do(api, http.MethodGet, "/character/search?name=Cloud", "secret-ke"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 with wrong API key, got %d", rec.Code)
	}

	// POST rejected on GET-only endpoint
	if rec := do(api, http.MethodPost, "/character/search?name=Cloud", "secret-key"); rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for POST, got %d", rec.Code)
	}

	// Unauthenticated requests to nonexistent or wrong-method paths still get 401 (no route probing)
	if rec := do(api, http.MethodPost, "/does-not-exist", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauthenticated unknown route, got %d", rec.Code)
	}

	// Invalid pages rejected
	for _, page := range []string{"0", "21", "abc"} {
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

	// Reject junk queries, non-ASCII scripts, over-long words, 3-word queries, and invalid worlds
	for _, target := range []string{
		"/character/search?name=" + strings.Repeat("a", 16),
		"/character/search?name=Cloud123",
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

func TestUpstreamErrorMapping(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		retryAfter string
	}{
		{"rate limited", fmt.Errorf("wrapped: %w", lodestone.HTTPError(http.StatusTooManyRequests)), http.StatusTooManyRequests, ""},
		{"throttle saturated", &lodestone.SaturatedError{RetryAfter: 2500 * time.Millisecond}, http.StatusServiceUnavailable, "3"},
		{"bare saturated sentinel", fmt.Errorf("x: %w", lodestone.ErrThrottleSaturated), http.StatusServiceUnavailable, "5"},
		{"timeout", fmt.Errorf("x: %w", context.DeadlineExceeded), http.StatusGatewayTimeout, ""},
		{"parse", fmt.Errorf("x: %w", ffxivapi.ErrParse), http.StatusBadGateway, ""},
		{"upstream 500", lodestone.HTTPError(http.StatusInternalServerError), http.StatusBadGateway, ""},
		{"other", errors.New("boom"), http.StatusBadGateway, ""},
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

func TestHealthReportsCooldown(t *testing.T) {
	api := newTestAPI(&stubLodestoneClient{html: zeroResultsHTML})
	api.SetAPIKey("secret-key")

	api.SetCooldownReporter(fakeCooldown{until: time.Now().Add(-time.Second)})
	if rec := do(api, http.MethodGet, "/", ""); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 after cooldown expired, got %d", rec.Code)
	}

	api.SetCooldownReporter(fakeCooldown{until: time.Now().Add(10 * time.Second)})
	rec := do(api, http.MethodGet, "/", "")
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 during cooldown, got %d", rec.Code)
	}
	if ra := rec.Header().Get("Retry-After"); ra != "10" && ra != "9" {
		t.Fatalf("unexpected Retry-After %q", ra)
	}

	// Works with the real throttle as reporter
	api.SetCooldownReporter(&lodestone.ThrottledRoundTripper{})
	if rec := do(api, http.MethodHead, "/", ""); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 with an idle throttle, got %d", rec.Code)
	}
}
