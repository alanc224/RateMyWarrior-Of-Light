package ffxivapi

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PuerkitoBio/goquery"
	"roob.re/ffxivapi/lodestone"
)

type errorLodestoneClient struct {
	err error
}

func (e *errorLodestoneClient) Request(query string) (io.ReadCloser, error) {
	return e.RequestContext(context.Background(), query)
}

func (e *errorLodestoneClient) RequestContext(ctx context.Context, query string) (io.ReadCloser, error) {
	return nil, e.err
}

func TestNormalizeJobTooltipAndActiveJob(t *testing.T) {
	cases := map[string]string{
		"Ninja / Rogue":           "Ninja",
		"Blue Mage (Limited Job)": "Blue Mage",
		"Mage bleu (job limité)":  "Mage bleu",
		"青魔道士（リミテッドジョブ）":          "青魔道士",
		"  Viper  ":               "Viper",
		"":                        "",
	}
	for in, want := range cases {
		if got := normalizeJobTooltip(in); got != want {
			t.Errorf("normalizeJobTooltip(%q) = %q, want %q", in, got, want)
		}
	}

	html := `
	<html><body>
		<div class="character__level__list"><ul>
			<li><img src="https://lds-img.finalfantasyxiv.com/h/1/nin.png" data-tooltip="Ninja / Rogue">100</li>
			<li><img src="https://lds-img.finalfantasyxiv.com/h/2/blu.png" data-tooltip="Blue Mage (Limited Job)">80</li>
		</ul></div>
	</body></html>`
	doc, err := goquery.NewDocumentFromReader(strings.NewReader(html))
	if err != nil {
		t.Fatalf("failed to parse HTML: %v", err)
	}
	if got := findActiveJobName(doc, "https://lds-img.finalfantasyxiv.com/h/2/blu.png"); got != "Blue Mage" {
		t.Errorf("findActiveJobName(blu) = %q, want Blue Mage", got)
	}
	if got := findActiveJobName(doc, "https://lds-img.finalfantasyxiv.com/h/9/none.png"); got != "" {
		t.Errorf("findActiveJobName(unknown) = %q, want empty", got)
	}
	if got := findActiveJobName(doc, ""); got != "" {
		t.Errorf("findActiveJobName(\"\") = %q, want empty", got)
	}
}

func TestFirstInt(t *testing.T) {
	cases := map[string]int{
		"LEVEL 100":   100,
		"  Niveau 90": 90,
		"Stufe 7":     7,
		"レベル 80":      80,
		"LEVEL -":     0,
		"":            0,
	}
	for in, want := range cases {
		if got := firstInt(in); got != want {
			t.Errorf("firstInt(%q) = %d, want %d", in, got, want)
		}
	}
}

const fullCharacterHTML = `
	<html><body>
		<p class="frame__chara__name">  Y'shtola Rhul  </p>
		<p class="frame__chara__world">  Faerie (Aether)  </p>
		<div class="frame__chara__face"><img src="https://img2.finalfantasyxiv.com/f/avatar.jpg" /></div>
		<div class="character__detail__image"><a href="#"><img src="https://img2.finalfantasyxiv.com/f/portrait.jpg" /></a></div>
		<p class="character-block__birth">  1st Sun of the 1st Astral Moon  </p>
		<div class="character__class_icon"><img src="https://lds-img.finalfantasyxiv.com/h/1/blm.png" /></div>
		<div class="character__class__data"><p>  LEVEL 100  </p></div>
		<div class="character__level__list"><ul>
			<li><img src="https://lds-img.finalfantasyxiv.com/h/1/blm.png" data-tooltip="Black Mage / Thaumaturge">100</li>
		</ul></div>
		<div class="character__profile__data__detail">
			<div class="character-block"><p class="character-block__name">Miqo'te</p></div>
			<div class="character-block"><p class="character-block__name">Thaliak</p></div>
			<div class="character-block"><p class="character-block__name">  Gridania  </p></div>
			<div class="character-block"><p class="character-block__name">  Order of the Twin Adder / Flame Captain  </p></div>
		</div>
		<div class="character__freecompany__name">
			<a href="/lodestone/freecompany/9237023573225362244/">  Scions of the Seventh Dawn  </a>
		</div>
	</body></html>`

func TestCharacterContext_ParsesFullProfile(t *testing.T) {
	api := &FFXIVAPI{
		Lodestone: &mapLodestoneClient{
			pages: map[string]string{
				"/lodestone/character/8165427/": fullCharacterHTML,
			},
		},
	}

	char, err := api.CharacterContext(context.Background(), 8165427)
	if err != nil {
		t.Fatalf("CharacterContext returned error: %v", err)
	}

	if char.ID != 8165427 {
		t.Errorf("ID = %d, want 8165427", char.ID)
	}
	if char.Name != "Y'shtola Rhul" {
		t.Errorf("Name = %q, want %q", char.Name, "Y'shtola Rhul")
	}
	if char.World != "Faerie (Aether)" {
		t.Errorf("World = %q, want %q", char.World, "Faerie (Aether)")
	}
	if char.Avatar != "https://img2.finalfantasyxiv.com/f/avatar.jpg" {
		t.Errorf("Avatar = %q", char.Avatar)
	}
	if char.Portrait != "https://img2.finalfantasyxiv.com/f/portrait.jpg" {
		t.Errorf("Portrait = %q", char.Portrait)
	}
	if char.Nameday != "1st Sun of the 1st Astral Moon" {
		t.Errorf("Nameday = %q", char.Nameday)
	}
	if char.City != "Gridania" {
		t.Errorf("City = %q, want Gridania", char.City)
	}
	if char.GC.Name != "Order of the Twin Adder" || char.GC.Rank != "Flame Captain" {
		t.Errorf("GC = %+v", char.GC)
	}
	if char.FC.ID != "9237023573225362244" || char.FC.Name != "Scions of the Seventh Dawn" {
		t.Errorf("FC = %+v", char.FC)
	}
	if len(char.ClassJobs) != 1 || char.ClassJobs[0].Name != "Black Mage" || char.ClassJobs[0].Level != 100 {
		t.Errorf("ClassJobs = %+v, want [{Black Mage 100}]", char.ClassJobs)
	}
}

func TestCharacterContext_OptionalFieldsAndErrorPropagation(t *testing.T) {
	minimalHTML := `
	<html><body>
		<p class="frame__chara__name">Solo Adventurer</p>
		<p class="frame__chara__world">Cactuar (Aether)</p>
		<div class="character__class__data"><p>LEVEL -</p></div>
	</body></html>`

	api := &FFXIVAPI{
		Lodestone: &mapLodestoneClient{
			pages: map[string]string{
				"/lodestone/character/42/": minimalHTML,
			},
		},
	}

	char, err := api.Character(42)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if char.FC.ID != "" || char.GC.Name != "" {
		t.Errorf("expected empty FC/GC for minimal profile, got FC=%+v GC=%+v", char.FC, char.GC)
	}
	if len(char.ClassJobs) != 1 || char.ClassJobs[0].Level != 0 {
		t.Errorf("expected level 0 for non-numeric level, got %+v", char.ClassJobs)
	}

	// Upstream error should propagate cleanly (wrapped with context)
	sentinel := errors.New("upstream failure")
	errAPI := &FFXIVAPI{Lodestone: &errorLodestoneClient{err: sentinel}}
	_, err = errAPI.Character(999999999)
	if !errors.Is(err, sentinel) {
		t.Fatalf("expected sentinel error, got %v", err)
	}

	// Lodestone 404 maps to ErrNotFound while keeping the HTTPError
	notFoundAPI := &FFXIVAPI{Lodestone: &errorLodestoneClient{err: lodestone.HTTPError(http.StatusNotFound)}}
	_, err = notFoundAPI.Character(1)
	var herr lodestone.HTTPError
	if !errors.Is(err, ErrNotFound) || !errors.As(err, &herr) || herr != http.StatusNotFound {
		t.Fatalf("expected ErrNotFound wrapping HTTPError(404), got %v", err)
	}
}

func TestCharacterContext_MissingProfileIsParseErrorAndInvalidates(t *testing.T) {
	client := &mapLodestoneClient{pages: map[string]string{
		"/lodestone/character/7/": `<html><body><h1>Maintenance</h1></body></html>`,
	}}
	api := &FFXIVAPI{Lodestone: client}
	_, err := api.Character(7)
	if !errors.Is(err, ErrParse) {
		t.Fatalf("expected ErrParse, got %v", err)
	}
	if len(client.invalidated) != 1 || client.invalidated[0] != "/lodestone/character/7/" {
		t.Fatalf("expected the bad page to be invalidated, got %v", client.invalidated)
	}
}

type endlessReader struct{}

func (endlessReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 'a'
	}
	return len(p), nil
}

type readerClient struct{ r io.Reader }

func (c readerClient) Request(string) (io.ReadCloser, error) { return io.NopCloser(c.r), nil }

func TestLodestone_RejectsOversizeDocument(t *testing.T) {
	api := &FFXIVAPI{Lodestone: readerClient{r: io.LimitReader(endlessReader{}, lodestone.MaxDocumentSize+1)}}
	if _, err := api.Character(1); !errors.Is(err, ErrDocumentTooLarge) {
		t.Fatalf("expected ErrDocumentTooLarge, got %v", err)
	}
}

func TestLodestone_OversizeDocumentBehindCacheRoundTripper(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(rw, io.LimitReader(endlessReader{}, lodestone.MaxDocumentSize+1))
	}))
	defer srv.Close()

	cache := &lodestone.CacheRoundTripper{MaxAge: time.Minute, RoundTripper: srv.Client().Transport}
	api := &FFXIVAPI{Lodestone: &lodestone.HTTPClient{
		Server:     srv.URL,
		HTTPClient: &http.Client{Transport: cache},
	}}
	if _, err := api.Character(1); !errors.Is(err, ErrDocumentTooLarge) {
		t.Fatalf("expected ErrDocumentTooLarge behind CacheRoundTripper, got %v", err)
	}
}

// End-to-end through the real HTTP client and cache: an unparseable 200 page must not stick in the cache.
func TestCharacter_BadPageIsNotServedFromCache(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if atomic.AddInt32(&hits, 1) == 1 {
			_, _ = rw.Write([]byte(`<html><body><p>Something went wrong</p></body></html>`))
			return
		}
		_, _ = rw.Write([]byte(fullCharacterHTML))
	}))
	defer srv.Close()

	cache := &lodestone.CacheRoundTripper{MaxAge: time.Minute, RoundTripper: srv.Client().Transport}
	api := &FFXIVAPI{Lodestone: &lodestone.HTTPClient{
		Server:     srv.URL,
		HTTPClient: &http.Client{Transport: cache},
	}}

	if _, err := api.Character(8165427); !errors.Is(err, ErrParse) {
		t.Fatalf("expected ErrParse for the bad page, got %v", err)
	}
	char, err := api.Character(8165427)
	if err != nil {
		t.Fatalf("expected refetched good page, got %v", err)
	}
	if char.Name != "Y'shtola Rhul" {
		t.Fatalf("unexpected character %+v", char)
	}
	if _, err := api.Character(8165427); err != nil {
		t.Fatalf("cached good page failed: %v", err)
	}
	if got := atomic.LoadInt32(&hits); got != 2 {
		t.Fatalf("expected 2 upstream hits (bad page evicted, good page cached), got %d", got)
	}
}
