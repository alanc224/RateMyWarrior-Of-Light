package ffxivapi

import "strings"

const (
	minSearchWordLength = 2
	maxSearchWordLength = 15
)

// Official FFXIV worlds across North America, Europe, Japan, and Oceania.
var validWorlds = func() map[string]string {
	list := []string{
		// North America — Aether, Primal, Crystal, Dynamis
		"Adamantoise", "Cactuar", "Faerie", "Gilgamesh", "Jenova", "Midgardsormr", "Sargatanas", "Siren",
		"Behemoth", "Excalibur", "Exodus", "Famfrit", "Hyperion", "Lamia", "Leviathan", "Ultros",
		"Balmung", "Brynhildr", "Coeurl", "Diabolos", "Goblin", "Malboro", "Mateus", "Zalera",
		"Cuchulainn", "Golem", "Halicarnassus", "Kraken", "Maduin", "Marilith", "Rafflesia", "Seraph",
		// Europe — Chaos, Light
		"Cerberus", "Louisoix", "Moogle", "Omega", "Phantom", "Ragnarok", "Sagittarius", "Spriggan",
		"Alpha", "Lich", "Odin", "Phoenix", "Raiden", "Shiva", "Twintania", "Zodiark",
		// Japan — Elemental, Gaia, Mana, Meteor
		"Aegis", "Atomos", "Carbuncle", "Garuda", "Gungnir", "Kujata", "Tonberry", "Typhon",
		"Alexander", "Bahamut", "Durandal", "Fenrir", "Ifrit", "Ridill", "Tiamat", "Ultima",
		"Anima", "Asura", "Chocobo", "Hades", "Ixion", "Masamune", "Pandaemonium", "Titan",
		"Belias", "Mandragora", "Ramuh", "Shinryu", "Unicorn", "Valefor", "Yojimbo", "Zeromus",
		// Oceania — Materia
		"Bismarck", "Ravana", "Sephirot", "Sophia", "Zurvan",
	}
	m := make(map[string]string, len(list))
	for _, w := range list {
		m[strings.ToLower(w)] = w
	}
	return m
}()

var validDataCenters = func() map[string]string {
	list := []string{
		"Aether", "Primal", "Crystal", "Dynamis",
		"Chaos", "Light",
		"Elemental", "Gaia", "Mana", "Meteor",
		"Materia",
	}
	m := make(map[string]string, len(list))
	for _, dc := range list {
		m[strings.ToLower(dc)] = dc
	}
	return m
}()

// NormalizeWorld validates a world or Lodestone data-center filter (`_dc_<Name>`) against the
// official allowlist (NA, EU, JP, Oceania). An empty string is valid and means "all worlds".
func NormalizeWorld(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", true
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, dataCenterPrefix) {
		if dc, ok := validDataCenters[lower[len(dataCenterPrefix):]]; ok {
			return dataCenterPrefix + dc, true
		}
		return "", false
	}
	if w, ok := validWorlds[lower]; ok {
		return w, true
	}
	return "", false
}

// IsValidSearchName validates an FFXIV character search query (1 or 2 words of ASCII letters,
// apostrophes, or hyphens, up to 15 characters each, with at least one ASCII letter per word —
// matching FFXIV's global character naming rules across NA, EU, JP, and Oceania).
func IsValidSearchName(raw string) bool {
	cleaned := sanitizeQuery(raw)
	if cleaned == "" {
		return false
	}
	parts := strings.Fields(cleaned)
	if len(parts) == 0 || len(parts) > 2 {
		return false
	}
	for _, word := range parts {
		if len(word) < minSearchWordLength || len(word) > maxSearchWordLength {
			return false
		}
		hasLetter := false
		for i := 0; i < len(word); i++ {
			b := word[i]
			if (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') {
				hasLetter = true
				continue
			}
			if b != '\'' && b != '-' {
				return false
			}
		}
		if !hasLetter {
			return false
		}
	}
	return true
}
