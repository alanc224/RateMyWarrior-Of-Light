package ffxivapi

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/PuerkitoBio/goquery"
)

// Character models FFXIV character data
type Character struct {
	ParsedAt time.Time

	ID    int
	World string

	Avatar   string
	Portrait string

	Name    string
	Nameday string
	City    string

	GC struct {
		Name string
		Rank string
	}

	FC struct {
		ID   string
		Name string
	}

	ClassJobs []ClassJob
}

// ClassJob stores the active class/job name and level for a character
type ClassJob struct {
	Name  string
	Level int
}

// urlIdRegex extracts numeric IDs from lodestone URLs such as /lodestone/freecompany/9237023573225362244/
var urlIdRegex = regexp.MustCompile(`/(\d+)/?$`)

// parseJobIconMap builds a src->jobName map dynamically from the page's own class/job list,
// avoiding hardcoded Lodestone CDN hashes that break across expansions or CDN moves.
func parseJobIconMap(doc *goquery.Document) map[string]string {
	iconMap := make(map[string]string)
	doc.Find(".character__level__list img[data-tooltip]").Each(func(_ int, sel *goquery.Selection) {
		src, ok := sel.Attr("src")
		if !ok || src == "" {
			return
		}
		tooltip, ok := sel.Attr("data-tooltip")
		if !ok || tooltip == "" {
			return
		}
		// Normalize tooltips like "Ninja / Rogue" or "Blue Mage (Limited Job)"
		name := strings.TrimSpace(strings.Split(tooltip, " / ")[0])
		name = strings.TrimSpace(strings.TrimSuffix(name, "(Limited Job)"))
		if name != "" {
			iconMap[src] = name
		}
	})
	return iconMap
}

// Character returns character data given its ID
func (api *FFXIVAPI) Character(id int) (*Character, error) {
	return api.CharacterContext(context.Background(), id)
}

// CharacterContext returns character data given its ID while honoring context cancellation.
func (api *FFXIVAPI) CharacterContext(ctx context.Context, id int) (*Character, error) {
	doc, err := api.lodestone(ctx, fmt.Sprintf("/lodestone/character/%d/", id), nil)
	if err != nil {
		return nil, err
	}

	character := &Character{ID: id, ParsedAt: time.Now()}

	character.Name = strings.TrimSpace(doc.Find(".frame__chara__name").First().Text())
	character.World = strings.TrimSpace(doc.Find(".frame__chara__world").First().Text())

	jobIconMap := parseJobIconMap(doc)
	activeIcon := doc.Find(".character__class_icon > img").First().AttrOr("src", "")
	character.ClassJobs = append(character.ClassJobs, ClassJob{
		Name:  jobIconMap[activeIcon],
		Level: silentAtoi(strings.ReplaceAll(strings.TrimSpace(doc.Find(".character__class__data > p").Text()), "LEVEL ", "")),
	})

	character.Avatar = doc.Find(".frame__chara__face > img").First().AttrOr("src", "")
	character.Portrait = doc.Find(".character__detail__image > a > img").First().AttrOr("src", "")

	character.Nameday = strings.TrimSpace(doc.Find(".character-block__birth").First().Text())

	details := doc.Find(".character__profile__data__detail").Children()
	character.City = strings.TrimSpace(details.Eq(2).Find(".character-block__name").Text())

	gc := strings.Split(strings.TrimSpace(details.Eq(3).Find(".character-block__name").Text()), " / ")
	if len(gc) >= 2 {
		character.GC.Name = strings.TrimSpace(gc[0])
		character.GC.Rank = strings.TrimSpace(gc[1])
	}

	fc := doc.Find(".character__freecompany__name").Find("a").First()
	matches := urlIdRegex.FindStringSubmatch(fc.AttrOr("href", ""))
	if len(matches) >= 2 {
		character.FC.Name = strings.TrimSpace(fc.Text())
		character.FC.ID = matches[1]
	}

	return character, nil
}
