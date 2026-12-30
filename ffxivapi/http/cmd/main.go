package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	ffxivapihttp "roob.re/ffxivapi/http"
)

const shutdownTimeout = 8 * time.Second // below Docker's default 10s stop grace period

func resolveAPIKey(key string, allowAnonymous bool) (string, error) {
	return ffxivapihttp.ResolveAPIKey(key, allowAnonymous)
}

func fatal(msg string, args ...any) {
	slog.Error(msg, args...)
	os.Exit(1)
}

func main() {
	ffxivapihttp.InitLogger()

	addr := ":8080"
	if len(os.Args) >= 2 {
		addr = os.Args[1]
	}
	if port := os.Getenv("PORT"); port != "" {
		addr = ":" + port
	}

	h, err := ffxivapihttp.NewFromEnv()
	if err != nil {
		fatal(err.Error())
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
