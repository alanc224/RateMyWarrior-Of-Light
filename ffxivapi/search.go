package ffxivapi

import (
	"context"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/PuerkitoBio/goquery"
)

// Lodestone returns at most 20 search pages (50 results each). Because SearchPageContext
// fetches only a single requested page per call, both world and worldless searches can
// safely navigate up to Lodestone's 20-page ceiling without multi-page fan-out.
const (
	MaxSearchPagesWithWorld    = 20
	MaxSearchPagesWithoutWorld = 20
)

type SearchResult struct {
	ID     int
	Level  int
	Avatar string
	Lang   string
	Name   string
	World  string
}

type SearchPageResult struct {
	Results    []SearchResult `json:"results"`
	Page       int            `json:"page"`
	TotalPages int            `json:"totalPages"`
}

func MaxSearchPages(world string) int {
	if strings.TrimSpace(world) != "" {
		return MaxSearchPagesWithWorld
	}
	return MaxSearchPagesWithoutWorld
}

func parseCharacters(doc *goquery.Document) []SearchResult {
	results := []SearchResult{}

	doc.Find("a.entry__link").Each(func(i int, sel *goquery.Selection) {
		result := SearchResult{}
		idlink, found := sel.Attr("href")
		if !found {
			return
		}

		parts := strings.Split(strings.Trim(idlink, "/"), "/")
		if len(parts) == 0 {
			return
		}

		id, err := strconv.Atoi(parts[len(parts)-1])
		if err != nil {
			return
		}
		result.ID = id

		image := sel.Find("img").First()
		imagesrc, found := image.Attr("src")
		if !found {
			return
		}

		result.Avatar = imagesrc
		result.Name = strings.TrimSpace(sel.Find("p.entry__name").First().Text())
		result.World = strings.TrimSpace(sel.Find("p.entry__world").First().Text())
		result.Lang = strings.TrimSpace(sel.Find(".entry__chara__lang").First().Text())

		// Level is optional; characters without one shown are still valid results
		levelText := strings.TrimSpace(sel.Find(".entry__chara_info").First().Find("span").First().Text())
		result.Level, _ = strconv.Atoi(levelText)

		results = append(results, result)
	})

	return results
}

// titleCase turns "faerie" or "FAERIE" into "Faerie", as the Lodestone expects
func titleCase(s string) string {
	words := strings.Fields(strings.ToLower(s))
	for i, word := range words {
		runes := []rune(word)
		runes[0] = unicode.ToUpper(runes[0])
		words[i] = string(runes)
	}
	return strings.Join(words, " ")
}

func sanitizeQuery(characterName string) string {
	cleaned := strings.ReplaceAll(characterName, `"`, " ")
	return strings.Join(strings.Fields(cleaned), " ")
}

// buildSearchParams constructs the Lodestone query parameters for one results page
func buildSearchParams(lodestoneQuery string, world string, page int) map[string]string {
	params := map[string]string{
		"q":         strings.TrimSpace(lodestoneQuery),
		"worldname": "",
		"page":      strconv.Itoa(page),
	}

	if world = strings.TrimSpace(world); world != "" {
		params["worldname"] = titleCase(world)
	}

	return params
}

// matchesNameQuery enforces positional matching against FFXIV's "<First> <Last>" character names:
//   - For a 1-word query: the word must appear anywhere (case-insensitively) in the character's first name.
//   - For a 2-word query: the 1st word must be an EXACT (case-insensitive) match for the character's first name,
//     and the 2nd word must appear anywhere (case-insensitively) in the character's last name.
func matchesNameQuery(characterName string, query string) bool {
	queryParts := strings.Fields(strings.ToLower(sanitizeQuery(query)))
	if len(queryParts) == 0 || len(queryParts) > 2 {
		return false
	}

	nameParts := strings.Fields(strings.ToLower(characterName))
	if len(nameParts) == 0 {
		return false
	}

	if len(queryParts) == 1 {
		return strings.Contains(nameParts[0], queryParts[0])
	}

	if len(nameParts) < 2 {
		return false
	}
	return nameParts[0] == queryParts[0] && strings.Contains(nameParts[1], queryParts[1])
}

// matchRank orders exact matches before prefix matches before interior/suffix substring matches.
func matchRank(characterName string, queryParts []string) int {
	nameParts := strings.Fields(strings.ToLower(characterName))
	if len(nameParts) == 0 || len(queryParts) == 0 {
		return 3
	}
	firstExact := nameParts[0] == queryParts[0]
	firstPrefix := strings.HasPrefix(nameParts[0], queryParts[0])

	if len(queryParts) == 1 {
		if firstExact {
			return 0
		}
		if firstPrefix {
			return 1
		}
		return 2
	}

	if len(nameParts) < 2 {
		return 3
	}
	lastExact := nameParts[1] == queryParts[1]
	lastPrefix := strings.HasPrefix(nameParts[1], queryParts[1])

	if firstExact && lastExact {
		return 0
	}
	if firstExact && lastPrefix {
		return 1
	}
	if firstPrefix && lastPrefix {
		return 2
	}
	return 3
}

func filterAndRankResults(results []SearchResult, query string) []SearchResult {
	queryParts := strings.Fields(strings.ToLower(sanitizeQuery(query)))
	filtered := make([]SearchResult, 0, len(results))
	for _, r := range results {
		if matchesNameQuery(r.Name, query) {
			filtered = append(filtered, r)
		}
	}
	sort.SliceStable(filtered, func(i, j int) bool {
		return matchRank(filtered[i].Name, queryParts) < matchRank(filtered[j].Name, queryParts)
	})
	return filtered
}

func parseTotalPages(doc *goquery.Document, maxPages int) int {
	totalPages := 1
	pagesText := doc.Find(".btn__pager__current").First().Text()
	if fields := strings.Fields(pagesText); len(fields) > 0 {
		if parsed, err := strconv.Atoi(fields[len(fields)-1]); err == nil && parsed > 0 {
			totalPages = parsed
		}
	}
	if totalPages > maxPages {
		return maxPages
	}
	return totalPages
}

// SearchPage returns one Lodestone search page (up to 50 results) along with total page count.
func (api *FFXIVAPI) SearchPage(characterName string, world string, page int) (*SearchPageResult, error) {
	return api.SearchPageContext(context.Background(), characterName, world, page)
}

func (api *FFXIVAPI) fetchSingleSearchPage(ctx context.Context, lodestoneQuery string, originalQuery string, world string, page int, maxPages int) (*SearchPageResult, bool, error) {
	doc, err := api.lodestone(ctx, "/lodestone/character/", buildSearchParams(lodestoneQuery, world, page))
	if err != nil {
		return nil, false, err
	}

	if doc.Find("p.parts__zero").Length() > 0 {
		return &SearchPageResult{
			Results:    []SearchResult{},
			Page:       page,
			TotalPages: 1,
		}, false, nil
	}

	return &SearchPageResult{
		Results:    filterAndRankResults(parseCharacters(doc), originalQuery),
		Page:       page,
		TotalPages: parseTotalPages(doc, maxPages),
	}, true, nil
}

// SearchPageContext fetches a single Lodestone search page while honoring context cancellation.
// For 2-word queries (e.g. "Shin Sakura"), it queries Lodestone with phrase quotes ("Shin Sakura")
// first so Lodestone returns ordered exact/phrase matches on page 1 instead of burying older
// characters behind reversed/substring noise across 10+ pages; if the quoted search finds no
// matches (e.g. partial first name like "Shi Sak"), it falls back to an unquoted search.
func (api *FFXIVAPI) SearchPageContext(ctx context.Context, characterName string, world string, page int) (*SearchPageResult, error) {
	if page < 1 {
		page = 1
	}
	maxPages := MaxSearchPages(world)
	if page > maxPages {
		return &SearchPageResult{
			Results:    []SearchResult{},
			Page:       page,
			TotalPages: maxPages,
		}, nil
	}

	cleanQuery := sanitizeQuery(characterName)
	queryParts := strings.Fields(cleanQuery)
	if len(queryParts) == 0 || len(queryParts) > 2 {
		return &SearchPageResult{
			Results:    []SearchResult{},
			Page:       page,
			TotalPages: 1,
		}, nil
	}

	if len(queryParts) == 2 {
		quoted := `"` + cleanQuery + `"`
		res, hadRawResults, err := api.fetchSingleSearchPage(ctx, quoted, cleanQuery, world, page, maxPages)
		if err != nil {
			return nil, err
		}
		if hadRawResults && (len(res.Results) > 0 || res.TotalPages > 1) {
			return res, nil
		}
		// Quoted phrase returned no matches (e.g. interior last-name substring like "Shin kura");
		// fall back to unquoted Lodestone query with our positional name filter.
	}

	res, _, err := api.fetchSingleSearchPage(ctx, cleanQuery, cleanQuery, world, page, maxPages)
	if err != nil {
		return nil, err
	}
	return res, nil
}
