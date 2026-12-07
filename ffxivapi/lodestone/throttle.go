package lodestone

import (
	"net/http"
	"sync"
	"time"
)

// ThrottledRoundTripper spaces outgoing requests at least MinInterval apart across all callers,
// so a burst of searches can't flood the Lodestone. Place it below any cache so cache hits aren't delayed.
type ThrottledRoundTripper struct {
	RoundTripper http.RoundTripper
	MinInterval  time.Duration

	mu   sync.Mutex
	next time.Time
}

func (t *ThrottledRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) {
	if t.MinInterval > 0 {
		t.mu.Lock()
		now := time.Now()
		wait := t.next.Sub(now)
		if wait < 0 {
			wait = 0
		}
		t.next = now.Add(wait + t.MinInterval)
		t.mu.Unlock()

		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-timer.C:
			case <-r.Context().Done():
				timer.Stop()
				return nil, r.Context().Err()
			}
		}
	}

	return t.RoundTripper.RoundTrip(r)
}
