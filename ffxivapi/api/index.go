package handler

import (
	"log/slog"
	"net/http"
	"strings"
	"sync"

	ffxivapihttp "roob.re/ffxivapi/http"
)

var (
	initOnce sync.Once
	api      *ffxivapihttp.Api
	initErr  error
)

func getHandler() (*ffxivapihttp.Api, error) {
	initOnce.Do(func() {
		ffxivapihttp.InitLogger()
		api, initErr = ffxivapihttp.NewFromEnv()
		if initErr != nil {
			slog.Error("failed to initialize ffxivapi handler", "error", initErr)
		}
	})
	return api, initErr
}

// restoreRewrittenRequest restores the original request path when Vercel rewrites
// /:path* -> /api/index?__path=/:path* and strips the internal __path query param.
func restoreRewrittenRequest(r *http.Request) *http.Request {
	isEntrypoint := r.URL.Path == "/api/index" || r.URL.Path == "/api/index.go"
	hasInternalParam := r.URL.Query().Has("__path")
	if !isEntrypoint && !hasInternalParam {
		return r
	}

	cloned := r.Clone(r.Context())
	q := cloned.URL.Query()
	origPath := strings.TrimSpace(q.Get("__path"))
	q.Del("__path")
	cloned.URL.RawQuery = q.Encode()

	if isEntrypoint {
		if origPath == "" {
			origPath = "/"
		} else if !strings.HasPrefix(origPath, "/") {
			origPath = "/" + origPath
		}
		cloned.URL.Path = origPath
		cloned.URL.RawPath = ""
	}
	return cloned
}

// Handler is the Vercel Go Serverless Function entrypoint.
func Handler(w http.ResponseWriter, r *http.Request) {
	h, err := getHandler()
	if err != nil {
		http.Error(w, "service misconfigured", http.StatusInternalServerError)
		return
	}
	h.ServeHTTP(w, restoreRewrittenRequest(r))
}
