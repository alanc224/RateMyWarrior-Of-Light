import type { PlayerInfo } from '../types/player';

// A character as the detail and rating pages use it, whatever shape it arrived in
export interface CharacterSummary {
  id: string;
  name: string;
  server: string;
  portrait: string;
}

interface RawCharacter {
  id?: string | number;
  _id?: string;
  character_id?: string;
  name?: string;
  characterName?: string;
  character_name?: string;
  server?: string;
  serverName?: string;
  world?: string;
  portrait?: string;
}

// Accepts search results, database records or router state and returns one consistent shape
export function normalizeCharacter(raw: unknown, fallbackId?: string): CharacterSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as RawCharacter;

  const id = String(c.id ?? c._id ?? c.character_id ?? fallbackId ?? '');
  const name = c.name || c.characterName || c.character_name || '';
  if (!id || !name) return null;

  return {
    id,
    name,
    server: c.server || c.serverName || c.world || 'Unknown Server',
    portrait: c.portrait || '',
  };
}

// Sorts players from highest rating to lowest (unrated treated as 0, tie-breaking by review count).
// Relies on ES2019+ stable sort to preserve scraper relevance ordering for equal ratings.
export function sortPlayersByRating(players: PlayerInfo[]): PlayerInfo[] {
  return [...players].sort((a, b) => {
    const ratingDiff = (b.rating || 0) - (a.rating || 0);
    if (ratingDiff !== 0) return ratingDiff;
    return (b.reviewCount || 0) - (a.reviewCount || 0);
  });
}
