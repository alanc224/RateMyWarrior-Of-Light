import { findWorldByName } from '../data/worlds';

const STORAGE_KEY = 'rmwol:selectedWorld';
const CHANGE_EVENT = 'rmwol:world-change';

/**
 * Reads the user's last selected world from localStorage, returning '' if unset, invalid,
 * or unavailable (e.g. private browsing restrictions).
 */
export function getSavedWorld(): string {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return '';
    return findWorldByName(raw)?.name ?? '';
  } catch {
    return '';
  }
}

/**
 * Persists a validated FFXIV world to localStorage and notifies other mounted search bars
 * (Home / Header) in the same tab.
 */
export function saveSelectedWorld(world: string): void {
  const canonical = world ? (findWorldByName(world)?.name ?? '') : '';
  try {
    if (canonical) {
      window.localStorage.setItem(STORAGE_KEY, canonical);
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
  window.dispatchEvent(new CustomEvent<string>(CHANGE_EVENT, { detail: canonical }));
}

export function subscribeSelectedWorld(onChange: (world: string) => void): () => void {
  const handler = (event: Event) => {
    const custom = event as CustomEvent<string>;
    if (typeof custom.detail === 'string') {
      onChange(custom.detail);
    }
  };
  window.addEventListener(CHANGE_EVENT, handler);
  return () => window.removeEventListener(CHANGE_EVENT, handler);
}
