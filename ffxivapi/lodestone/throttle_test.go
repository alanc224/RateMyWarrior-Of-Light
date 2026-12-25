package lodestone

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func okRoundTripper() roundTripFunc {
	return func(r *http.Request) (*http.Response, error) {
		return makeResponse(http.StatusOK, "ok"), nil
	}
}

func TestThrottledRoundTripper_RejectsWhenWaitExceedsDeadline(t *testing.T) {
	rt := &ThrottledRoundTripper{MinInterval: 10 * time.Minute, RoundTripper: okRoundTripper()}

	// First request runs immediately and reserves the next slot
	req1, _ := http.NewRequest(http.MethodGet, "https://example.test/1", nil)
	resp, err := rt.RoundTrip(req1)
	if err != nil {
		t.Fatalf("first request failed: %v", err)
	}
	_ = resp.Body.Close()

	rt.mu.Lock()
	nextAfterFirst := rt.next
	rt.mu.Unlock()

	// Second request can't be served before its deadline: rejected immediately WITHOUT reserving a slot
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	req2, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://example.test/2", nil)
	start := time.Now()
	_, err = rt.RoundTrip(req2)
	if !errors.Is(err, ErrThrottleSaturated) {
		t.Fatalf("expected ErrThrottleSaturated, got %v", err)
	}
	var serr *SaturatedError
	if !errors.As(err, &serr) || serr.RetryAfter < 9*time.Minute {
		t.Fatalf("expected SaturatedError with RetryAfter close to the queue wait, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("expected immediate rejection, took %v", elapsed)
	}

	rt.mu.Lock()
	defer rt.mu.Unlock()
	if !rt.next.Equal(nextAfterFirst) {
		t.Fatalf("rejected request leaked a slot: next moved from %v to %v", nextAfterFirst, rt.next)
	}
}

func TestThrottledRoundTripper_RequiresMinimumBudget(t *testing.T) {
	rt := &ThrottledRoundTripper{MinInterval: 100 * time.Millisecond, RoundTripper: okRoundTripper()}
	ctx, cancel := context.WithTimeout(context.Background(), MinRequestBudget/2)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://example.test/short", nil)
	if _, err := rt.RoundTrip(req); !errors.Is(err, ErrThrottleSaturated) {
		t.Fatalf("expected ErrThrottleSaturated for a deadline below the minimum budget, got %v", err)
	}

	ctx2, cancel2 := context.WithTimeout(context.Background(), MinRequestBudget*5)
	defer cancel2()
	req2, _ := http.NewRequestWithContext(ctx2, http.MethodGet, "https://example.test/ok", nil)
	resp, err := rt.RoundTrip(req2)
	if err != nil {
		t.Fatalf("expected request with enough budget to pass, got %v", err)
	}
	_ = resp.Body.Close()
}

func TestThrottledRoundTripper_CancelledWaiterReleasesSlot(t *testing.T) {
	rt := &ThrottledRoundTripper{MinInterval: 10 * time.Minute, RoundTripper: okRoundTripper()}

	req1, _ := http.NewRequest(http.MethodGet, "https://example.test/1", nil)
	resp, err := rt.RoundTrip(req1)
	if err != nil {
		t.Fatalf("first request failed: %v", err)
	}
	_ = resp.Body.Close()
	rt.mu.Lock()
	nextAfterFirst := rt.next
	rt.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		req2, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://example.test/2", nil)
		_, err := rt.RoundTrip(req2)
		done <- err
	}()

	// Wait until the second request has reserved its slot and is waiting
	deadline := time.Now().Add(5 * time.Second)
	for {
		rt.mu.Lock()
		moved := !rt.next.Equal(nextAfterFirst)
		rt.mu.Unlock()
		if moved {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("second request never reserved a slot")
		}
		time.Sleep(time.Millisecond)
	}

	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if !rt.next.Equal(nextAfterFirst) {
		t.Fatalf("cancelled waiter did not give back its slot: next=%v want %v", rt.next, nextAfterFirst)
	}
}

func TestThrottledRoundTripper_CooldownOn429(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		retryAfter string
		want       time.Duration // 0 = no cooldown
	}{
		{"429 with Retry-After seconds", http.StatusTooManyRequests, "2", 2 * time.Second},
		{"429 without Retry-After uses default", http.StatusTooManyRequests, "", DefaultCooldown},
		{"429 Retry-After capped", http.StatusTooManyRequests, "3600", MaxCooldown},
		{"429 garbage Retry-After uses default", http.StatusTooManyRequests, "soon", DefaultCooldown},
		{"503 with Retry-After", http.StatusServiceUnavailable, "3", 3 * time.Second},
		{"503 without Retry-After", http.StatusServiceUnavailable, "", 0},
		{"502", http.StatusBadGateway, "10", 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rt := &ThrottledRoundTripper{RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				resp := makeResponse(tc.status, "busy")
				if tc.retryAfter != "" {
					resp.Header.Set("Retry-After", tc.retryAfter)
				}
				return resp, nil
			})}

			before := time.Now()
			req, _ := http.NewRequest(http.MethodGet, "https://example.test/x", nil)
			resp, err := rt.RoundTrip(req)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			_ = resp.Body.Close()
			after := time.Now()

			until := rt.CoolingDownUntil()
			if tc.want == 0 {
				if !until.IsZero() || rt.InCooldown() {
					t.Fatalf("expected no cooldown, got until=%v", until)
				}
				return
			}
			if !rt.InCooldown() {
				t.Fatal("expected throttle to be in cooldown")
			}
			if until.Before(before.Add(tc.want)) || until.After(after.Add(tc.want)) {
				t.Fatalf("cooldown until %v, want about now+%v", until, tc.want)
			}

			// A request whose deadline can't outlast the cooldown is rejected immediately
			ctx, cancel := context.WithTimeout(context.Background(), tc.want)
			defer cancel()
			req2, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://example.test/y", nil)
			if _, err := rt.RoundTrip(req2); !errors.Is(err, ErrThrottleSaturated) {
				t.Fatalf("expected ErrThrottleSaturated during cooldown, got %v", err)
			}
		})
	}
}

func TestParseRetryAfter(t *testing.T) {
	now := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	cases := map[string]time.Duration{
		"":                              DefaultCooldown,
		"0":                             DefaultCooldown,
		"-3":                            DefaultCooldown,
		"12":                            12 * time.Second,
		"999":                           MaxCooldown,
		"Thu, 01 Jan 2026 12:00:30 GMT": 30 * time.Second,
		"Thu, 01 Jan 2026 11:00:00 GMT": DefaultCooldown,
	}
	for in, want := range cases {
		if got := parseRetryAfter(in, now); got != want {
			t.Errorf("parseRetryAfter(%q) = %v, want %v", in, got, want)
		}
	}
}

func TestThrottledRoundTripper_CapsConcurrentRequests(t *testing.T) {
	var inFlight int32
	var maxSeen int32
	release := make(chan struct{})
	started := make(chan struct{}, 4)

	rt := &ThrottledRoundTripper{
		MaxConcurrent: 2,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			cur := atomic.AddInt32(&inFlight, 1)
			for {
				prev := atomic.LoadInt32(&maxSeen)
				if cur <= prev || atomic.CompareAndSwapInt32(&maxSeen, prev, cur) {
					break
				}
			}
			started <- struct{}{}
			<-release
			atomic.AddInt32(&inFlight, -1)
			return makeResponse(http.StatusOK, "ok"), nil
		}),
	}

	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, _ := http.NewRequest(http.MethodGet, "https://example.test/c", nil)
			resp, err := rt.RoundTrip(req)
			if err != nil {
				t.Errorf("unexpected error: %v", err)
				return
			}
			_ = resp.Body.Close()
		}()
	}

	<-started
	<-started
	close(release)
	wg.Wait()

	if got := atomic.LoadInt32(&maxSeen); got > 2 {
		t.Fatalf("expected at most 2 concurrent upstream requests, saw %d", got)
	}
}
