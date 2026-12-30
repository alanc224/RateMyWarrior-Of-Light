package handler

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

func resetHandlerForTest() {
	initOnce = sync.Once{}
	api = nil
	initErr = nil
}

func TestRestoreRewrittenRequest(t *testing.T) {
	tests := []struct {
		name      string
		target    string
		wantPath  string
		wantQuery string
	}{
		{
			name:      "root rewrite",
			target:    "/api/proxy?__path=/",
			wantPath:  "/",
			wantQuery: "",
		},
		{
			name:      "double slash root rewrite",
			target:    "/api/proxy?__path=//",
			wantPath:  "/",
			wantQuery: "",
		},
		{
			name:      "status rewrite",
			target:    "/api/proxy?__path=/status",
			wantPath:  "/status",
			wantQuery: "",
		},
		{
			name:      "double slash status rewrite",
			target:    "/api/proxy?__path=//status",
			wantPath:  "/status",
			wantQuery: "",
		},
		{
			name:      "search rewrite preserves query params",
			target:    "/api/proxy?__path=/character/search&name=Cloud&world=Odin&page=2",
			wantPath:  "/character/search",
			wantQuery: "name=Cloud&page=2&world=Odin",
		},
		{
			name:      "direct entrypoint defaults to root",
			target:    "/api/proxy",
			wantPath:  "/",
			wantQuery: "",
		},
		{
			name:      "preserved path still strips internal param",
			target:    "/status?__path=/status&foo=bar",
			wantPath:  "/status",
			wantQuery: "foo=bar",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tc.target, nil)
			got := restoreRewrittenRequest(req)
			if got.URL.Path != tc.wantPath {
				t.Fatalf("path = %q, want %q", got.URL.Path, tc.wantPath)
			}
			if got.URL.RawQuery != tc.wantQuery {
				t.Fatalf("query = %q, want %q", got.URL.RawQuery, tc.wantQuery)
			}
		})
	}
}

func TestHandlerAuthAndRoutes(t *testing.T) {
	t.Cleanup(resetHandlerForTest)
	t.Setenv("FFXIVAPI_KEY", "test-secret-key")
	t.Setenv("FFXIVAPI_ALLOW_ANONYMOUS", "")

	// Public root liveness check via rewrite
	rec := httptest.NewRecorder()
	Handler(rec, httptest.NewRequest(http.MethodGet, "/api/proxy?__path=/", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "OK" {
		t.Fatalf("GET / via rewrite = %d %q, want 200 OK", rec.Code, rec.Body.String())
	}

	// /status without key -> 401
	rec = httptest.NewRecorder()
	Handler(rec, httptest.NewRequest(http.MethodGet, "/api/proxy?__path=/status", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("GET /status without key = %d, want 401", rec.Code)
	}

	// /status with key -> 200 OK
	req := httptest.NewRequest(http.MethodGet, "/api/proxy?__path=/status", nil)
	req.Header.Set("X-Api-Key", "test-secret-key")
	rec = httptest.NewRecorder()
	Handler(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != "OK" {
		t.Fatalf("GET /status with key = %d %q, want 200 OK", rec.Code, rec.Body.String())
	}
}

func TestHandlerFailsClosedWithoutAPIKey(t *testing.T) {
	t.Cleanup(resetHandlerForTest)
	t.Setenv("FFXIVAPI_KEY", "")
	t.Setenv("FFXIVAPI_ALLOW_ANONYMOUS", "")

	rec := httptest.NewRecorder()
	Handler(rec, httptest.NewRequest(http.MethodGet, "/api/proxy?__path=/", nil))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 when FFXIVAPI_KEY is missing, got %d", rec.Code)
	}
}
