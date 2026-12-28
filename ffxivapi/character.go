package ffxivapi

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/PuerkitoBio/goquery"
)

// Character models FFXIV character data
type Character struct {
	ParsedAt time.Time `json:"ParsedAt"`

	ID    int    `json:"ID"`
	World string `json:"World"`

	Avatar   string `json:"Avatar"`
	Portrait string `json:"Portrait"`

	Name    string `json:"Name"`
	Nameday string `json:"Nameday"`
	City    string `json:"City"`

	GC struct {
		Name string `json:"Name"`
		Rank string `json:"Rank"`
	} `json:"GC"`

	FC struct {
		ID   string `json:"ID"`
		Name string `json:"Name"`
	} `json:"FC"`

	ClassJobs []ClassJob `json:"ClassJobs"`
}

// ClassJob stores the active class/job name and level for a character
type ClassJob struct {
	Name  string `json:"Name"`
	Level int    `json:"Level"`
}

// parseTrailingNumericID extracts the final numeric path segment from Lodestone URLs
// such as /lodestone/freecompany/9237023573225362244/ without regexp overhead.
func parseTrailingNumericID(href string) string {
	trimmed := strings.TrimRight(href, "/")
	idx := strings.LastIndexByte(trimmed, '/')
	if idx < 0 || idx == len(trimmed)-1 {
		return ""
	}
	segment := trimmed[idx+1:]
	for i := 0; i < len(segment); i++ {
		if segment[i] < '0' || segment[i] > '9' {
			return ""
		}
	}
	return segment
}

// integers returns every run of ASCII digits in s as an int, in order (locale-independent).
func integers(s string) []int {
	var out []int
	for i := 0; i < len(s); {
		if s[i] < '0' || s[i] > '9' {
			i++
			continue
		}
		j := i
		for j < len(s) && s[j] >= '0' && s[j] <= '9' {
			j++
		}
		if n, err := strconv.Atoi(s[i:j]); err == nil {
			out = append(out, n)
		}
		i = j
	}
	return out
}

// firstInt returns the first integer in s, or 0 if there is none (e.g. "LEVEL 100", "Niveau 100", "レベル 100").
func firstInt(s string) int {
	if nums := integers(s); len(nums) > 0 {
		return nums[0]
	}
	return 0
}

// stripTrailingParenthetical removes a trailing "(...)" or full-width "（...）" annotation such as
// "(Limited Job)" without depending on its localized wording.
func stripTrailingParenthetical(s string) string {
	s = strings.TrimSpace(s)
	for _, pair := range [][2]string{{"(", ")"}, {"（", "）"}} {
		if strings.HasSuffix(s, pair[1]) {
			if idx := strings.LastIndex(s, pair[0]); idx > 0 {
				return strings.TrimSpace(s[:idx])
			}
		}
	}
	return s
}

// normalizeJobTooltip turns tooltips like "Ninja / Rogue" or "Blue Mage (Limited Job)" into the job name.
// TODO: limited jobs are detected by their trailing parenthetical annotation; verify against non-English
// Lodestone markup whether a structural marker (class/attribute) exists that would be more robust.
func normalizeJobTooltip(tooltip string) string {
	name, _, _ := strings.Cut(tooltip, "/")
	return stripTrailingParenthetical(name)
}

func findActiveJobName(doc *goquery.Document, activeIcon string) string {
	if activeIcon == "" {
		return ""
	}
	var activeJob string
	doc.Find(".character__level__list img[data-tooltip]").EachWithBreak(func(_ int, sel *goquery.Selection) bool {
		if sel.AttrOr("src", "") == activeIcon {
			activeJob = normalizeJobTooltip(sel.AttrOr("data-tooltip", ""))
			return false
		}
		return true
	})
	return activeJob
}

// Character returns character data given its ID
func (api *FFXIVAPI) Character(id int) (*Character, error) {
	return api.CharacterContext(context.Background(), id)
}

// CharacterContext returns full character data given its ID while honoring context cancellation.
func (api *FFXIVAPI) CharacterContext(ctx context.Context, id int) (*Character, error) {
	return api.fetchCharacter(ctx, id, false, false)
}

// CharacterFreshContext fetches full character data directly from the Lodestone, bypassing the
// in-memory parsed cache while still coalescing concurrent requests and honoring throttling.
func (api *FFXIVAPI) CharacterFreshContext(ctx context.Context, id int) (*Character, error) {
	return api.fetchCharacter(ctx, id, false, true)
}

func cloneCharacter(c *Character) *Character {
	if c == nil {
		return nil
	}
	cp := *c
	if c.ClassJobs != nil {
		cp.ClassJobs = make([]ClassJob, len(c.ClassJobs))
		copy(cp.ClassJobs, c.ClassJobs)
	}
	return &cp
}

func summarizeCharacter(c *Character) *Character {
	if c == nil {
		return nil
	}
	return &Character{
		ParsedAt: c.ParsedAt,
		ID:       c.ID,
		World:    c.World,
		Avatar:   c.Avatar,
		Name:     c.Name,
	}
}

// CharacterSummaryContext returns a lightweight summary copy containing only identity fields
// (ID, Name, World, Avatar, ParsedAt), while sharing the unified parsed character cache entry.
func (api *FFXIVAPI) CharacterSummaryContext(ctx context.Context, id int) (*Character, error) {
	return api.fetchCharacter(ctx, id, true, false)
}

// CharacterSummaryFreshContext fetches a fresh character summary directly from the Lodestone,
// bypassing the in-memory parsed cache while updating it with the new result.
func (api *FFXIVAPI) CharacterSummaryFreshContext(ctx context.Context, id int) (*Character, error) {
	return api.fetchCharacter(ctx, id, true, true)
}

func (api *FFXIVAPI) fetchCharacter(ctx context.Context, id int, summaryOnly bool, bypassCache bool) (*Character, error) {
	full, err := api.fetchFullCharacter(ctx, id, bypassCache)
	if err != nil {
		return nil, err
	}
	if summaryOnly {
		return summarizeCharacter(full), nil
	}
	return cloneCharacter(full), nil
}

func (api *FFXIVAPI) fetchFullCharacter(ctx context.Context, id int, bypassCache bool) (*Character, error) {
	cacheKey := strconv.Itoa(id)
	if !bypassCache && api.CacheTTL > 0 {
		api.ensureCaches()
		if cached, ok := api.charCache.get(cacheKey); ok {
			return cached, nil
		}
	}

	return api.charFlight.do(ctx, cacheKey, func(workCtx context.Context) (*Character, error) {
		if !bypassCache && api.CacheTTL > 0 {
			api.ensureCaches()
			if cached, ok := api.charCache.get(cacheKey); ok {
				return cached, nil
			}
		}

		query := fmt.Sprintf("/lodestone/character/%d/", id)
		doc, err := api.lodestone(workCtx, query)
		if err != nil {
			return nil, fmt.Errorf("character %d: %w", id, err)
		}

		name := strings.TrimSpace(doc.Find(".frame__chara__name").First().Text())
		if name == "" {
			return nil, fmt.Errorf("character %d: %w", id, api.parseFailure(query, "missing character profile"))
		}

		character := &Character{
			ID:       id,
			ParsedAt: time.Now().UTC(),
			Name:     name,
			World:    strings.TrimSpace(doc.Find(".frame__chara__world").First().Text()),
			Avatar:   doc.Find(".frame__chara__face > img").First().AttrOr("src", ""),
		}

		activeIcon := doc.Find(".character__class_icon > img").First().AttrOr("src", "")
		level := firstInt(doc.Find(".character__class__data > p").First().Text())
		character.ClassJobs = append(character.ClassJobs, ClassJob{
			Name:  findActiveJobName(doc, activeIcon),
			Level: level,
		})

		character.Portrait = doc.Find(".character__detail__image > a > img").First().AttrOr("src", "")
		character.Nameday = strings.TrimSpace(doc.Find(".character-block__birth").First().Text())

		details := doc.Find(".character__profile__data__detail").Children()
		character.City = strings.TrimSpace(details.Eq(2).Find(".character-block__name").First().Text())

		gcText := strings.TrimSpace(details.Eq(3).Find(".character-block__name").First().Text())
		if gcName, gcRank, ok := strings.Cut(gcText, "/"); ok {
			character.GC.Name = strings.TrimSpace(gcName)
			character.GC.Rank = strings.TrimSpace(gcRank)
		}

		fc := doc.Find(".character__freecompany__name").Find("a").First()
		if fcID := parseTrailingNumericID(fc.AttrOr("href", "")); fcID != "" {
			character.FC.Name = strings.TrimSpace(fc.Text())
			character.FC.ID = fcID
		}

		if api.CacheTTL > 0 {
			api.ensureCaches()
			api.charCache.set(cacheKey, character, api.CacheTTL)
		}
		return character, nil
	})
}
