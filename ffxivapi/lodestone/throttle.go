package lodestone

import (
	"context"
	"errors"
	"fmt"
	"io"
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
	// DefaultBlockPause is how long ALL outgoing requests are paused after the Lodestone answers with a
	// bot challenge (HTTP 202), so our own traffic doesn't keep the server IP flagged.
	DefaultBlockPause = 10 * time.Minute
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

// PausedError is returned without contacting the Lodestone while requests are paused after a bot
// challenge. It matches ErrBlocked via errors.Is.
type PausedError struct {
	Remaining time.Duration
}

func (e *PausedError) Error() string {
	return fmt.Sprintf("%v; outgoing requests paused for another %s", ErrBlocked, e.Remaining.Round(time.Second))
}

// Is reports whether target is ErrBlocked.
func (e *PausedError) Is(target error) bool {
	return target == ErrBlocked
}

// ThrottledRoundTripper spaces outgoing requests at least MinInterval apart across all callers,
// so a burst of searches can't flood the Lodestone. Place it below any cache so cache hits aren't delayed.
// When the upstream answers 429 (or 503 with Retry-After) every caller is paused for a cooldown period.
// When it answers with a bot challenge (202) every request fails immediately, without being sent,
// for BlockPause.
type ThrottledRoundTripper struct {
	RoundTripper  http.RoundTripper
	MinInterval   time.Duration
	MaxConcurrent int           // <= 0 defaults to DefaultMaxConcurrent
	BlockPause    time.Duration // <= 0 defaults to DefaultBlockPause

	mu            sync.Mutex
	next          time.Time
	cooldownUntil time.Time
	blockedUntil  time.Time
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

// isBlockStatus reports HTTP status codes that indicate edge bot mitigation rather than a page.
// Lodestone never legitimately answers public search or character pages with 202 or 403.
func isBlockStatus(statusCode int) bool {
	return statusCode == http.StatusAccepted || statusCode == http.StatusForbidden
}

// BlockedUntil returns the time until which requests are paused after a bot challenge (zero if never).
func (t *ThrottledRoundTripper) BlockedUntil() time.Time {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.blockedUntil
}

func (t *ThrottledRoundTripper) blockPause() time.Duration {
	if t.BlockPause > 0 {
		return t.BlockPause
	}
	return DefaultBlockPause
}

// CooldownRemaining returns the remaining cooldown duration, or 0 if not currently in cooldown.
func (t *ThrottledRoundTripper) CooldownRemaining() time.Duration {
	if remaining := time.Until(t.CoolingDownUntil()); remaining > 0 {
		return remaining
	}
	return 0
}

type releaseOnCloseBody struct {
	io.ReadCloser
	release func()
}

func (b *releaseOnCloseBody) Close() error {
	defer b.release()
	return b.ReadCloser.Close()
}

func laterOf(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// checkAdmission fails fast before acquiring the concurrency semaphore when an active cooldown
// or already-queued pacing slot cannot fit within the caller's deadline plus MinRequestBudget.
func (t *ThrottledRoundTripper) checkAdmission(ctx context.Context) error {
	deadline, ok := ctx.Deadline()
	if !ok {
		return nil
	}

	t.mu.Lock()
	now := time.Now()
	earliest := laterOf(laterOf(t.next, t.cooldownUntil), now)
	t.mu.Unlock()

	wait := earliest.Sub(now)
	if deadline.Sub(now) < wait+MinRequestBudget {
		retryAfter := wait
		if retryAfter < time.Second {
			retryAfter = time.Second
		}
		return &SaturatedError{RetryAfter: retryAfter}
	}
	return nil
}

// reserve claims the next outgoing slot. It returns how long the caller must wait and the slot's
// reservation marker (used to give the slot back if the caller gives up while waiting).
func (t *ThrottledRoundTripper) reserve(r *http.Request) (wait time.Duration, reserved time.Time, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()

	now := time.Now()
	if now.Before(t.blockedUntil) {
		return 0, time.Time{}, &PausedError{Remaining: t.blockedUntil.Sub(now)}
	}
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

// postWaitAction checks whether a block pause or rate-limit cooldown began while the caller was
// sleeping. In either case it rolls back the caller's reserved pacing slot (if untouched) so
// queued waiters never fire into an active block or cooldown.
func (t *ThrottledRoundTripper) postWaitAction(reserved time.Time) (retry bool, blockedErr error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	if now.Before(t.blockedUntil) {
		if !reserved.IsZero() && t.next.Equal(reserved) {
			t.next = reserved.Add(-t.MinInterval)
		}
		return false, &PausedError{Remaining: t.blockedUntil.Sub(now)}
	}
	if now.Before(t.cooldownUntil) {
		if !reserved.IsZero() && t.next.Equal(reserved) {
			t.next = reserved.Add(-t.MinInterval)
		}
		return true, nil
	}
	return false, nil
}

func (t *ThrottledRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) {
	if err := r.Context().Err(); err != nil {
		return nil, err
	}
	if remaining := time.Until(t.BlockedUntil()); remaining > 0 {
		return nil, &PausedError{Remaining: remaining}
	}
	if err := t.checkAdmission(r.Context()); err != nil {
		return nil, err
	}

	// Acquire the concurrency semaphore BEFORE reserving a pacing slot so cancelled semaphore
	// waits can never leak slots, and hold it until the response body is closed.
	sem := t.concurrencySem()
	select {
	case sem <- struct{}{}:
	case <-r.Context().Done():
		return nil, r.Context().Err()
	}

	var releaseOnce sync.Once
	releaseSem := func() {
		releaseOnce.Do(func() { <-sem })
	}
	handoff := false
	defer func() {
		if !handoff {
			releaseSem()
		}
	}()

	for {
		wait, reserved, err := t.reserve(r)
		if err != nil {
			return nil, err
		}
		if wait == 0 {
			break
		}
		timer := time.NewTimer(wait)
		select {
		case <-timer.C:
		case <-r.Context().Done():
			timer.Stop()
			t.release(reserved)
			return nil, r.Context().Err()
		}
		if err := r.Context().Err(); err != nil {
			t.release(reserved)
			return nil, err
		}
		retry, blockedErr := t.postWaitAction(reserved)
		if blockedErr != nil {
			return nil, blockedErr
		}
		if !retry {
			break
		}
	}

	rt := t.RoundTripper
	if rt == nil {
		rt = http.DefaultTransport
	}
	resp, err := rt.RoundTrip(r)
	if err != nil || resp == nil {
		return resp, err
	}
	t.observe(resp)
	if resp.Body == nil {
		return resp, nil
	}
	resp.Body = &releaseOnCloseBody{
		ReadCloser: resp.Body,
		release:    releaseSem,
	}
	handoff = true
	return resp, nil
}

// observe starts a global cooldown when the upstream signals overload, and a global pause when it
// answers with a bot challenge.
func (t *ThrottledRoundTripper) observe(resp *http.Response) {
	if isBlockStatus(resp.StatusCode) {
		until := time.Now().Add(t.blockPause())
		t.mu.Lock()
		t.blockedUntil = laterOf(t.blockedUntil, until)
		t.mu.Unlock()
		return
	}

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
	if secs, err := strconv.ParseInt(value, 10, 64); err == nil || errors.Is(err, strconv.ErrRange) {
		if secs <= 0 {
			return DefaultCooldown
		}
		if secs >= int64(MaxCooldown/time.Second) {
			return MaxCooldown
		}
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
