package ffxivapi

import (
	"bytes"
	"context"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type countingClient struct {
	html  string
	calls int
}

func (c *countingClient) Request(query string) (io.ReadCloser, error) {
	c.calls++
	return io.NopCloser(bytes.NewBufferString(c.html)), nil
}

func TestParsedCacheSkipsRefetchAndNeverCachesParseFailures(t *testing.T) {
	const validChar = `<html><body>
		<p class="frame__chara__name">Shin Sakura</p>
		<p class="frame__chara__world">Faerie (Aether)</p>
		<div class="frame__chara__face"><img src="https://img2.finalfantasyxiv.com/f/a.jpg" /></div>
		<div class="character__detail__image"><a href="#"><img src="https://img2.finalfantasyxiv.com/f/p.jpg" /></a></div>
	</body></html>`

	client := &countingClient{html: "<html><body>maintenance page</body></html>"}
	api := &FFXIVAPI{Lodestone: client, CacheTTL: time.Minute, CacheMaxEntries: 10}

	// Bad 200 page must fail AND must not be cached
	if _, err := api.CharacterContext(context.Background(), 42); err == nil {
		t.Fatal("expected parse error for maintenance page")
	}
	client.html = validChar
	ch, err := api.CharacterContext(context.Background(), 42)
	if err != nil {
		t.Fatalf("expected second fetch to succeed once page recovered, got %v", err)
	}
	if ch.Name != "Shin Sakura" || client.calls != 2 {
		t.Fatalf("unexpected character/calls: %+v calls=%d", ch, client.calls)
	}

	// Subsequent full and summary lookups hit the parsed cache (0 extra upstream calls)
	if _, err := api.CharacterContext(context.Background(), 42); err != nil {
		t.Fatalf("cached full fetch failed: %v", err)
	}
	summary, err := api.CharacterSummaryContext(context.Background(), 42)
	if err != nil || summary.Name != "Shin Sakura" {
		t.Fatalf("cached summary fetch failed: %+v %v", summary, err)
	}
	if client.calls != 2 {
		t.Fatalf("expected 2 total upstream calls (cache hits on 3rd & 4th), got %d", client.calls)
	}
}

func TestNormalizeWorldAndSearchName(t *testing.T) {
	if w, ok := NormalizeWorld("tonberry"); !ok || w != "Tonberry" {
		t.Fatalf("expected JP world Tonberry, got (%q, %v)", w, ok)
	}
	if w, ok := NormalizeWorld("_dc_elemental"); !ok || w != "_dc_Elemental" {
		t.Fatalf("expected JP DC _dc_Elemental, got (%q, %v)", w, ok)
	}
	if _, ok := NormalizeWorld("FakeWorld"); ok {
		t.Fatal("expected FakeWorld to be rejected")
	}
	if !IsValidSearchName("Y'shtola Rhul") || !IsValidSearchName(`"G-raha Tia"`) {
		t.Fatal("expected valid FFXIV names to pass")
	}
	if IsValidSearchName("One Two Three") || IsValidSearchName("Bad123") ||
		IsValidSearchName("---") || IsValidSearchName("'''") || IsValidSearchName("-'") ||
		IsValidSearchName("Cloud ---") || IsValidSearchName("--- Cloud") {
		t.Fatal("expected invalid search names to fail")
	}
}

type blockingClient struct {
	html      string
	calls     atomic.Int32
	started   chan struct{}
	gate      chan struct{}
	cancelled chan struct{}
}

func (c *blockingClient) Request(query string) (io.ReadCloser, error) {
	return c.RequestContext(context.Background(), query)
}

func (c *blockingClient) RequestContext(ctx context.Context, query string) (io.ReadCloser, error) {
	c.calls.Add(1)
	if c.started != nil {
		select {
		case c.started <- struct{}{}:
		default:
		}
	}
	if c.gate != nil {
		select {
		case <-c.gate:
		case <-ctx.Done():
			if c.cancelled != nil {
				select {
				case c.cancelled <- struct{}{}:
				default:
				}
			}
			return nil, ctx.Err()
		}
	}
	return io.NopCloser(bytes.NewBufferString(c.html)), nil
}

func waitForFlightWaiters[V any](t *testing.T, g *flightGroup[V], key string, want int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		g.mu.Lock()
		got := 0
		if call, ok := g.calls[key]; ok {
			got = call.waiters
		}
		g.mu.Unlock()
		if got >= want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %d flight waiters on %q (have %d)", want, key, got)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestSingleflightDeduplicatesConcurrentCharacterAndSummaryFetches(t *testing.T) {
	client := &blockingClient{
		html:    fullCharacterHTML,
		started: make(chan struct{}, 1),
		gate:    make(chan struct{}),
	}
	api := &FFXIVAPI{Lodestone: client, CacheTTL: time.Minute, CacheMaxEntries: 10}

	const fullWorkers = 4
	const summaryWorkers = 4
	var wg sync.WaitGroup
	fullResults := make([]*Character, fullWorkers)
	summaryResults := make([]*Character, summaryWorkers)
	errs := make(chan error, fullWorkers+summaryWorkers)

	for i := 0; i < fullWorkers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ch, err := api.CharacterContext(context.Background(), 8165427)
			if err != nil {
				errs <- err
				return
			}
			fullResults[idx] = ch
		}(i)
	}
	for i := 0; i < summaryWorkers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ch, err := api.CharacterSummaryContext(context.Background(), 8165427)
			if err != nil {
				errs <- err
				return
			}
			summaryResults[idx] = ch
		}(i)
	}

	waitForFlightWaiters(t, &api.charFlight, "8165427", fullWorkers+summaryWorkers)
	close(client.gate)
	wg.Wait()
	close(errs)

	for err := range errs {
		t.Fatalf("concurrent fetch failed: %v", err)
	}
	if got := client.calls.Load(); got != 1 {
		t.Fatalf("expected 1 coalesced upstream call across %d callers, got %d", fullWorkers+summaryWorkers, got)
	}
	for i, ch := range fullResults {
		if ch == nil || ch.Name != "Y'shtola Rhul" || ch.Portrait == "" || len(ch.ClassJobs) != 1 {
			t.Fatalf("full worker %d got unexpected character: %+v", i, ch)
		}
	}
	for i, ch := range summaryResults {
		if ch == nil || ch.Name != "Y'shtola Rhul" || ch.Portrait != "" || len(ch.ClassJobs) != 0 {
			t.Fatalf("summary worker %d got unexpected summary: %+v", i, ch)
		}
	}
}

func TestSingleflightWaiterCancellation(t *testing.T) {
	// 1. Lone caller cancels -> shared fetch context is cancelled promptly
	loneClient := &blockingClient{
		html:      fullCharacterHTML,
		started:   make(chan struct{}, 1),
		gate:      make(chan struct{}),
		cancelled: make(chan struct{}, 1),
	}
	api1 := &FFXIVAPI{Lodestone: loneClient, CacheTTL: time.Minute}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := api1.CharacterContext(ctx, 10)
		done <- err
	}()
	<-loneClient.started
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	select {
	case <-loneClient.cancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("expected singleflight work context to cancel when last waiter disconnected")
	}

	// 2. Leader cancels while follower is waiting -> follower still succeeds
	sharedClient := &blockingClient{
		html:    fullCharacterHTML,
		started: make(chan struct{}, 1),
		gate:    make(chan struct{}),
	}
	api2 := &FFXIVAPI{Lodestone: sharedClient, CacheTTL: time.Minute}
	lCtx, lCancel := context.WithCancel(context.Background())
	lDone := make(chan error, 1)
	go func() {
		_, err := api2.CharacterContext(lCtx, 20)
		lDone <- err
	}()
	waitForFlightWaiters(t, &api2.charFlight, "20", 1)

	fRes := make(chan *Character, 1)
	fErr := make(chan error, 1)
	go func() {
		ch, err := api2.CharacterContext(context.Background(), 20)
		if err != nil {
			fErr <- err
			return
		}
		fRes <- ch
	}()
	waitForFlightWaiters(t, &api2.charFlight, "20", 2)

	lCancel()
	if err := <-lDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected leader context.Canceled, got %v", err)
	}
	close(sharedClient.gate)
	select {
	case err := <-fErr:
		t.Fatalf("follower failed after leader cancelled: %v", err)
	case ch := <-fRes:
		if ch.Name != "Y'shtola Rhul" {
			t.Fatalf("unexpected follower character: %+v", ch)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for follower")
	}
}

func TestUnifiedCharacterCacheSummaryFullAndMutationSafety(t *testing.T) {
	client := &countingClient{html: fullCharacterHTML}
	api := &FFXIVAPI{Lodestone: client, CacheTTL: time.Minute, CacheMaxEntries: 10}

	// Summary-first scrapes once, caches the full Character, and returns only summary fields
	summary1, err := api.CharacterSummaryContext(context.Background(), 42)
	if err != nil {
		t.Fatalf("summary fetch failed: %v", err)
	}
	if summary1.Name != "Y'shtola Rhul" || summary1.World != "Faerie (Aether)" || summary1.Avatar == "" {
		t.Fatalf("missing identity fields in summary: %+v", summary1)
	}
	if summary1.Portrait != "" || len(summary1.ClassJobs) != 0 {
		t.Fatalf("expected summary to omit portrait/class jobs, got %+v", summary1)
	}

	// Subsequent full lookup hits the unified cache without re-scraping
	full1, err := api.CharacterContext(context.Background(), 42)
	if err != nil {
		t.Fatalf("full fetch failed: %v", err)
	}
	if full1.Portrait == "" || len(full1.ClassJobs) != 1 || full1.ClassJobs[0].Name != "Black Mage" {
		t.Fatalf("expected full fields from unified cache, got %+v", full1)
	}
	if client.calls != 1 {
		t.Fatalf("expected 1 total upstream call across summary+full, got %d", client.calls)
	}

	// Mutating the returned struct or slice must not corrupt the cache
	full1.Name = "Corrupted"
	full1.ClassJobs[0].Name = "Corrupted"

	full2, err := api.CharacterContext(context.Background(), 42)
	if err != nil {
		t.Fatalf("second full fetch failed: %v", err)
	}
	if full2.Name != "Y'shtola Rhul" || full2.ClassJobs[0].Name != "Black Mage" {
		t.Fatalf("cache entry was mutated by caller: %+v", full2)
	}

	// Cached summary lookup STILL returns projected summary shape (consistent with cache miss)
	summary2, err := api.CharacterSummaryContext(context.Background(), 42)
	if err != nil {
		t.Fatalf("second summary fetch failed: %v", err)
	}
	if summary2.Portrait != "" || len(summary2.ClassJobs) != 0 {
		t.Fatalf("expected cached summary to omit portrait/class jobs, got %+v", summary2)
	}
	if client.calls != 1 {
		t.Fatalf("expected still 1 upstream call, got %d", client.calls)
	}
}

func TestSingleflightDeduplicatesConcurrentSearchFetches(t *testing.T) {
	const searchHTML = `<html><body>
		<li class="btn__pager__current">Page 1 of 1</li>
		<a class="entry__link" href="/lodestone/character/1001/">
			<img src="https://img2.finalfantasyxiv.com/f/a1.jpg" />
			<p class="entry__name">Shin Sakura</p>
			<p class="entry__world">Faerie (Aether)</p>
		</a>
	</body></html>`
	client := &blockingClient{
		html:    searchHTML,
		started: make(chan struct{}, 1),
		gate:    make(chan struct{}),
	}
	api := &FFXIVAPI{Lodestone: client, CacheTTL: time.Minute, CacheMaxEntries: 10}

	const workers = 5
	var wg sync.WaitGroup
	results := make([]*SearchPageResult, workers)
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			res, err := api.SearchPageContext(context.Background(), "Shin", "", 1)
			if err != nil {
				errs <- err
				return
			}
			results[idx] = res
		}(i)
	}

	key := "/lodestone/character/?page=1&q=shin&worldname=|shin"
	waitForFlightWaiters(t, &api.searchFlight, key, workers)
	close(client.gate)
	wg.Wait()
	close(errs)

	for err := range errs {
		t.Fatalf("concurrent search failed: %v", err)
	}
	if got := client.calls.Load(); got != 1 {
		t.Fatalf("expected 1 upstream search call, got %d", got)
	}

	// Mutating one returned result must not affect subsequent cached reads
	results[0].Results[0].Name = "Corrupted"
	cached, err := api.SearchPageContext(context.Background(), "Shin", "", 1)
	if err != nil {
		t.Fatalf("cached search failed: %v", err)
	}
	if len(cached.Results) != 1 || cached.Results[0].Name != "Shin Sakura" {
		t.Fatalf("cached search result mutated or unexpected: %+v", cached)
	}
	if got := client.calls.Load(); got != 1 {
		t.Fatalf("expected cache hit after singleflight (1 call total), got %d", got)
	}
}

func TestCharacterFreshContextBypassesAndUpdatesCache(t *testing.T) {
	const v1 = `<html><body>
		<p class="frame__chara__name">Old Name</p>
		<p class="frame__chara__world">Faerie (Aether)</p>
		<div class="frame__chara__face"><img src="https://img2.finalfantasyxiv.com/f/a.jpg" /></div>
	</body></html>`
	const v2 = `<html><body>
		<p class="frame__chara__name">New Name</p>
		<p class="frame__chara__world">Cactuar (Aether)</p>
		<div class="frame__chara__face"><img src="https://img2.finalfantasyxiv.com/f/b.jpg" /></div>
	</body></html>`

	client := &countingClient{html: v1}
	api := &FFXIVAPI{Lodestone: client, CacheTTL: time.Hour, CacheMaxEntries: 10}

	first, err := api.CharacterSummaryContext(context.Background(), 42)
	if err != nil || first.Name != "Old Name" {
		t.Fatalf("initial fetch failed: %+v %v", first, err)
	}

	client.html = v2
	// Normal lookup still hits cache
	cached, err := api.CharacterSummaryContext(context.Background(), 42)
	if err != nil || cached.Name != "Old Name" || client.calls != 1 {
		t.Fatalf("expected cached Old Name with 1 call, got %+v calls=%d err=%v", cached, client.calls, err)
	}

	// Fresh lookup bypasses cache and updates it
	fresh, err := api.CharacterSummaryFreshContext(context.Background(), 42)
	if err != nil || fresh.Name != "New Name" || fresh.World != "Cactuar (Aether)" || client.calls != 2 {
		t.Fatalf("expected fresh New Name with 2 calls, got %+v calls=%d err=%v", fresh, client.calls, err)
	}

	// Subsequent normal lookup sees updated cached value
	after, err := api.CharacterSummaryContext(context.Background(), 42)
	if err != nil || after.Name != "New Name" || client.calls != 2 {
		t.Fatalf("expected updated cached New Name with still 2 calls, got %+v calls=%d err=%v", after, client.calls, err)
	}
}
