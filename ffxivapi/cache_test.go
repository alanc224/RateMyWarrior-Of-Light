package ffxivapi

import (
	"bytes"
	"context"
	"io"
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
	if IsValidSearchName("One Two Three") || IsValidSearchName("Bad123") {
		t.Fatal("expected invalid search names to fail")
	}
}
