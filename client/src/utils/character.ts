import type { PlayerInfo } from '../types/player';

// A character as the detail and rating pages use it, whatever shape it arrived in
export interface CharacterSummary {
  id: string;
  name: string;
  server: string;
  portrait: string;
  updatedAt?: string;
}

// Shapes in use today:
// - stored characters from the server: { _id, name, server, portrait, updatedAt? }
// - search suggestions / router state: { id, name, server, portrait? }
// - search results (PlayerInfo): { id, characterName, serverName, portrait? }
interface RawCharacter {
  id?: string | number;
  _id?: string | number;
  name?: string;
  characterName?: string;
  server?: string;
  serverName?: string;
  portrait?: string;
  updatedAt?: string;
}

// Lodestone character IDs: positive integers up to 12 digits (matches server validation)
const CHARACTER_ID_RE = /^[1-9]\d{0,11}$/;
const LODESTONE_URL_ID_RE = /\/lodestone\/character\/([1-9]\d{0,11})(?:\/|\?|#|$)/i;

export function isValidCharacterId(id: unknown): id is string {
  return typeof id === 'string' && CHARACTER_ID_RE.test(id);
}

/**
 * Accepts either a plain numeric Lodestone character ID ("8165427") or a pasted Lodestone
 * character URL ("https://na.finalfantasyxiv.com/lodestone/character/8165427/") and returns
 * the clean numeric ID, or null if invalid.
 */
export function parseCharacterIdInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (CHARACTER_ID_RE.test(trimmed)) return trimmed;
  const match = trimmed.match(LODESTONE_URL_ID_RE);
  return match && CHARACTER_ID_RE.test(match[1]) ? match[1] : null;
}

// Accepts search results, database records or router state and returns one consistent shape
export function normalizeCharacter(raw: unknown, fallbackId?: string): CharacterSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as RawCharacter;

  const id = String(c.id ?? c._id ?? fallbackId ?? '');
  const name =
    (typeof c.name === 'string' && c.name) ||
    (typeof c.characterName === 'string' && c.characterName) ||
    '';
  if (!id || !name) return null;

  return {
    id,
    name,
    server:
      (typeof c.server === 'string' && c.server) ||
      (typeof c.serverName === 'string' && c.serverName) ||
      'Unknown Server',
    portrait: typeof c.portrait === 'string' ? c.portrait : '',
    ...(typeof c.updatedAt === 'string' && c.updatedAt ? { updatedAt: c.updatedAt } : {}),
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
