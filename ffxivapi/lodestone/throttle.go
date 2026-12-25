package lodestone

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultCooldown is how long the throttle pauses all outgoing requests after an upstream 429
	// (or 503 with Retry-After) that does not carry a usable Retry-After value.
	DefaultCooldown = 5 * time.Second
	// MaxCooldown caps upstream-provided Retry-After values.
	MaxCooldown = 60 * time.Second
	// MinRequestBudget is the minimum time a request must have left after its queue wait to be admitted.
	MinRequestBudget = 2 * time.Second
	// DefaultMaxConcurrent caps simultaneous in-flight upstream Lodestone requests.
	DefaultMaxConcurrent = 4
)

// ErrThrottleSaturated is returned when a request cannot be admitted because its deadline would expire
// before (or too soon after) its turn in the outgoing request queue.
var ErrThrottleSaturated = errors.New("lodestone throttle saturated")

// SaturatedError carries an estimate of when the throttle will have capacity again.
// It matches ErrThrottleSaturated via errors.Is.
type SaturatedError struct {
	RetryAfter time.Duration
}

func (e *SaturatedError) Error() string {
	return fmt.Sprintf("%v (retry after %s)", ErrThrottleSaturated, e.RetryAfter)
}

// Is reports whether target is ErrThrottleSaturated.
func (e *SaturatedError) Is(target error) bool {
	return target == ErrThrottleSaturated
}

// ThrottledRoundTripper spaces outgoing requests at least MinInterval apart across all callers,
// so a burst of searches can't flood the Lodestone. Place it below any cache so cache hits aren't delayed.
// When the upstream answers 429 (or 503 with Retry-After) every caller is paused for a cooldown period.
type ThrottledRoundTripper struct {
	RoundTripper  http.RoundTripper
	MinInterval   time.Duration
	MaxConcurrent int // <= 0 defaults to DefaultMaxConcurrent

	mu            sync.Mutex
	next          time.Time
	cooldownUntil time.Time
	semOnce       sync.Once
	sem           chan struct{}
}

func (t *ThrottledRoundTripper) concurrencySem() chan struct{} {
	t.semOnce.Do(func() {
		limit := t.MaxConcurrent
		if limit <= 0 {
			limit = DefaultMaxConcurrent
		}
		t.sem = make(chan struct{}, limit)
	})
	return t.sem
}

// CoolingDownUntil returns the time until which upstream requests are paused (zero if never).
func (t *ThrottledRoundTripper) CoolingDownUntil() time.Time {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.cooldownUntil
}

// InCooldown reports whether upstream requests are currently paused after a 429/503.
func (t *ThrottledRoundTripper) InCooldown() bool {
	return time.Now().Before(t.CoolingDownUntil())
}

func laterOf(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// reserve claims the next outgoing slot. It returns how long the caller must wait and the slot's
// reservation marker (used to give the slot back if the caller gives up while waiting).
func (t *ThrottledRoundTripper) reserve(r *http.Request) (wait time.Duration, reserved time.Time, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()

	now := time.Now()
	start := laterOf(laterOf(t.next, t.cooldownUntil), now)
	wait = start.Sub(now)

	// Refuse without reserving a slot when the caller could not do useful work after waiting
	if deadline, ok := r.Context().Deadline(); ok && deadline.Sub(now) < wait+MinRequestBudget {
		retryAfter := wait
		if retryAfter < time.Second {
			retryAfter = time.Second
		}
		return 0, time.Time{}, &SaturatedError{RetryAfter: retryAfter}
	}

	if t.MinInterval > 0 {
		t.next = start.Add(t.MinInterval)
		reserved = t.next
	}
	return wait, reserved, nil
}

// release gives back an unused slot if nobody has queued behind it.
func (t *ThrottledRoundTripper) release(reserved time.Time) {
	if reserved.IsZero() {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.next.Equal(reserved) {
		t.next = reserved.Add(-t.MinInterval)
	}
}

func (t *ThrottledRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) {
	if err := r.Context().Err(); err != nil {
		return nil, err
	}

	wait, reserved, err := t.reserve(r)
	if err != nil {
		return nil, err
	}
	if wait > 0 {
		timer := time.NewTimer(wait)
		select {
		case <-timer.C:
		case <-r.Context().Done():
			timer.Stop()
			t.release(reserved)
			return nil, r.Context().Err()
		}
	}

	sem := t.concurrencySem()
	select {
	case sem <- struct{}{}:
		defer func() { <-sem }()
	case <-r.Context().Done():
		return nil, r.Context().Err()
	}

	rt := t.RoundTripper
	if rt == nil {
		rt = http.DefaultTransport
	}
	resp, err := rt.RoundTrip(r)
	if err == nil && resp != nil {
		t.observe(resp)
	}
	return resp, err
}

// observe starts a global cooldown when the upstream signals overload.
func (t *ThrottledRoundTripper) observe(resp *http.Response) {
	retryAfter := strings.TrimSpace(resp.Header.Get("Retry-After"))
	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
	case resp.StatusCode == http.StatusServiceUnavailable && retryAfter != "":
	default:
		return
	}

	until := time.Now().Add(parseRetryAfter(retryAfter, time.Now()))
	t.mu.Lock()
	t.cooldownUntil = laterOf(t.cooldownUntil, until)
	t.mu.Unlock()
}

// parseRetryAfter interprets a Retry-After header (delta-seconds or HTTP-date), capped at MaxCooldown.
func parseRetryAfter(value string, now time.Time) time.Duration {
	if value == "" {
		return DefaultCooldown
	}
	var d time.Duration
	if secs, err := strconv.Atoi(value); err == nil {
		d = time.Duration(secs) * time.Second
	} else if at, err := http.ParseTime(value); err == nil {
		d = at.Sub(now)
	} else {
		return DefaultCooldown
	}
	if d <= 0 {
		return DefaultCooldown
	}
	if d > MaxCooldown {
		return MaxCooldown
	}
	return d
}
