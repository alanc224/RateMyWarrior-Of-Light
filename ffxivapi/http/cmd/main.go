package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"roob.re/ffxivapi"
	ffxivapihttp "roob.re/ffxivapi/http"
	"roob.re/ffxivapi/lodestone"
)

const (
	// Conservative pacing keeps our footprint on the Lodestone small; override with env vars.
	defaultMinRequestInterval = 1000 * time.Millisecond
	minRequestIntervalFloor   = 100 * time.Millisecond
	defaultMaxConcurrent      = 2
	shutdownTimeout           = 8 * time.Second // below Docker's default 10s stop grace period
	maxIdleConnsPerHost       = 16
	defaultParsedCacheTTL     = 15 * time.Minute
	defaultParsedCacheEntries = 1000
)

func parseBoolEnv(name string) bool {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return false
	}
	val, err := strconv.ParseBool(raw)
	if err != nil {
		slog.Warn("invalid boolean env var, defaulting to false", "env", name, "value", raw, "error", err)
		return false
	}
	return val
}

func parseLogLevel(raw string) slog.Level {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "debug", "trace":
		return slog.LevelDebug
	case "warn", "warning":
		return slog.LevelWarn
	case "error", "fatal":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}

func initLogger() {
	opts := &slog.HandlerOptions{Level: parseLogLevel(os.Getenv("FFXIVAPI_LOGLVL"))}
	var handler slog.Handler
	if strings.EqualFold(strings.TrimSpace(os.Getenv("FFXIVAPI_LOGFMT")), "text") {
		handler = slog.NewTextHandler(os.Stdout, opts)
	} else {
		handler = slog.NewJSONHandler(os.Stdout, opts)
	}
	slog.SetDefault(slog.New(handler))
}

// resolveAPIKey enforces fail-closed startup unless anonymous access is explicitly opted in.
func resolveAPIKey(key string, allowAnonymous bool) (string, error) {
	key = strings.TrimSpace(key)
	if key != "" {
		return key, nil
	}
	if allowAnonymous {
		return "", nil
	}
	return "", errors.New("FFXIVAPI_KEY must be set (or set FFXIVAPI_ALLOW_ANONYMOUS=true for local development)")
}

func fatal(msg string, args ...any) {
	slog.Error(msg, args...)
	os.Exit(1)
}

func main() {
	initLogger()

	addr := ":8080"
	if len(os.Args) >= 2 {
		addr = os.Args[1]
	}
	if port := os.Getenv("PORT"); port != "" {
		addr = ":" + port
	}

	var server string
	if envServer := strings.TrimSpace(os.Getenv("FFXIVAPI_SERVER")); envServer != "" {
		parsedURL, err := url.Parse(envServer)
		if err != nil || (parsedURL.Scheme != "http" && parsedURL.Scheme != "https") || parsedURL.Host == "" {
			fatal("FFXIVAPI_SERVER must be a valid http:// or https:// URL")
		}
		if parsedURL.Scheme == "http" {
			slog.Warn("FFXIVAPI_SERVER uses plain http://; Lodestone traffic will not be encrypted")
		}
		server = envServer
	} else {
		region := strings.ToLower(strings.TrimSpace(os.Getenv("FFXIVAPI_REGION")))
		if region == "" {
			region = "eu"
		}
		switch region {
		case "na", "eu", "jp", "de", "fr":
		default:
			slog.Warn("unrecognized FFXIVAPI_REGION; defaulting to eu", "region", region)
			region = "eu"
		}
		slog.Info("using lodestone region", "region", region)
		server = lodestone.CanonServerFromRegion(region)
	}
	slog.Info("using lodestone server", "server", server)
	serverURL, err := url.Parse(server)
	if err != nil {
		fatal("invalid lodestone server URL", "server", server, "error", err)
	}

	// Every request to the Lodestone goes through one shared throttle
	minInterval := defaultMinRequestInterval
	if envInterval := os.Getenv("FFXIVAPI_MIN_INTERVAL_MS"); envInterval != "" {
		ms, err := strconv.Atoi(envInterval)
		if err != nil || ms < 0 {
			fatal("FFXIVAPI_MIN_INTERVAL_MS must be a non-negative integer")
		}
		minInterval = time.Duration(ms) * time.Millisecond
		if minInterval < minRequestIntervalFloor {
			slog.Warn("FFXIVAPI_MIN_INTERVAL_MS below floor; clamping", "requestedMs", ms, "floor", minRequestIntervalFloor.String())
			minInterval = minRequestIntervalFloor
		}
	}
	maxConcurrent := defaultMaxConcurrent
	if envConcurrent := strings.TrimSpace(os.Getenv("FFXIVAPI_MAX_CONCURRENT")); envConcurrent != "" {
		n, err := strconv.Atoi(envConcurrent)
		if err != nil || n < 1 {
			fatal("FFXIVAPI_MAX_CONCURRENT must be a positive integer")
		}
		maxConcurrent = n
	}
	blockPause := lodestone.DefaultBlockPause
	if envPause := strings.TrimSpace(os.Getenv("FFXIVAPI_BLOCK_PAUSE_SECONDS")); envPause != "" {
		secs, err := strconv.Atoi(envPause)
		if err != nil || secs < 1 {
			fatal("FFXIVAPI_BLOCK_PAUSE_SECONDS must be a positive integer")
		}
		blockPause = time.Duration(secs) * time.Second
	}
	slog.Info("lodestone throttle configured", "minInterval", minInterval.String(), "maxConcurrent", maxConcurrent, "blockPause", blockPause.String())

	// Clone DefaultTransport with higher per-host keep-alive pooling since all requests target Lodestone
	baseTransport := http.DefaultTransport.(*http.Transport).Clone()
	baseTransport.MaxIdleConnsPerHost = maxIdleConnsPerHost

	throttle := &lodestone.ThrottledRoundTripper{
		RoundTripper:  baseTransport,
		MinInterval:   minInterval,
		MaxConcurrent: maxConcurrent,
		BlockPause:    blockPause,
	}
	// Coalesce concurrent requests for the same URL without storing raw HTML; parsed structs
	// are cached at the FFXIVAPI layer instead (much smaller, zero re-parsing, never caches bad pages).
	var transport http.RoundTripper = &lodestone.CacheRoundTripper{
		RoundTripper: throttle,
		MaxAge:       0,
	}

	api := &ffxivapi.FFXIVAPI{
		Lodestone: &lodestone.HTTPClient{
			Server: server,
			HTTPClient: &http.Client{
				Transport:     transport,
				CheckRedirect: lodestone.RedirectPolicy(serverURL),
			},
		},
	}
	if !parseBoolEnv("FFXIVAPI_NOCACHE") {
		slog.Info("using in-memory parsed-result LRU cache", "ttl", defaultParsedCacheTTL.String(), "maxEntries", defaultParsedCacheEntries)
		api.CacheTTL = defaultParsedCacheTTL
		api.CacheMaxEntries = defaultParsedCacheEntries
	}

	h := ffxivapihttp.NewWithApi(api)
	h.SetCooldownReporter(throttle)

	apiKey, err := resolveAPIKey(os.Getenv("FFXIVAPI_KEY"), parseBoolEnv("FFXIVAPI_ALLOW_ANONYMOUS"))
	if err != nil {
		fatal(err.Error())
	}
	if apiKey != "" {
		h.SetAPIKey(apiKey)
		slog.Info("API key required for all endpoints except /")
	} else {
		slog.Warn("FFXIVAPI_ALLOW_ANONYMOUS=true; running without API key authentication")
	}

	s := &http.Server{
		Addr:              addr,
		Handler:           h,
		MaxHeaderBytes:    16 << 10,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	// Register for shutdown signals before the server starts so an early SIGTERM is not lost
	sigCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	serverErr := make(chan error, 1)
	go func() {
		slog.Info("listening", "addr", addr)
		err := s.ListenAndServe()
		if err != nil && err != http.ErrServerClosed {
			serverErr <- err
		}
	}()

	select {
	case err := <-serverErr:
		fatal("server failed", "error", err)
	case <-sigCtx.Done():
		slog.Info("caught shutdown signal, shutting down")
	}
	stop() // a second signal now terminates immediately

	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := s.Shutdown(shutdownCtx); err != nil {
		slog.Error("graceful shutdown error", "error", err)
	}
}
