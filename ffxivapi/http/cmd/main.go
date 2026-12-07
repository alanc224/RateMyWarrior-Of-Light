package main

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	log "github.com/sirupsen/logrus"
	"roob.re/ffxivapi"
	ffxivapihttp "roob.re/ffxivapi/http"
	"roob.re/ffxivapi/lodestone"
)

const (
	defaultMinRequestInterval = 250 * time.Millisecond
	shutdownTimeout           = 15 * time.Second
)

func main() {
	addr := ":8080"
	if len(os.Args) >= 2 {
		addr = os.Args[1]
	}
	if port := os.Getenv("PORT"); port != "" {
		addr = ":" + port
	}

	loglvl := log.InfoLevel
	if envLevel := os.Getenv("FFXIVAPI_LOGLVL"); envLevel != "" {
		parsed, err := log.ParseLevel(envLevel)
		if err != nil {
			log.Warnf("Invalid FFXIVAPI_LOGLVL %q (%v); defaulting to info", envLevel, err)
		} else {
			loglvl = parsed
		}
	}
	log.SetLevel(loglvl)

	region := "eu"
	if envRegion := os.Getenv("FFXIVAPI_REGION"); envRegion != "" {
		region = envRegion
	}
	log.Infof("Using region %s", region)

	server := lodestone.CanonServerFromRegion(region)
	if envServer := os.Getenv("FFXIVAPI_SERVER"); envServer != "" {
		parsedURL, err := url.Parse(envServer)
		if err != nil || (parsedURL.Scheme != "http" && parsedURL.Scheme != "https") || parsedURL.Host == "" {
			log.Fatal("FFXIVAPI_SERVER must be a valid http:// or https:// URL")
		}
		server = envServer
	}
	log.Infof("Using lodestone server %s", server)

	// Every request to the Lodestone goes through one shared throttle
	minInterval := defaultMinRequestInterval
	if envInterval := os.Getenv("FFXIVAPI_MIN_INTERVAL_MS"); envInterval != "" {
		ms, err := strconv.Atoi(envInterval)
		if err != nil || ms < 0 {
			log.Fatal("FFXIVAPI_MIN_INTERVAL_MS must be a non-negative integer")
		}
		minInterval = time.Duration(ms) * time.Millisecond
	}
	log.Infof("Spacing lodestone requests at least %s apart", minInterval)

	var transport http.RoundTripper = &lodestone.ThrottledRoundTripper{
		RoundTripper: http.DefaultTransport,
		MinInterval:  minInterval,
	}

	// If FFXIVAPI_NOCACHE does not exist (== ""), cache responses above the throttle
	if os.Getenv("FFXIVAPI_NOCACHE") == "" {
		log.Info("Using in-memory caching client")
		transport = &lodestone.CacheRoundTripper{
			RoundTripper: transport,
			MaxAge:       15 * time.Minute,
		}
	}

	api := &ffxivapi.FFXIVAPI{
		Lodestone: &lodestone.HTTPClient{
			Server:     server,
			HTTPClient: &http.Client{Transport: transport},
		},
	}

	h := ffxivapihttp.NewWithApi(api)

	if key := os.Getenv("FFXIVAPI_KEY"); key != "" {
		h.SetAPIKey(key)
		log.Info("API key required for all endpoints except /")
	} else {
		log.Warn("FFXIVAPI_KEY is not set; the API is open to anyone")
	}

	if os.Getenv("FFXIVAPI_ENABLE_DOCS") != "" {
		h.EnableDocs()
		log.Info("Serving API docs under /doc")
	}

	s := &http.Server{
		Addr:              addr,
		Handler:           h,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	serverErr := make(chan error, 1)
	go func() {
		log.Println("Listening in " + addr + "...")
		err := s.ListenAndServe()
		if err != nil && err != http.ErrServerClosed {
			serverErr <- err
		}
	}()

	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, syscall.SIGTERM, syscall.SIGINT)

	select {
	case err := <-serverErr:
		log.Fatalf("Server failed: %v", err)
	case sig := <-sigChan:
		log.Printf("Caught %s, shutting down...", sig.String())
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := s.Shutdown(shutdownCtx); err != nil {
		log.Errorf("Graceful shutdown error: %v", err)
	}
}
