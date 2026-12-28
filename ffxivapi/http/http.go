package http

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"roob.re/ffxivapi"
	"roob.re/ffxivapi/lodestone"
)

const (
	maxNameLength        = 40 // runes
	maxWorldLength       = 30 // runes
	maxCharacterIDDigits = 12

	// defaultRequestTimeout bounds a whole request (all Lodestone fetches, retries and throttle waits)
	// so it finishes before the Express caller's 30s abort.
	defaultRequestTimeout = 25 * time.Second
	defaultRetryAfter     = 5 * time.Second
)

// CooldownReporter reports until when outgoing Lodestone requests are paused after an upstream 429/503.
// *lodestone.ThrottledRoundTripper implements it.
type CooldownReporter interface {
	CoolingDownUntil() time.Time
}

type Api struct {
	handler        http.Handler
	xivapi         *ffxivapi.FFXIVAPI
	apiKeyDigest   *[sha256.Size]byte
	cooldown       CooldownReporter
	requestTimeout time.Duration
}

func NewWithApi(api *ffxivapi.FFXIVAPI) *Api {
	h := &Api{xivapi: api, requestTimeout: defaultRequestTimeout}

	mux := http.NewServeMux()
	// Unauthenticated liveness probe (always 200 OK; GET patterns also match HEAD).
	mux.HandleFunc("GET /{$}", h.health)
	// Authenticated throttle readiness check (200 OK, or 503 + Retry-After during cooldown).
	mux.HandleFunc("GET /status", h.status)
	mux.HandleFunc("GET /character/search", h.search)
	mux.HandleFunc("GET /character/{id}", h.character)

	// Top-level middleware wraps every request including 404/405 responses
	h.handler = h.middleware(mux)
	return h
}

func (h *Api) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	h.handler.ServeHTTP(rw, r)
}

// SetAPIKey requires every request except the health check to send this key in the X-Api-Key header.
// An empty key disables the check.
func (h *Api) SetAPIKey(key string) {
	if key == "" {
		h.apiKeyDigest = nil
		return
	}
	digest := sha256.Sum256([]byte(key))
	h.apiKeyDigest = &digest
}

// SetCooldownReporter makes /status report an upstream rate-limit cooldown and attaches
// Retry-After headers to 429 responses while a cooldown is active.
func (h *Api) SetCooldownReporter(c CooldownReporter) {
	h.cooldown = c
}

// SetRequestTimeout overrides the per-request time budget (default 25s).
func (h *Api) SetRequestTimeout(d time.Duration) {
	if d > 0 {
		h.requestTimeout = d
	}
}

// statusWriter records the status code written by a handler for request logging.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

func (w *statusWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *statusWriter) written() bool {
	return w.status != 0
}

func (h *Api) authorized(r *http.Request) bool {
	if h.apiKeyDigest == nil || (r.URL.Path == "/" && (r.Method == http.MethodGet || r.Method == http.MethodHead)) {
		return true
	}
	// Comparing fixed-size digests avoids leaking the key length through timing
	provided := sha256.Sum256([]byte(r.Header.Get("X-Api-Key")))
	return subtle.ConstantTimeCompare(provided[:], h.apiKeyDigest[:]) == 1
}

// middleware enforces the API key and logs every request with its status and latency.
// Successful liveness probes on / are logged at debug level to avoid flooding production logs,
// while 401 API-key failures are logged at warn level (without ever logging the supplied key).
func (h *Api) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: rw}

		authed := h.authorized(r)
		if authed {
			next.ServeHTTP(sw, r)
		} else {
			sw.WriteHeader(http.StatusUnauthorized)
		}

		status := sw.status
		if status == 0 {
			status = http.StatusOK
		}
		latency := time.Since(start).Round(time.Millisecond).String()
		if !authed {
			slog.Warn("unauthenticated request",
				"method", r.Method,
				"path", r.URL.Path,
				"status", status,
				"latency", latency,
			)
			return
		}
		if r.URL.Path == "/" && (r.Method == http.MethodGet || r.Method == http.MethodHead) && status == http.StatusOK {
			slog.Debug("http request",
				"method", r.Method,
				"path", r.URL.Path,
				"status", status,
				"latency", latency,
			)
			return
		}
		slog.Info("http request",
			"method", r.Method,
			"path", r.URL.Path,
			"status", status,
			"latency", latency,
		)
	})
}

func retryAfterSeconds(d time.Duration) string {
	secs := int(math.Ceil(d.Seconds()))
	if secs < 1 {
		secs = 1
	}
	return strconv.Itoa(secs)
}

func (h *Api) cooldownRemaining() time.Duration {
	if h.cooldown == nil {
		return 0
	}
	if remaining := time.Until(h.cooldown.CoolingDownUntil()); remaining > 0 {
		return remaining
	}
	return 0
}

// blockedRemaining reports how much longer requests stay paused after a Lodestone bot challenge.
func (h *Api) blockedRemaining() time.Duration {
	b, ok := h.cooldown.(interface{ BlockedUntil() time.Time })
	if !ok {
		return 0
	}
	if remaining := time.Until(b.BlockedUntil()); remaining > 0 {
		return remaining
	}
	return 0
}

// health is the public container liveness probe. It always returns 200 OK so an upstream
// Lodestone cooldown never triggers platform restarts that would wipe the in-memory cache.
func (h *Api) health(rw http.ResponseWriter, r *http.Request) {
	rw.Header().Set("Content-Type", "text/plain; charset=utf-8")
	rw.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = rw.Write([]byte("OK"))
}

// status is the authenticated throttle readiness endpoint used by the Express backend.
func (h *Api) status(rw http.ResponseWriter, r *http.Request) {
	rw.Header().Set("Content-Type", "text/plain; charset=utf-8")
	if remaining := h.blockedRemaining(); remaining > 0 {
		rw.Header().Set("Retry-After", retryAfterSeconds(remaining))
		rw.Header().Set("X-Lodestone-Blocked", "1")
		rw.WriteHeader(http.StatusServiceUnavailable)
		if r.Method != http.MethodHead {
			_, _ = rw.Write([]byte("BLOCKED"))
		}
		return
	}
	if remaining := h.cooldownRemaining(); remaining > 0 {
		rw.Header().Set("Retry-After", retryAfterSeconds(remaining))
		rw.WriteHeader(http.StatusServiceUnavailable)
		if r.Method != http.MethodHead {
			_, _ = rw.Write([]byte("RATE LIMITED"))
		}
		return
	}
	rw.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = rw.Write([]byte("OK"))
	}
}

// redactError strips raw query strings from embedded *url.Error URLs before logging.
func redactError(err error) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	var uerr *url.Error
	if errors.As(err, &uerr) && strings.Contains(uerr.URL, "?") {
		redactedURL := uerr.URL
		if parsed, parseErr := url.Parse(uerr.URL); parseErr == nil {
			parsed.RawQuery = ""
			parsed.Fragment = ""
			redactedURL = parsed.String()
		} else if before, _, found := strings.Cut(uerr.URL, "?"); found {
			redactedURL = before
		}
		msg = strings.ReplaceAll(msg, uerr.URL, redactedURL)
	}
	return msg
}

// upstreamError logs genuine upstream failures and returns an appropriate status code to the caller.
func (h *Api) upstreamError(rw http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() != nil || errors.Is(err, context.Canceled) {
		// The client went away (or the server is shutting down); don't report a misleading 200
		slog.Debug("request cancelled", "method", r.Method, "path", r.URL.Path, "error", redactError(err))
		if sw, ok := rw.(*statusWriter); !ok || !sw.written() {
			rw.WriteHeader(http.StatusServiceUnavailable)
		}
		return
	}

	var herr lodestone.HTTPError
	var serr *lodestone.SaturatedError
	switch {
	case errors.Is(err, ffxivapi.ErrInvalidQuery):
		http.Error(rw, err.Error(), http.StatusBadRequest)
	case errors.As(err, &herr) && herr == http.StatusTooManyRequests:
		slog.Warn("lodestone rate limited", "method", r.Method, "path", r.URL.Path, "status", int(herr), "error", redactError(err))
		if remaining := h.cooldownRemaining(); remaining > 0 {
			rw.Header().Set("Retry-After", retryAfterSeconds(remaining))
		}
		http.Error(rw, "lodestone rate limit reached", http.StatusTooManyRequests)
	case errors.Is(err, lodestone.ErrBlocked):
		slog.Warn("lodestone blocked automated request", "method", r.Method, "path", r.URL.Path, "error", redactError(err))
		// No Retry-After: a bot challenge won't clear by waiting, so callers must not auto-retry.
		rw.Header().Set("X-Lodestone-Blocked", "1")
		if remaining := h.blockedRemaining(); remaining > 0 {
			rw.Header().Set("X-Lodestone-Block-Seconds", retryAfterSeconds(remaining))
		}
		http.Error(rw, "lodestone blocked automated request", http.StatusServiceUnavailable)
	case errors.Is(err, lodestone.ErrThrottleSaturated):
		slog.Warn("lodestone throttle saturated", "method", r.Method, "path", r.URL.Path, "error", redactError(err))
		retryAfter := defaultRetryAfter
		if errors.As(err, &serr) && serr.RetryAfter > 0 {
			retryAfter = serr.RetryAfter
		}
		rw.Header().Set("Retry-After", retryAfterSeconds(retryAfter))
		http.Error(rw, "lodestone request queue saturated", http.StatusServiceUnavailable)
	case errors.Is(err, context.DeadlineExceeded):
		slog.Error("lodestone request timeout", "method", r.Method, "path", r.URL.Path, "error", redactError(err))
		http.Error(rw, "upstream lodestone timeout", http.StatusGatewayTimeout)
	default:
		slog.Error("lodestone request failed", "method", r.Method, "path", r.URL.Path, "error", redactError(err))
		http.Error(rw, "upstream lodestone error", http.StatusBadGateway)
	}
}

func writeJSON(rw http.ResponseWriter, r *http.Request, v any) {
	rw.Header().Set("Content-Type", "application/json")
	if r.Method == http.MethodHead {
		rw.WriteHeader(http.StatusOK)
		return
	}
	if err := json.NewEncoder(rw).Encode(v); err != nil {
		slog.Error("encoding response failed", "error", err)
	}
}

// parseCharacterID accepts 1-12 ASCII digits without sign or leading zero.
func parseCharacterID(raw string) (int, bool) {
	if raw == "" || len(raw) > maxCharacterIDDigits || raw[0] == '0' {
		return 0, false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	id, err := strconv.Atoi(raw)
	if err != nil || id <= 0 {
		return 0, false
	}
	return id, true
}

// parseSearchPage accepts 1..MaxSearchPages as plain ASCII digits (no sign, whitespace, or leading zero).
func parseSearchPage(raw string) (int, bool) {
	if raw == "" || raw[0] == '0' {
		return 0, false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	page, err := strconv.Atoi(raw)
	if err != nil || page < 1 || page > ffxivapi.MaxSearchPages {
		return 0, false
	}
	return page, true
}

func (h *Api) search(rw http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		rw.Header().Set("Allow", http.MethodGet)
		rw.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	q := r.URL.Query()
	name := strings.TrimSpace(q.Get("name"))
	rawWorld := strings.TrimSpace(q.Get("world"))
	if name == "" || utf8.RuneCountInString(name) > maxNameLength || !ffxivapi.IsValidSearchName(name) || utf8.RuneCountInString(rawWorld) > maxWorldLength {
		rw.WriteHeader(http.StatusBadRequest)
		return
	}
	world, ok := ffxivapi.NormalizeWorld(rawWorld)
	if !ok {
		rw.WriteHeader(http.StatusBadRequest)
		return
	}

	page := 1
	if rawPage := q.Get("page"); rawPage != "" {
		parsed, ok := parseSearchPage(rawPage)
		if !ok {
			rw.WriteHeader(http.StatusBadRequest)
			return
		}
		page = parsed
	}

	ctx, cancel := context.WithTimeout(r.Context(), h.requestTimeout)
	defer cancel()

	pageResult, err := h.xivapi.SearchPageContext(ctx, name, world, page)
	if err != nil {
		h.upstreamError(rw, r, err)
		return
	}

	writeJSON(rw, r, pageResult)
}

func (h *Api) character(rw http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		rw.Header().Set("Allow", http.MethodGet)
		rw.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	id, ok := parseCharacterID(r.PathValue("id"))
	if !ok {
		rw.WriteHeader(http.StatusBadRequest)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), h.requestTimeout)
	defer cancel()

	var (
		character *ffxivapi.Character
		err       error
	)
	summary := strings.TrimSpace(r.URL.Query().Get("summary"))
	refresh := strings.TrimSpace(r.URL.Query().Get("refresh"))
	isSummary := summary == "1" || strings.EqualFold(summary, "true")
	isRefresh := refresh == "1" || strings.EqualFold(refresh, "true")
	switch {
	case isSummary && isRefresh:
		character, err = h.xivapi.CharacterSummaryFreshContext(ctx, id)
	case isSummary:
		character, err = h.xivapi.CharacterSummaryContext(ctx, id)
	case isRefresh:
		character, err = h.xivapi.CharacterFreshContext(ctx, id)
	default:
		character, err = h.xivapi.CharacterContext(ctx, id)
	}
	if errors.Is(err, ffxivapi.ErrNotFound) {
		rw.WriteHeader(http.StatusNotFound)
		return
	}
	if err != nil {
		h.upstreamError(rw, r, err)
		return
	}

	writeJSON(rw, r, character)
}
