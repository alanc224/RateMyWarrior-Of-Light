package ffxivapi

import (
	"context"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/PuerkitoBio/goquery"
)

// MaxSearchPages is Lodestone's maximum search pagination ceiling (20 pages × 50 results).
// Because SearchPageContext fetches only a single requested page per call, both world and
// worldless searches can safely navigate up to 20 pages without multi-page fan-out.
const MaxSearchPages = 20

type SearchResult struct {
	ID     int    `json:"ID"`
	Level  int    `json:"Level"`
	Avatar string `json:"Avatar"`
	Lang   string `json:"Lang"`
	Name   string `json:"Name"`
	World  string `json:"World"`
}

type SearchPageResult struct {
	Results    []SearchResult `json:"results"`
	Page       int            `json:"page"`
	TotalPages int            `json:"totalPages"`
}

func parseCharacters(doc *goquery.Document) []SearchResult {
	links := doc.Find("a.entry__link")
	results := make([]SearchResult, 0, links.Length())

	links.Each(func(_ int, sel *goquery.Selection) {
		idlink, found := sel.Attr("href")
		if !found {
			return
		}

		trimmed := strings.TrimRight(idlink, "/")
		segment := trimmed
		if idx := strings.LastIndexByte(trimmed, '/'); idx >= 0 {
			segment = trimmed[idx+1:]
		}
		id, err := strconv.Atoi(segment)
		if err != nil || id <= 0 {
			return
		}

		imagesrc, found := sel.Find("img").First().Attr("src")
		if !found {
			return
		}

		// Level is optional; characters without one shown are still valid results
		levelText := strings.TrimSpace(sel.Find(".entry__chara_info").First().Find("span").First().Text())
		level, _ := strconv.Atoi(levelText)

		results = append(results, SearchResult{
			ID:     id,
			Level:  level,
			Avatar: imagesrc,
			Name:   strings.TrimSpace(sel.Find("p.entry__name").First().Text()),
			World:  strings.TrimSpace(sel.Find("p.entry__world").First().Text()),
			Lang:   strings.TrimSpace(sel.Find(".entry__chara__lang").First().Text()),
		})
	})

	return results
}

// dataCenterPrefix marks Lodestone data-center filters such as "_dc_Aether" in the worldname param.
const dataCenterPrefix = "_dc_"

func upperFirst(s string) string {
	r, size := utf8.DecodeRuneInString(s)
	if r == utf8.RuneError {
		return s
	}
	return string(unicode.ToUpper(r)) + s[size:]
}

// titleCase turns "faerie" or "FAERIE" into "Faerie", as the Lodestone expects.
// Data-center filters keep their casing after the prefix: "_dc_aether" -> "_dc_Aether".
func titleCase(s string) string {
	words := strings.Fields(s)
	for i, word := range words {
		if len(word) > len(dataCenterPrefix) && strings.EqualFold(word[:len(dataCenterPrefix)], dataCenterPrefix) {
			words[i] = dataCenterPrefix + upperFirst(strings.ToLower(word[len(dataCenterPrefix):]))
			continue
		}
		words[i] = upperFirst(strings.ToLower(word))
	}
	return strings.Join(words, " ")
}

func sanitizeQuery(characterName string) string {
	cleaned := strings.ReplaceAll(characterName, `"`, " ")
	return strings.Join(strings.Fields(cleaned), " ")
}

// buildSearchParams constructs normalized Lodestone query parameters for one results page.
// Query text is lowercased so callers with different casings share cache & singleflight entries.
func buildSearchParams(lodestoneQuery string, world string, page int) url.Values {
	params := url.Values{
		"q":         {strings.ToLower(strings.TrimSpace(lodestoneQuery))},
		"worldname": {""},
		"page":      {strconv.Itoa(page)},
	}

	if world = strings.TrimSpace(world); world != "" {
		params.Set("worldname", titleCase(world))
	}

	return params
}

// matchNameBucket returns a relevance bucket (0 = exact, 1 = prefix, 2 = contains)
// and true if characterName satisfies the positional matching rules for pre-lowercased queryParts:
//   - 1-word query: word must appear anywhere in the character's first name.
//   - 2-word query: 1st word must EXACTLY match first name; 2nd word must appear in last name.
func matchNameBucket(characterName string, queryParts []string) (int, bool) {
	if len(queryParts) == 0 || len(queryParts) > 2 {
		return 0, false
	}
	nameParts := strings.Fields(strings.ToLower(characterName))
	if len(nameParts) == 0 {
		return 0, false
	}

	if len(queryParts) == 1 {
		if !strings.Contains(nameParts[0], queryParts[0]) {
			return 0, false
		}
		if nameParts[0] == queryParts[0] {
			return 0, true
		}
		if strings.HasPrefix(nameParts[0], queryParts[0]) {
			return 1, true
		}
		return 2, true
	}

	if len(nameParts) < 2 || nameParts[0] != queryParts[0] || !strings.Contains(nameParts[1], queryParts[1]) {
		return 0, false
	}
	if nameParts[1] == queryParts[1] {
		return 0, true
	}
	if strings.HasPrefix(nameParts[1], queryParts[1]) {
		return 1, true
	}
	return 2, true
}

func matchesNameQuery(characterName string, query string) bool {
	queryParts := strings.Fields(strings.ToLower(sanitizeQuery(query)))
	_, ok := matchNameBucket(characterName, queryParts)
	return ok
}

// filterAndRankResults filters by positional name rules and stably partitions into
// [exact, prefix, contains] buckets in a single O(N) pass.
func filterAndRankResults(results []SearchResult, query string) []SearchResult {
	queryParts := strings.Fields(strings.ToLower(sanitizeQuery(query)))
	if len(queryParts) == 0 || len(queryParts) > 2 {
		return []SearchResult{}
	}

	var buckets [3][]SearchResult
	total := 0
	for _, r := range results {
		if bucket, ok := matchNameBucket(r.Name, queryParts); ok {
			buckets[bucket] = append(buckets[bucket], r)
			total++
		}
	}

	ranked := make([]SearchResult, 0, total)
	for i := range buckets {
		ranked = append(ranked, buckets[i]...)
	}
	return ranked
}

// parseTotalPages reads the pager without relying on its localized wording ("Page 1 of 20",
// "Seite 1 von 20", "1 / 20"): it takes the last integer in the current-page label and the page=
// parameter of the "last page" link, whichever is larger.
func parseTotalPages(doc *goquery.Document) int {
	totalPages := 1
	if nums := integers(doc.Find(".btn__pager__current").First().Text()); len(nums) > 0 && nums[len(nums)-1] > totalPages {
		totalPages = nums[len(nums)-1]
	}
	if href, ok := doc.Find("a.btn__pager__next--all").First().Attr("href"); ok {
		if u, err := url.Parse(href); err == nil {
			if last, err := strconv.Atoi(u.Query().Get("page")); err == nil && last > totalPages {
				totalPages = last
			}
		}
	}
	if totalPages > MaxSearchPages {
		return MaxSearchPages
	}
	return totalPages
}

// SearchPage returns one Lodestone search page (up to 50 results) along with total page count.
func (api *FFXIVAPI) SearchPage(characterName string, world string, page int) (*SearchPageResult, error) {
	return api.SearchPageContext(context.Background(), characterName, world, page)
}

func cloneSearchPageResult(r *SearchPageResult) *SearchPageResult {
	if r == nil {
		return nil
	}
	cp := *r
	if r.Results != nil {
		cp.Results = make([]SearchResult, len(r.Results))
		copy(cp.Results, r.Results)
	}
	return &cp
}

func (api *FFXIVAPI) fetchSingleSearchPage(ctx context.Context, lodestoneQuery string, originalQuery string, world string, page int) (*SearchPageResult, bool, error) {
	query := buildQuery("/lodestone/character/", buildSearchParams(lodestoneQuery, world, page))
	cacheKey := query + "|" + strings.ToLower(originalQuery)
	if api.CacheTTL > 0 {
		api.ensureCaches()
		if cached, ok := api.searchCache.get(cacheKey); ok {
			return cloneSearchPageResult(cached.result), cached.hadRaw, nil
		}
	}

	entry, err := api.searchFlight.do(ctx, cacheKey, func(workCtx context.Context) (cachedSearchPage, error) {
		if api.CacheTTL > 0 {
			api.ensureCaches()
			if cached, ok := api.searchCache.get(cacheKey); ok {
				return cached, nil
			}
		}

		doc, err := api.lodestone(workCtx, query)
		if err != nil {
			return cachedSearchPage{}, fmt.Errorf("search page %d: %w", page, err)
		}

		if doc.Find("p.parts__zero").Length() > 0 {
			entry := cachedSearchPage{
				result: &SearchPageResult{
					Results:    []SearchResult{},
					Page:       page,
					TotalPages: 1,
				},
				hadRaw: false,
			}
			if api.CacheTTL > 0 {
				api.searchCache.set(cacheKey, entry, api.CacheTTL)
			}
			return entry, nil
		}

		// A real results page always has either the "no results" marker or result entries
		if doc.Find("a.entry__link").Length() == 0 {
			return cachedSearchPage{}, fmt.Errorf("search page %d: %w", page, api.parseFailure(query, "no result entries or empty-result marker"))
		}

		entry := cachedSearchPage{
			result: &SearchPageResult{
				Results:    filterAndRankResults(parseCharacters(doc), originalQuery),
				Page:       page,
				TotalPages: parseTotalPages(doc),
			},
			hadRaw: true,
		}
		if api.CacheTTL > 0 {
			api.searchCache.set(cacheKey, entry, api.CacheTTL)
		}
		return entry, nil
	})
	if err != nil {
		return nil, false, err
	}
	return cloneSearchPageResult(entry.result), entry.hadRaw, nil
}

// SearchPageContext fetches a single Lodestone search page while honoring context cancellation.
// For 2-word queries (e.g. "Shin Sakura"), it queries Lodestone with phrase quotes ("shin sakura")
// first so Lodestone returns ordered exact/phrase matches on page 1 instead of burying older
// characters behind reversed/substring noise across 10+ pages. If the quoted page 1 search finds
// no matches (e.g. an interior last-name substring like "Shin kura"), it falls back to an unquoted
// search with our positional name filter.
// Invalid names/worlds, queries with no usable words or more than two words, and pages beyond
// MaxSearchPages return ErrInvalidQuery.
func (api *FFXIVAPI) SearchPageContext(ctx context.Context, characterName string, world string, page int) (*SearchPageResult, error) {
	if page < 1 {
		page = 1
	}
	if page > MaxSearchPages {
		return nil, fmt.Errorf("%w: page %d exceeds the Lodestone maximum of %d", ErrInvalidQuery, page, MaxSearchPages)
	}

	cleanQuery := sanitizeQuery(characterName)
	if !IsValidSearchName(cleanQuery) {
		return nil, fmt.Errorf("%w: invalid character name", ErrInvalidQuery)
	}
	normalizedWorld, ok := NormalizeWorld(world)
	if !ok {
		return nil, fmt.Errorf("%w: unrecognized world", ErrInvalidQuery)
	}
	queryParts := strings.Fields(cleanQuery)

	if len(queryParts) == 2 {
		quoted := `"` + cleanQuery + `"`
		// Check page 1 first (0ms cache hit on subsequent pages) to decide quoted vs unquoted mode
		// consistently across pages without double-fetching or returning mismatched page 2 results.
		p1Res, p1HadRaw, err := api.fetchSingleSearchPage(ctx, quoted, cleanQuery, normalizedWorld, 1)
		if err != nil {
			return nil, err
		}
		quotedActive := p1HadRaw && (len(p1Res.Results) > 0 || p1Res.TotalPages > 1)
		if quotedActive {
			if page == 1 {
				return p1Res, nil
			}
			if page > p1Res.TotalPages {
				return &SearchPageResult{
					Results:    []SearchResult{},
					Page:       page,
					TotalPages: p1Res.TotalPages,
				}, nil
			}
			res, _, err := api.fetchSingleSearchPage(ctx, quoted, cleanQuery, normalizedWorld, page)
			if err != nil {
				return nil, err
			}
			return res, nil
		}
	}

	res, _, err := api.fetchSingleSearchPage(ctx, cleanQuery, cleanQuery, normalizedWorld, page)
	if err != nil {
		return nil, err
	}
	return res, nil
}
