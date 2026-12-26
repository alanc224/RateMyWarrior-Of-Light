package lodestone

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func makeResponse(status int, body string) *http.Response {
	return &http.Response{
		StatusCode: status,
		Status:     http.StatusText(status),
		Proto:      "HTTP/1.1",
		ProtoMajor: 1,
		ProtoMinor: 1,
		Header:     make(http.Header),
		Body:       io.NopCloser(bytes.NewBufferString(body)),
	}
}

// waitForWaiters blocks until n callers have joined the in-flight request for url.
func waitForWaiters(t *testing.T, cache *CacheRoundTripper, url string, n int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		cache.mu.Lock()
		got := -1
		if call, ok := cache.inflight[url]; ok {
			got = call.waiters
		}
		cache.mu.Unlock()
		if got >= n {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %d waiters on %s (have %d)", n, url, got)
		}
		time.Sleep(time.Millisecond)
	}
}

func cacheGet(t *testing.T, cache *CacheRoundTripper, url string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	resp, err := cache.RoundTrip(req)
	if err != nil {
		t.Fatalf("roundtrip %s: %v", url, err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, string(b)
}

func TestCacheRoundTripper_NoPrematureEvictionAfterExpiryReinsert(t *testing.T) {
	var calls int32
	cache := &CacheRoundTripper{
		MaxAge:     time.Minute,
		MaxEntries: 2,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			atomic.AddInt32(&calls, 1)
			return makeResponse(http.StatusOK, r.URL.Path), nil
		}),
	}

	if _, got := cacheGet(t, cache, "https://example.test/a"); got != "/a" {
		t.Fatalf("expected /a, got %q", got)
	}
	// Force expiry without sleeping
	cache.mu.Lock()
	cache.entries["https://example.test/a"].Value.(*cachedResponse).expiresAt = time.Now().Add(-time.Second)
	cache.mu.Unlock()

	if _, got := cacheGet(t, cache, "https://example.test/a"); got != "/a" {
		t.Fatalf("expected /a, got %q", got)
	}
	if _, got := cacheGet(t, cache, "https://example.test/b"); got != "/b" {
		t.Fatalf("expected /b, got %q", got)
	}

	beforeHits := atomic.LoadInt32(&calls)
	cacheGet(t, cache, "https://example.test/a")
	cacheGet(t, cache, "https://example.test/b")
	if extra := atomic.LoadInt32(&calls) - beforeHits; extra != 0 {
		t.Fatalf("expected cache hits for /a and /b, got %d extra upstream calls", extra)
	}

	cache.mu.Lock()
	orderLen := cache.order.Len()
	mapLen := len(cache.entries)
	cache.mu.Unlock()
	if orderLen != mapLen || orderLen != 2 {
		t.Fatalf("expected orderLen==mapLen==2, got orderLen=%d mapLen=%d", orderLen, mapLen)
	}
}

func TestCacheRoundTripper_DoesNotCacheNon200(t *testing.T) {
	var calls int32
	cache := &CacheRoundTripper{
		MaxAge:     time.Minute,
		MaxEntries: 10,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			atomic.AddInt32(&calls, 1)
			return makeResponse(http.StatusFound, "redirect"), nil
		}),
	}

	for i := 0; i < 2; i++ {
		status, body := cacheGet(t, cache, "https://example.test/redirect")
		if status != http.StatusFound || body != "redirect" {
			t.Fatalf("unexpected response %d %q", status, body)
		}
	}

	if got := atomic.LoadInt32(&calls); got != 2 {
		t.Fatalf("expected 302 responses not to be cached (2 upstream calls), got %d", got)
	}
}

func TestCacheRoundTripper_CoalescesConcurrentMisses(t *testing.T) {
	var upstreamCalls int32
	gate := make(chan struct{})
	const url = "https://example.test/char/123"

	cache := &CacheRoundTripper{
		MaxAge:     time.Minute,
		MaxEntries: 10,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			atomic.AddInt32(&upstreamCalls, 1)
			<-gate
			return makeResponse(http.StatusOK, "shared-body"), nil
		}),
	}

	const workers = 5
	var wg sync.WaitGroup
	results := make([]string, workers)
	errs := make([]error, workers)

	run := func(idx int) {
		defer wg.Done()
		req, _ := http.NewRequest(http.MethodGet, url, nil)
		resp, err := cache.RoundTrip(req)
		if err != nil {
			errs[idx] = err
			return
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			errs[idx] = err
			return
		}
		results[idx] = string(b)
	}

	wg.Add(1)
	go run(0)
	waitForWaiters(t, cache, url, 0) // leader registered
	for i := 1; i < workers; i++ {
		wg.Add(1)
		go run(i)
	}
	waitForWaiters(t, cache, url, workers-1)
	close(gate)
	wg.Wait()

	if got := atomic.LoadInt32(&upstreamCalls); got != 1 {
		t.Fatalf("expected 1 coalesced upstream call, got %d", got)
	}
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("worker %d failed: %v", i, errs[i])
		}
		if results[i] != "shared-body" {
			t.Fatalf("worker %d expected shared-body, got %q", i, results[i])
		}
	}
}

func TestCacheRoundTripper_FollowersShareLeaderNon200WithoutRefetch(t *testing.T) {
	var upstreamCalls int32
	gate := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&upstreamCalls, 1)
		<-gate
		rw.Header().Set("Retry-After", "7")
		rw.WriteHeader(http.StatusTooManyRequests)
		_, _ = rw.Write([]byte("slow down"))
	}))
	defer srv.Close()

	cache := &CacheRoundTripper{MaxAge: time.Minute, RoundTripper: srv.Client().Transport}
	url := srv.URL + "/lodestone/character/1/"

	const workers = 5
	type result struct {
		status     int
		body       string
		retryAfter string
		hasRequest bool
		err        error
	}
	results := make(chan result, workers)
	run := func() {
		req, _ := http.NewRequest(http.MethodGet, url, nil)
		resp, err := cache.RoundTrip(req)
		if err != nil {
			results <- result{err: err}
			return
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		results <- result{status: resp.StatusCode, body: string(b), retryAfter: resp.Header.Get("Retry-After"), hasRequest: resp.Request == req, err: err}
	}

	go run()
	waitForWaiters(t, cache, url, 0)
	for i := 1; i < workers; i++ {
		go run()
	}
	waitForWaiters(t, cache, url, workers-1)
	close(gate)

	for i := 0; i < workers; i++ {
		r := <-results
		if r.err != nil {
			t.Fatalf("caller failed: %v", r.err)
		}
		if r.status != http.StatusTooManyRequests || r.body != "slow down" || r.retryAfter != "7" || !r.hasRequest {
			t.Fatalf("unexpected shared response: %+v", r)
		}
	}
	if got := atomic.LoadInt32(&upstreamCalls); got != 1 {
		t.Fatalf("expected followers to reuse the leader's 429 (1 upstream call), got %d", got)
	}

	// Non-200 must not be cached: a later request goes upstream again
	status, _ := cacheGet(t, cache, url)
	if status != http.StatusTooManyRequests || atomic.LoadInt32(&upstreamCalls) != 2 {
		t.Fatalf("expected uncached 429 refetch, status=%d calls=%d", status, atomic.LoadInt32(&upstreamCalls))
	}
}

func TestCacheRoundTripper_BoundsNon200Body(t *testing.T) {
	big := strings.Repeat("x", maxErrorBodySize*2)
	cache := &CacheRoundTripper{
		MaxAge: time.Minute,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return makeResponse(http.StatusBadGateway, big), nil
		}),
	}
	status, body := cacheGet(t, cache, "https://example.test/big-error")
	if status != http.StatusBadGateway || len(body) != maxErrorBodySize {
		t.Fatalf("expected 502 with %d-byte body, got %d with %d bytes", maxErrorBodySize, status, len(body))
	}
}

func TestCacheRoundTripper_CompressesCachedHTML(t *testing.T) {
	largeHTML := string(bytes.Repeat([]byte("<div class=\"entry\">Shin Sakura</div>"), 1000))
	calls := 0
	cache := &CacheRoundTripper{
		MaxAge:     time.Minute,
		MaxEntries: 10,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			return makeResponse(http.StatusOK, largeHTML), nil
		}),
	}

	for i := 0; i < 2; i++ {
		if _, b := cacheGet(t, cache, "https://example.test/large"); b != largeHTML {
			t.Fatalf("roundtrip %d body mismatch: got %d bytes, want %d bytes", i, len(b), len(largeHTML))
		}
	}

	if calls != 1 {
		t.Fatalf("expected 1 upstream call, got %d", calls)
	}

	cache.mu.Lock()
	entry := cache.entries["https://example.test/large"].Value.(*cachedResponse)
	storedLen := len(entry.compressedBody)
	storedCap := cap(entry.compressedBody)
	cache.mu.Unlock()

	if storedLen >= len(largeHTML)/5 {
		t.Fatalf("expected compressed entry to be much smaller than %d bytes, got %d bytes", len(largeHTML), storedLen)
	}
	// bytes.Clone allocates a fresh slice, rounded only to Go's malloc size class (not the buffer's 2x growth)
	wantMaxCap := cap(bytes.Clone(make([]byte, storedLen)))
	if storedCap > wantMaxCap {
		t.Fatalf("expected compressed body without buffer spare capacity, len=%d cap=%d (max %d)", storedLen, storedCap, wantMaxCap)
	}
}

func TestCacheRoundTripper_LeaderCancelDoesNotFailFollowers(t *testing.T) {
	release := make(chan struct{})
	var upstreamCalls int32
	const url = "https://example.test/shared"

	cache := &CacheRoundTripper{
		MaxAge:     time.Minute,
		MaxEntries: 10,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			atomic.AddInt32(&upstreamCalls, 1)
			<-release
			if err := r.Context().Err(); err != nil {
				return nil, err
			}
			return makeResponse(http.StatusOK, "survived-leader-cancel"), nil
		}),
	}

	leaderCtx, cancelLeader := context.WithCancel(context.Background())
	leaderErr := make(chan error, 1)
	go func() {
		req, _ := http.NewRequestWithContext(leaderCtx, http.MethodGet, url, nil)
		resp, err := cache.RoundTrip(req)
		if err == nil {
			_ = resp.Body.Close()
		}
		leaderErr <- err
	}()
	waitForWaiters(t, cache, url, 0)

	followerDone := make(chan string, 1)
	followerErr := make(chan error, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodGet, url, nil)
		resp, err := cache.RoundTrip(req)
		if err != nil {
			followerErr <- err
			return
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			followerErr <- err
			return
		}
		followerDone <- string(b)
	}()
	waitForWaiters(t, cache, url, 1)

	// The leader's caller stops waiting as soon as its own context is done, while upstream is still blocked
	cancelLeader()
	select {
	case err := <-leaderErr:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected leader to return context.Canceled, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("leader did not return after its context was cancelled")
	}
	close(release)

	select {
	case err := <-followerErr:
		t.Fatalf("follower failed after leader canceled: %v", err)
	case body := <-followerDone:
		if body != "survived-leader-cancel" {
			t.Fatalf("unexpected follower body: %q", body)
		}
	}

	// The shared fetch still populated the cache
	if _, body := cacheGet(t, cache, url); body != "survived-leader-cancel" || atomic.LoadInt32(&upstreamCalls) != 1 {
		t.Fatalf("expected cached body after leader cancel, got %q with %d upstream calls", body, atomic.LoadInt32(&upstreamCalls))
	}
}

func TestCacheRoundTripper_Invalidate(t *testing.T) {
	var calls int32
	cache := &CacheRoundTripper{
		MaxAge: time.Minute,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			atomic.AddInt32(&calls, 1)
			return makeResponse(http.StatusOK, "page"), nil
		}),
	}
	const url = "https://example.test/lodestone/character/?page=1&q=shin"
	cacheGet(t, cache, url)
	cacheGet(t, cache, url)
	if got := atomic.LoadInt32(&calls); got != 1 {
		t.Fatalf("expected cached second request, got %d upstream calls", got)
	}

	cache.Invalidate(url)
	cache.Invalidate("https://example.test/not-cached") // no-op
	cacheGet(t, cache, url)
	if got := atomic.LoadInt32(&calls); got != 2 {
		t.Fatalf("expected refetch after Invalidate, got %d upstream calls", got)
	}
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if len(cache.entries) != 1 || cache.totalBytes != int64(len(cache.entries[url].Value.(*cachedResponse).compressedBody)) {
		t.Fatalf("unexpected cache accounting: entries=%d totalBytes=%d", len(cache.entries), cache.totalBytes)
	}
}

func TestCacheRoundTripper_LRUOnHit(t *testing.T) {
	var calls int32
	cache := &CacheRoundTripper{
		MaxAge:     time.Minute,
		MaxEntries: 2,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			atomic.AddInt32(&calls, 1)
			return makeResponse(http.StatusOK, r.URL.Path), nil
		}),
	}
	cacheGet(t, cache, "https://example.test/a")
	cacheGet(t, cache, "https://example.test/b")
	cacheGet(t, cache, "https://example.test/a") // hit: /a becomes most recently used
	cacheGet(t, cache, "https://example.test/c") // evicts least recently used (/b)

	cache.mu.Lock()
	_, hasA := cache.entries["https://example.test/a"]
	_, hasB := cache.entries["https://example.test/b"]
	cache.mu.Unlock()
	if !hasA || hasB {
		t.Fatalf("expected LRU eviction of /b and retention of /a, hasA=%v hasB=%v", hasA, hasB)
	}
	if got := atomic.LoadInt32(&calls); got != 3 {
		t.Fatalf("expected 3 upstream calls, got %d", got)
	}
}

func TestCacheRoundTripper_ByteBudgetEviction(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	bodies := map[string][]byte{}
	var maxCompressed int64
	for _, p := range []string{"/a", "/b", "/c"} {
		b := make([]byte, 8<<10)
		rng.Read(b) // incompressible, so every entry has nearly the same compressed size
		bodies[p] = b
		c, err := compressBody(b)
		if err != nil {
			t.Fatalf("compress: %v", err)
		}
		if int64(len(c)) > maxCompressed {
			maxCompressed = int64(len(c))
		}
	}

	budget := maxCompressed*2 + maxCompressed/2
	cache := &CacheRoundTripper{
		MaxAge:     time.Minute,
		MaxEntries: 100,
		MaxBytes:   budget,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return makeResponse(http.StatusOK, string(bodies[r.URL.Path])), nil
		}),
	}
	for _, p := range []string{"/a", "/b", "/c"} {
		if _, body := cacheGet(t, cache, "https://example.test"+p); body != string(bodies[p]) {
			t.Fatalf("body mismatch for %s", p)
		}
	}

	cache.mu.Lock()
	defer cache.mu.Unlock()
	if _, ok := cache.entries["https://example.test/a"]; ok {
		t.Fatal("expected oldest entry /a to be evicted by the byte budget")
	}
	if len(cache.entries) != 2 {
		t.Fatalf("expected 2 entries within budget, got %d", len(cache.entries))
	}
	var sum int64
	for _, elem := range cache.entries {
		sum += int64(len(elem.Value.(*cachedResponse).compressedBody))
	}
	if sum != cache.totalBytes || cache.totalBytes > budget {
		t.Fatalf("byte accounting off: sum=%d totalBytes=%d budget=%d", sum, cache.totalBytes, budget)
	}
}

func TestCacheRoundTripper_SkipsEntriesLargerThanBudget(t *testing.T) {
	rng := rand.New(rand.NewSource(2))
	body := make([]byte, 4<<10)
	rng.Read(body)
	var calls int32
	cache := &CacheRoundTripper{
		MaxAge:   time.Minute,
		MaxBytes: 1 << 10,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			atomic.AddInt32(&calls, 1)
			return makeResponse(http.StatusOK, string(body)), nil
		}),
	}
	cacheGet(t, cache, "https://example.test/huge")
	cacheGet(t, cache, "https://example.test/huge")
	if got := atomic.LoadInt32(&calls); got != 2 {
		t.Fatalf("expected oversize entry not to be cached, got %d upstream calls", got)
	}
}

func TestPooledGzipReadCloser_ReadAfterClose(t *testing.T) {
	compressed, err := compressBody([]byte("hello"))
	if err != nil {
		t.Fatalf("compress: %v", err)
	}
	rc, err := openCompressedBody(compressed)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if err := rc.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if err := rc.Close(); err != nil {
		t.Fatalf("second close: %v", err)
	}
	if _, err := rc.Read(make([]byte, 8)); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("expected io.ErrClosedPipe after Close, got %v", err)
	}
}

func TestCacheRoundTripper_ErrDocumentTooLargePropagates(t *testing.T) {
	oversize := make([]byte, MaxDocumentSize+1)
	cache := &CacheRoundTripper{
		MaxAge: time.Minute,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			resp := makeResponse(http.StatusOK, "")
			resp.Body = io.NopCloser(bytes.NewReader(oversize))
			return resp, nil
		}),
	}
	req, _ := http.NewRequest(http.MethodGet, "https://example.test/too-large", nil)
	if _, err := cache.RoundTrip(req); !errors.Is(err, ErrDocumentTooLarge) {
		t.Fatalf("expected ErrDocumentTooLarge, got %v", err)
	}
}

func TestCacheRoundTripper_CoalesceOnlyCancelsWhenAllWaitersDisconnect(t *testing.T) {
	const targetURL = "https://example.test/coalesce-only"

	// 1. Lone leader disconnects in MaxAge == 0 mode -> upstream fetch context is cancelled
	upstreamStarted := make(chan struct{}, 1)
	upstreamCancelled := make(chan struct{}, 1)
	cache := &CacheRoundTripper{
		MaxAge: 0,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			upstreamStarted <- struct{}{}
			<-r.Context().Done()
			upstreamCancelled <- struct{}{}
			return nil, r.Context().Err()
		}),
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		_, err := cache.RoundTrip(req)
		done <- err
	}()
	<-upstreamStarted
	cancel()

	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled for lone leader, got %v", err)
	}
	select {
	case <-upstreamCancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream fetch was not cancelled after lone waiter disconnected in MaxAge=0 mode")
	}

	// 2. Leader disconnects while a follower is still waiting -> upstream fetch survives for follower
	release := make(chan struct{})
	cache2 := &CacheRoundTripper{
		MaxAge: 0,
		RoundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			<-release
			if err := r.Context().Err(); err != nil {
				return nil, err
			}
			return makeResponse(http.StatusOK, "for-follower"), nil
		}),
	}
	lCtx, lCancel := context.WithCancel(context.Background())
	lDone := make(chan error, 1)
	go func() {
		req, _ := http.NewRequestWithContext(lCtx, http.MethodGet, targetURL, nil)
		_, err := cache2.RoundTrip(req)
		lDone <- err
	}()
	waitForWaiters(t, cache2, targetURL, 0)

	fBody := make(chan string, 1)
	fErr := make(chan error, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodGet, targetURL, nil)
		resp, err := cache2.RoundTrip(req)
		if err != nil {
			fErr <- err
			return
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			fErr <- err
			return
		}
		fBody <- string(b)
	}()
	waitForWaiters(t, cache2, targetURL, 1)

	lCancel()
	if err := <-lDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected leader context.Canceled, got %v", err)
	}
	close(release)
	select {
	case err := <-fErr:
		t.Fatalf("follower failed after leader cancelled: %v", err)
	case body := <-fBody:
		if body != "for-follower" {
			t.Fatalf("unexpected follower body %q", body)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for follower")
	}
}
