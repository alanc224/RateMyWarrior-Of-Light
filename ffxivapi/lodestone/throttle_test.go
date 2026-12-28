package lodestone

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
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
		"9223372037":                    MaxCooldown, // overflows int64 nanoseconds if multiplied before clamping
		"10000000000":                   MaxCooldown,
		"99999999999999999999999999":    MaxCooldown,     // overflows int64 itself (strconv.ErrRange)
		"-99999999999999999999999999":   DefaultCooldown, // negative strconv.ErrRange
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

func TestThrottledRoundTripper_SemAcquiredBeforeReserveNoSlotLeak(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	rt := &ThrottledRoundTripper{
		MaxConcurrent: 1,
		MinInterval:   10 * time.Minute,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			close(started)
			<-release
			return makeResponse(http.StatusOK, "ok"), nil
		}),
	}

	req1Done := make(chan error, 1)
	go func() {
		req1, _ := http.NewRequest(http.MethodGet, "https://example.test/1", nil)
		resp, err := rt.RoundTrip(req1)
		if err == nil {
			_ = resp.Body.Close()
		}
		req1Done <- err
	}()
	<-started

	rt.mu.Lock()
	nextAfterFirst := rt.next
	rt.mu.Unlock()

	// Req 2 has no deadline so it passes checkAdmission and blocks waiting for sem;
	// cancelling it while waiting on sem must NOT have touched rt.next.
	ctx2, cancel2 := context.WithCancel(context.Background())
	req2Done := make(chan error, 1)
	go func() {
		req2, _ := http.NewRequestWithContext(ctx2, http.MethodGet, "https://example.test/2", nil)
		_, err := rt.RoundTrip(req2)
		req2Done <- err
	}()

	time.Sleep(25 * time.Millisecond)
	cancel2()
	if err := <-req2Done; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled for req2, got %v", err)
	}

	rt.mu.Lock()
	nextAfterCancel := rt.next
	rt.mu.Unlock()
	if !nextAfterCancel.Equal(nextAfterFirst) {
		t.Fatalf("cancelled sem waiter leaked a slot: next=%v want %v", nextAfterCancel, nextAfterFirst)
	}

	close(release)
	if err := <-req1Done; err != nil {
		t.Fatalf("req1 failed: %v", err)
	}
}

func TestThrottledRoundTripper_FailFastBeforeSemDuringCooldown(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	rt := &ThrottledRoundTripper{
		MaxConcurrent: 1,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			close(started)
			<-release
			return makeResponse(http.StatusOK, "ok"), nil
		}),
	}

	req1Done := make(chan error, 1)
	go func() {
		req1, _ := http.NewRequest(http.MethodGet, "https://example.test/1", nil)
		resp, err := rt.RoundTrip(req1)
		if err == nil {
			_ = resp.Body.Close()
		}
		req1Done <- err
	}()
	<-started

	// Activate a 30s cooldown while sem is saturated
	rt.mu.Lock()
	rt.cooldownUntil = time.Now().Add(30 * time.Second)
	rt.mu.Unlock()
	if rt.CooldownRemaining() <= 0 {
		t.Fatal("expected positive CooldownRemaining")
	}

	ctx2, cancel2 := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel2()
	req2, _ := http.NewRequestWithContext(ctx2, http.MethodGet, "https://example.test/2", nil)
	start := time.Now()
	if _, err := rt.RoundTrip(req2); !errors.Is(err, ErrThrottleSaturated) {
		t.Fatalf("expected ErrThrottleSaturated, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("expected immediate fail-fast before sem, took %v", elapsed)
	}

	close(release)
	if err := <-req1Done; err != nil {
		t.Fatalf("req1 failed: %v", err)
	}
}

func TestThrottledRoundTripper_RechecksCooldownAfterWake(t *testing.T) {
	var calls int32
	rt := &ThrottledRoundTripper{
		MinInterval:   80 * time.Millisecond,
		MaxConcurrent: 4,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			atomic.AddInt32(&calls, 1)
			return makeResponse(http.StatusOK, "ok"), nil
		}),
	}

	// First request sets next = now + 80ms
	req1, _ := http.NewRequest(http.MethodGet, "https://example.test/1", nil)
	resp, err := rt.RoundTrip(req1)
	if err != nil {
		t.Fatalf("req1 failed: %v", err)
	}
	_ = resp.Body.Close()

	// Req 2 has enough budget for the 80ms wait (2.4s > 80ms + 2s), so it goes to sleep on timer.C
	ctx2, cancel2 := context.WithTimeout(context.Background(), MinRequestBudget+400*time.Millisecond)
	defer cancel2()
	req2Done := make(chan error, 1)
	go func() {
		req2, _ := http.NewRequestWithContext(ctx2, http.MethodGet, "https://example.test/2", nil)
		resp, err := rt.RoundTrip(req2)
		if err == nil {
			_ = resp.Body.Close()
		}
		req2Done <- err
	}()

	// Trigger a 5s cooldown while req2 is sleeping on its 80ms timer
	time.Sleep(15 * time.Millisecond)
	rt.mu.Lock()
	rt.cooldownUntil = time.Now().Add(5 * time.Second)
	rt.mu.Unlock()

	if err := <-req2Done; !errors.Is(err, ErrThrottleSaturated) {
		t.Fatalf("expected req2 to fail with ErrThrottleSaturated after waking into cooldown, got %v", err)
	}
	if got := atomic.LoadInt32(&calls); got != 1 {
		t.Fatalf("expected req2 not to dispatch during cooldown (1 upstream call), got %d", got)
	}

	// Also verify a caller without a tight deadline waits out a short cooldown injected mid-sleep
	rt2 := &ThrottledRoundTripper{
		MinInterval:   40 * time.Millisecond,
		MaxConcurrent: 4,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return makeResponse(http.StatusOK, "ok"), nil
		}),
	}
	reqA, _ := http.NewRequest(http.MethodGet, "https://example.test/a", nil)
	respA, err := rt2.RoundTrip(reqA)
	if err != nil {
		t.Fatalf("reqA failed: %v", err)
	}
	_ = respA.Body.Close()

	var dispatchedAt time.Time
	rt2.RoundTripper = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		dispatchedAt = time.Now()
		return makeResponse(http.StatusOK, "ok"), nil
	})
	reqBDone := make(chan error, 1)
	go func() {
		reqB, _ := http.NewRequest(http.MethodGet, "https://example.test/b", nil)
		respB, err := rt2.RoundTrip(reqB)
		if err == nil {
			_ = respB.Body.Close()
		}
		reqBDone <- err
	}()
	time.Sleep(10 * time.Millisecond)
	cooldownEnd := time.Now().Add(120 * time.Millisecond)
	rt2.mu.Lock()
	rt2.cooldownUntil = cooldownEnd
	rt2.mu.Unlock()

	if err := <-reqBDone; err != nil {
		t.Fatalf("reqB failed: %v", err)
	}
	if dispatchedAt.Before(cooldownEnd) {
		t.Fatalf("reqB dispatched at %v before cooldown ended at %v", dispatchedAt, cooldownEnd)
	}
}

func TestThrottledRoundTripper_SemHeldUntilBodyClosed(t *testing.T) {
	var calls int32
	rt := &ThrottledRoundTripper{
		MaxConcurrent: 1,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			atomic.AddInt32(&calls, 1)
			return makeResponse(http.StatusOK, "streamed"), nil
		}),
	}

	req1, _ := http.NewRequest(http.MethodGet, "https://example.test/1", nil)
	resp1, err := rt.RoundTrip(req1)
	if err != nil {
		t.Fatalf("req1 failed: %v", err)
	}

	req2Done := make(chan error, 1)
	go func() {
		req2, _ := http.NewRequest(http.MethodGet, "https://example.test/2", nil)
		resp2, err := rt.RoundTrip(req2)
		if err == nil {
			_ = resp2.Body.Close()
		}
		req2Done <- err
	}()

	// While resp1.Body stays open, req2 must remain blocked on sem
	time.Sleep(40 * time.Millisecond)
	if got := atomic.LoadInt32(&calls); got != 1 {
		t.Fatalf("expected req2 to block while resp1.Body is open, got %d upstream calls", got)
	}

	// Closing resp1.Body (even multiple times) releases sem exactly once
	_ = resp1.Body.Close()
	_ = resp1.Body.Close()

	select {
	case err := <-req2Done:
		if err != nil {
			t.Fatalf("req2 failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("req2 did not proceed after resp1.Body.Close()")
	}
	if got := atomic.LoadInt32(&calls); got != 2 {
		t.Fatalf("expected 2 total upstream calls, got %d", got)
	}
}

func TestThrottledRoundTripper_PausesAllRequestsAfterBotChallenge(t *testing.T) {
	var hits int32
	upstream := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		atomic.AddInt32(&hits, 1)
		return &http.Response{StatusCode: http.StatusAccepted, Body: io.NopCloser(strings.NewReader("challenge")), Header: http.Header{}, Request: r}, nil
	})
	throttle := &ThrottledRoundTripper{RoundTripper: upstream, BlockPause: time.Minute}

	req, _ := http.NewRequest(http.MethodGet, "https://example.test/lodestone/character/?q=a", nil)
	resp, err := throttle.RoundTrip(req)
	if err != nil {
		t.Fatalf("first request should reach upstream, got %v", err)
	}
	_ = resp.Body.Close()
	if rem := time.Until(throttle.BlockedUntil()); rem <= 50*time.Second {
		t.Fatalf("expected ~1m block pause after 202, got %v", rem)
	}

	req2, _ := http.NewRequest(http.MethodGet, "https://example.test/lodestone/character/?q=b", nil)
	_, err = throttle.RoundTrip(req2)
	var perr *PausedError
	if !errors.Is(err, ErrBlocked) || !errors.As(err, &perr) {
		t.Fatalf("expected PausedError matching ErrBlocked during pause, got %v", err)
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("expected no upstream request during the pause, got %d hits", got)
	}
}

func TestThrottledRoundTripper_QueuedWaiterAbortsWhenBlockStarts(t *testing.T) {
	var hits int32
	gate := make(chan struct{})
	started := make(chan struct{})
	upstream := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		n := atomic.AddInt32(&hits, 1)
		if n == 1 {
			close(started)
			<-gate
		}
		return &http.Response{
			StatusCode: http.StatusAccepted,
			Body:       io.NopCloser(strings.NewReader("challenge")),
			Header:     http.Header{},
			Request:    r,
		}, nil
	})
	throttle := &ThrottledRoundTripper{
		RoundTripper:  upstream,
		MinInterval:   150 * time.Millisecond,
		MaxConcurrent: 2,
		BlockPause:    time.Minute,
	}

	req1, _ := http.NewRequest(http.MethodGet, "https://example.test/lodestone/character/?q=a", nil)
	req2, _ := http.NewRequest(http.MethodGet, "https://example.test/lodestone/character/?q=b", nil)

	errCh := make(chan error, 1)
	go func() {
		resp, err := throttle.RoundTrip(req1)
		if err == nil {
			_ = resp.Body.Close()
		}
		errCh <- err
	}()
	<-started

	// req2 enters the pacing wait BEFORE req1 finishes with 202
	errCh2 := make(chan error, 1)
	go func() {
		resp, err := throttle.RoundTrip(req2)
		if err == nil {
			_ = resp.Body.Close()
		}
		errCh2 <- err
	}()
	time.Sleep(30 * time.Millisecond)
	close(gate)

	if err := <-errCh; err != nil {
		t.Fatalf("req1 unexpected err: %v", err)
	}
	err2 := <-errCh2
	var perr *PausedError
	if !errors.Is(err2, ErrBlocked) || !errors.As(err2, &perr) {
		t.Fatalf("expected queued waiter to abort with PausedError after 202, got %v", err2)
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("expected queued waiter NOT to hit upstream after block started, got %d hits", got)
	}
}

func TestThrottledRoundTripper_PausesAllRequestsOn403(t *testing.T) {
	var hits int32
	upstream := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		atomic.AddInt32(&hits, 1)
		return &http.Response{StatusCode: http.StatusForbidden, Body: io.NopCloser(strings.NewReader("blocked")), Header: http.Header{}, Request: r}, nil
	})
	throttle := &ThrottledRoundTripper{RoundTripper: upstream, BlockPause: time.Minute}

	req1, _ := http.NewRequest(http.MethodGet, "https://example.test/lodestone/character/?q=a", nil)
	resp, err := throttle.RoundTrip(req1)
	if err != nil {
		t.Fatalf("first 403 request failed: %v", err)
	}
	_ = resp.Body.Close()

	req2, _ := http.NewRequest(http.MethodGet, "https://example.test/lodestone/character/?q=b", nil)
	_, err = throttle.RoundTrip(req2)
	if !errors.Is(err, ErrBlocked) {
		t.Fatalf("expected ErrBlocked after 403, got %v", err)
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("expected 1 upstream hit after 403 pause, got %d", got)
	}
}
