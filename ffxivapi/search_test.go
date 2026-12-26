package ffxivapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"sort"
	"strings"
	"testing"

	"github.com/PuerkitoBio/goquery"
)

type mapLodestoneClient struct {
	pages       map[string]string
	calls       []string
	invalidated []string
}

func (m *mapLodestoneClient) Invalidate(query string) {
	m.invalidated = append(m.invalidated, query)
}

func (m *mapLodestoneClient) Request(query string) (io.ReadCloser, error) {
	return m.RequestContext(context.Background(), query)
}

func (m *mapLodestoneClient) RequestContext(ctx context.Context, query string) (io.ReadCloser, error) {
	m.calls = append(m.calls, query)
	return io.NopCloser(bytes.NewBufferString(m.pages[query])), nil
}

func TestMatchesNameQuery(t *testing.T) {
	cases := []struct {
		name  string
		query string
		want  bool
	}{
		// Two-word matching: exact first name + contains last name
		{"Shin Sakura", "Shin Sakura", true},
		{"Shin Sakuraba", "shin sakura", true},
		{"Shin Asakura", "shin sakura", true},
		{"Shin Sakura", "  SHIN   SAKURA ", true},
		{"Shin Sakura", `"Shin Sakura"`, true},
		{"Shin Sakura", "shin kura", true},
		{"Shinta Sakuragi", "shin sakura", false},
		{"Kenshin Sakura", "shin sakura", false},
		{"Seishin Sakura", "shin sakura", false},
		{"Sakura Shin", "Shin Sakura", false},
		{"Shinji Kurosawa", "Shin Sakura", false},
		{"Akira Shin-Sakura", "Shin Sakura", false},
		{"Y'shtola Rhul", "y'shtola rhul", true},
		{"Y'shtola Rhul", "y'sh rhul", false},
		{"Rhul Y'shtola", "y'shtola rhul", false},

		// Single-word matching: contains in first name only
		{"Shin Sakura", "Shin", true},
		{"Shinta Kurosawa", "shin", true},
		{"Kenshin Sakurai", "shin", true},
		{"Sakura Shin", "Shin", false},
		{"Cloud Strife", "Strife", false},

		// Edge cases
		{"Shin Sakura", "", false},
		{"Shin Sakura", "Shin Sakura Extra", false},
	}

	for _, tc := range cases {
		if got := matchesNameQuery(tc.name, tc.query); got != tc.want {
			t.Errorf("matchesNameQuery(%q, %q) = %v, want %v", tc.name, tc.query, got, tc.want)
		}
	}
}

func TestSearchPageQuotedFirstRankingAndFallback(t *testing.T) {
	quotedHTML := `
	<html><body>
		<li class="btn__pager__current">Page 1 of 1</li>
		<a class="entry__link" href="/lodestone/character/1003/">
			<img src="https://img2.finalfantasyxiv.com/f/a3.jpg" />
			<p class="entry__name">  Kenshin Sakura  </p>
			<p class="entry__world">  Famfrit (Primal)  </p>
		</a>
		<a class="entry__link" href="/lodestone/character/1002/">
			<img src="https://img2.finalfantasyxiv.com/f/a2.jpg" />
			<p class="entry__name">  Shin Sakuraba  </p>
			<p class="entry__world">  Typhon (Elemental)  </p>
		</a>
		<a class="entry__link" href="/lodestone/character/1001/">
			<img src="https://img2.finalfantasyxiv.com/f/a1.jpg" />
			<p class="entry__name">  Shin Sakura  </p>
			<p class="entry__world">  Faerie (Aether)  </p>
		</a>
		<a class="entry__link" href="/lodestone/character/1004/">
			<img src="https://img2.finalfantasyxiv.com/f/a4.jpg" />
			<p class="entry__name">  Shin-sakura Test  </p>
			<p class="entry__world">  Faerie (Aether)  </p>
		</a>
	</body></html>`

	zeroHTML := `<html><body><p class="parts__zero">No results</p></body></html>`
	unquotedFallbackHTML := `
	<html><body>
		<li class="btn__pager__current">Page 1 of 2</li>
		<a class="entry__link" href="/lodestone/character/2001/">
			<img src="https://img2.finalfantasyxiv.com/f/b1.jpg" />
			<p class="entry__name">  Kenshin Sakura  </p>
			<p class="entry__world">  Faerie (Aether)  </p>
		</a>
		<a class="entry__link" href="/lodestone/character/2002/">
			<img src="https://img2.finalfantasyxiv.com/f/b2.jpg" />
			<p class="entry__name">  Shin Sakura  </p>
			<p class="entry__world">  Faerie (Aether)  </p>
		</a>
	</body></html>`

	client := &mapLodestoneClient{
		pages: map[string]string{
			`/lodestone/character/?page=1&q=%22shin+sakura%22&worldname=`: quotedHTML,
			`/lodestone/character/?page=1&q=%22shin+kura%22&worldname=`:   zeroHTML,
			`/lodestone/character/?page=1&q=shin+kura&worldname=`:         unquotedFallbackHTML,
		},
	}
	api := &FFXIVAPI{Lodestone: client}

	// 1. Two-word search uses quoted Lodestone query (1 request), requires exact first name
	//    (excluding "Kenshin Sakura" and "Shin-sakura Test"), and ranks exact "Shin Sakura" before "Shin Sakuraba".
	res, err := api.SearchPage("Shin Sakura", "", 1)
	if err != nil {
		t.Fatalf("SearchPage failed: %v", err)
	}
	if len(client.calls) != 1 {
		t.Fatalf("expected 1 quoted Lodestone request, got %d (%v)", len(client.calls), client.calls)
	}
	if len(res.Results) != 2 {
		t.Fatalf("expected 2 filtered results, got %+v", res.Results)
	}
	if res.Results[0].Name != "Shin Sakura" || res.Results[1].Name != "Shin Sakuraba" {
		t.Fatalf("expected ranked order [Shin Sakura, Shin Sakuraba], got %+v", res.Results)
	}

	// 2. Interior last-name substring ("Shin kura") falls back from empty quoted search to unquoted
	//    and still enforces exact first name ("Shin") + contains last name ("kura").
	client.calls = nil
	fallbackRes, err := api.SearchPage("Shin kura", "", 1)
	if err != nil {
		t.Fatalf("SearchPage fallback failed: %v", err)
	}
	if len(client.calls) != 2 {
		t.Fatalf("expected 2 requests (quoted miss + unquoted fallback), got %d", len(client.calls))
	}
	if len(fallbackRes.Results) != 1 || fallbackRes.Results[0].Name != "Shin Sakura" {
		t.Fatalf("expected [Shin Sakura] from fallback, got %+v", fallbackRes.Results)
	}

	// 3. Requesting page 2 on a 1-page quoted search returns empty without falling back to unquoted page 2.
	client.calls = nil
	p2Res, err := api.SearchPage("SHIN SAKURA", "", 2)
	if err != nil {
		t.Fatalf("SearchPage page 2 failed: %v", err)
	}
	if len(p2Res.Results) != 0 || p2Res.TotalPages != 1 {
		t.Fatalf("expected empty page 2 with TotalPages=1, got %+v", p2Res)
	}
	if len(client.calls) != 1 {
		t.Fatalf("expected only 1 page-1 check (no unquoted fallback on page 2), got %v", client.calls)
	}
}

func TestDynamicJobParsing(t *testing.T) {
	charHTML := `
	<html><body>
		<p class="frame__chara__name">  Shin Sakura </p>
		<p class="frame__chara__world">  Faerie (Aether) </p>
		<div class="frame__chara__face"><img src="https://img2.finalfantasyxiv.com/f/a1.jpg" /></div>
		<div class="character__class_icon"><img src="https://lds-img.finalfantasyxiv.com/h/_/kLob-U-yh652LQPX1NHpLlUYQY.png" /></div>
		<div class="character__class__data"><p>LEVEL 100</p></div>
		<div class="character__level__list"><ul>
			<li><img src="https://lds-img.finalfantasyxiv.com/h/7/cLlXUaeMPJDM2nBhIeM-uDmPzM.png" data-tooltip="Reaper">90</li>
			<li><img src="https://lds-img.finalfantasyxiv.com/h/g/_oYApASVVReLLmsokuCJGkEpk0.png" data-tooltip="Sage">90</li>
			<li><img src="https://lds-img.finalfantasyxiv.com/h/C/WojNTqMJ_Ye1twvkIhw825zc20.png" data-tooltip="Viper">100</li>
			<li><img src="https://lds-img.finalfantasyxiv.com/h/_/kLob-U-yh652LQPX1NHpLlUYQY.png" data-tooltip="Pictomancer">100</li>
		</ul></div>
	</body></html>`

	api := &FFXIVAPI{
		Lodestone: &mapLodestoneClient{
			pages: map[string]string{
				"/lodestone/character/1001/": charHTML,
			},
		},
	}

	char, err := api.Character(1001)
	if err != nil {
		t.Fatalf("Character failed: %v", err)
	}
	if char.Name != "Shin Sakura" || char.World != "Faerie (Aether)" {
		t.Fatalf("expected trimmed Name/World, got %+v", char)
	}
	if len(char.ClassJobs) != 1 || char.ClassJobs[0].Name != "Pictomancer" || char.ClassJobs[0].Level != 100 {
		t.Fatalf("expected Pictomancer lvl 100, got %+v", char.ClassJobs)
	}
}

func TestTitleCase(t *testing.T) {
	cases := map[string]string{
		"faerie":        "Faerie",
		"FAERIE":        "Faerie",
		"  faerie  ":    "Faerie",
		"_dc_Aether":    "_dc_Aether",
		"_dc_aether":    "_dc_Aether",
		"_dc_AETHER":    "_dc_Aether",
		"_DC_AETHER":    "_dc_Aether",
		"_DC_Elemental": "_dc_Elemental",
		"_dc_":          "_dc_",
		"":              "",
	}
	for in, want := range cases {
		if got := titleCase(in); got != want {
			t.Errorf("titleCase(%q) = %q, want %q", in, got, want)
		}
	}
	if got := buildSearchParams("shin", "_dc_Aether", 1).Get("worldname"); got != "_dc_Aether" {
		t.Errorf("worldname = %q, want _dc_Aether", got)
	}
}

func TestParseTotalPages_LocaleIndependent(t *testing.T) {
	cases := []struct {
		html string
		want int
	}{
		{`<li class="btn__pager__current">Page 1 of 7</li>`, 7},
		{`<li class="btn__pager__current">Seite 2 von 9</li>`, 9},
		{`<li class="btn__pager__current">1ページ / 3ページ</li>`, 3},
		{`<li class="btn__pager__current">Page 1 of 25</li>`, MaxSearchPages},
		{`<a class="btn__pager__next--all" href="/lodestone/character/?q=shin&amp;page=12">x</a>`, 12},
		{`<li class="btn__pager__current">???</li><a class="btn__pager__next--all" href="javascript:void(0);"></a>`, 1},
		{``, 1},
	}
	for _, tc := range cases {
		doc, err := goquery.NewDocumentFromReader(strings.NewReader("<html><body>" + tc.html + "</body></html>"))
		if err != nil {
			t.Fatalf("parse: %v", err)
		}
		if got := parseTotalPages(doc); got != tc.want {
			t.Errorf("parseTotalPages(%s) = %d, want %d", tc.html, got, tc.want)
		}
	}
}

func TestSearchPage_InvalidQueries(t *testing.T) {
	client := &mapLodestoneClient{pages: map[string]string{}}
	api := &FFXIVAPI{Lodestone: client}

	for _, name := range []string{"Shin Sakura Extra", `""`, "   ", "---", "'''", "Cloud123", strings.Repeat("a", 16)} {
		if _, err := api.SearchPage(name, "", 1); !errors.Is(err, ErrInvalidQuery) {
			t.Errorf("SearchPage(%q) error = %v, want ErrInvalidQuery", name, err)
		}
	}
	for _, world := range []string{"NotAWorld", "_dc_FakeDC"} {
		if _, err := api.SearchPage("Cloud", world, 1); !errors.Is(err, ErrInvalidQuery) {
			t.Errorf("SearchPage(world=%q) error = %v, want ErrInvalidQuery", world, err)
		}
	}
	if _, err := api.SearchPage("Shin", "", MaxSearchPages+1); !errors.Is(err, ErrInvalidQuery) {
		t.Errorf("out-of-range page error = %v, want ErrInvalidQuery", err)
	}
	if len(client.calls) != 0 {
		t.Fatalf("invalid queries must not reach the Lodestone, got %v", client.calls)
	}
}

func TestSearchPage_UnexpectedPageIsParseErrorAndInvalidates(t *testing.T) {
	const query = `/lodestone/character/?page=1&q=cloud&worldname=`
	client := &mapLodestoneClient{pages: map[string]string{
		query: `<html><body><h1>Under maintenance</h1></body></html>`,
	}}
	api := &FFXIVAPI{Lodestone: client}
	if _, err := api.SearchPage("Cloud", "", 1); !errors.Is(err, ErrParse) {
		t.Fatalf("expected ErrParse, got %v", err)
	}
	if len(client.invalidated) != 1 || client.invalidated[0] != query {
		t.Fatalf("expected %q to be invalidated, got %v", query, client.invalidated)
	}
}

func jsonKeys(t *testing.T, v any) []string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// The Express server depends on these exact field names.
func TestJSONWireFormat(t *testing.T) {
	check := func(name string, got []string, want string) {
		t.Helper()
		if strings.Join(got, ",") != want {
			t.Errorf("%s keys = %v, want %s", name, got, want)
		}
	}
	check("Character", jsonKeys(t, Character{}), "Avatar,City,ClassJobs,FC,GC,ID,Name,Nameday,ParsedAt,Portrait,World")
	check("Character.GC", jsonKeys(t, Character{}.GC), "Name,Rank")
	check("Character.FC", jsonKeys(t, Character{}.FC), "ID,Name")
	check("ClassJob", jsonKeys(t, ClassJob{}), "Level,Name")
	check("SearchResult", jsonKeys(t, SearchResult{}), "Avatar,ID,Lang,Level,Name,World")
	check("SearchPageResult", jsonKeys(t, SearchPageResult{}), "page,results,totalPages")
}
