import { describe, it, expect, vi } from 'vitest';
import { delay } from './delay';
import {
  isValidCharacterId,
  parseCharacterIdInput,
  normalizeCharacter,
  sortPlayersByRating,
} from './character';
import { getSavedWorld, saveSelectedWorld, subscribeSelectedWorld } from './worldStorage';
import { buildSearchPath } from './searchPath';
import { clampPage, parsePageParam, MAX_SEARCH_PAGE } from './pagination';
import { isSafeRedirectPath, readHomeState } from '../types/navigation';
import {
  decodeClerkFrontendApiOrigin,
  extractApiOrigin,
  buildCspPolicy,
  buildStaticHeadersFile,
  validateProductionEnv,
} from './csp';
import { allWorlds } from '../data/worlds';

describe('normalizeCharacter', () => {
  it('normalizes search results, DB records, and review objects into one shape', () => {
    expect(
      normalizeCharacter({
        id: '31688528',
        characterName: 'Cloud Strife',
        serverName: 'Faerie',
        portrait: 'https://img.test/a.jpg',
      })
    ).toEqual({
      id: '31688528',
      name: 'Cloud Strife',
      server: 'Faerie',
      portrait: 'https://img.test/a.jpg',
    });

    expect(
      normalizeCharacter({
        _id: '12345',
        name: 'Tifa Lockhart',
        server: 'Cactuar',
        updatedAt: '2026-12-27T12:00:00.000Z',
      })
    ).toEqual({
      id: '12345',
      name: 'Tifa Lockhart',
      server: 'Cactuar',
      portrait: '',
      updatedAt: '2026-12-27T12:00:00.000Z',
    });

    expect(normalizeCharacter(null)).toBeNull();
    expect(normalizeCharacter({ id: '1' })).toBeNull();
  });
});

describe('isValidCharacterId', () => {
  it('accepts 1-12 digit positive IDs without leading zeroes', () => {
    expect(isValidCharacterId('31688528')).toBe(true);
    expect(isValidCharacterId('1')).toBe(true);
    expect(isValidCharacterId('0')).toBe(false);
    expect(isValidCharacterId('0123')).toBe(false);
    expect(isValidCharacterId('abc')).toBe(false);
    expect(isValidCharacterId('1234567890123')).toBe(false);
  });
});

describe('pagination helpers', () => {
  it('clamps page params to [1, maxPage]', () => {
    expect(parsePageParam(null)).toBe(1);
    expect(parsePageParam('abc')).toBe(1);
    expect(parsePageParam('-5')).toBe(1);
    expect(parsePageParam('0')).toBe(1);
    expect(parsePageParam('7')).toBe(7);
    expect(parsePageParam('25')).toBe(MAX_SEARCH_PAGE);
    expect(clampPage(10, 4)).toBe(4);
    expect(clampPage(Number.NaN, 5)).toBe(1);
  });
});

describe('navigation state helpers', () => {
  it('only accepts safe same-origin redirect paths', () => {
    expect(isSafeRedirectPath('/profile')).toBe(true);
    expect(isSafeRedirectPath('/mod-panel?tab=users')).toBe(true);
    expect(isSafeRedirectPath('//evil.example')).toBe(false);
    expect(isSafeRedirectPath('https://evil.example')).toBe(false);
    expect(readHomeState({ showLogin: true, from: '/profile', accessDenied: 'No' })).toEqual({
      showLogin: true,
      from: '/profile',
      accessDenied: 'No',
    });
    expect(readHomeState({ showLogin: true, from: '//evil.example' })).toEqual({
      showLogin: true,
      from: undefined,
      accessDenied: undefined,
    });
  });
});

describe('sortPlayersByRating', () => {
  it('sorts rated players highest to lowest and places unrated players last', () => {
    const sorted = sortPlayersByRating([
      { id: '1', characterName: 'Unrated A', serverName: 'Faerie', rating: 0, reviewCount: 0 },
      { id: '2', characterName: 'Mid', serverName: 'Faerie', rating: 3.5, reviewCount: 4 },
      { id: '3', characterName: 'Unrated B', serverName: 'Cactuar' },
      { id: '4', characterName: 'Top Few', serverName: 'Odin', rating: 5.0, reviewCount: 1 },
      { id: '5', characterName: 'Top Many', serverName: 'Gilgamesh', rating: 5.0, reviewCount: 6 },
    ]);

    expect(sorted.map((p) => p.id)).toEqual(['5', '4', '2', '1', '3']);
  });
});

describe('buildSearchPath', () => {
  it('encodes character names and optional world segments', () => {
    expect(buildSearchPath(' Cloud Strife ', '')).toBe('/results/player/Cloud%20Strife');
    expect(buildSearchPath('Cloud Strife', 'Faerie')).toBe('/results/player/Faerie/Cloud%20Strife');
  });
});

describe('worlds data', () => {
  it('includes all Dynamis worlds including Dawntrail additions', () => {
    const names = new Set(allWorlds.map((w) => w.name));
    for (const world of ['Cuchulainn', 'Golem', 'Kraken', 'Rafflesia', 'Seraph']) {
      expect(names.has(world)).toBe(true);
    }
  });
});

describe('CSP and production env helpers', () => {
  const sampleClerkKey = `pk_live_${btoa('clerk.example.com$')}`;

  it('decodes Clerk publishable keys and extracts API origins', () => {
    expect(decodeClerkFrontendApiOrigin(sampleClerkKey)).toBe('https://clerk.example.com');
    expect(decodeClerkFrontendApiOrigin('not-a-key')).toBeNull();
    expect(extractApiOrigin('https://api.example.com/v1')).toBe('https://api.example.com');
    expect(extractApiOrigin('javascript:alert(1)')).toBeNull();
  });

  it('builds CSP policies with optional frame-ancestors and static headers file', () => {
    const metaCsp = buildCspPolicy({
      publishableKey: sampleClerkKey,
      apiBaseUrl: 'https://api.example.com',
      includeFrameAncestors: false,
    });
    expect(metaCsp).toContain('https://clerk.example.com');
    expect(metaCsp).toContain('https://api.example.com');
    expect(metaCsp).toContain('https://*.finalfantasyxiv.com');
    expect(metaCsp).toContain('https://*.protect.clerk.com:*');
    expect(metaCsp).not.toContain('frame-ancestors');

    const headerCsp = buildCspPolicy({
      publishableKey: sampleClerkKey,
      apiBaseUrl: 'https://api.example.com',
      includeFrameAncestors: true,
    });
    expect(headerCsp).toContain("frame-ancestors 'none'");
    expect(buildStaticHeadersFile(headerCsp)).toContain(`Content-Security-Policy: ${headerCsp}`);
  });

  it('flags test keys and non-HTTPS API URLs in production env validation', () => {
    const testKey = `pk_test_${btoa('demo.clerk.accounts.dev$')}`;
    expect(
      validateProductionEnv({ publishableKey: testKey, apiBaseUrl: 'http://localhost:5001' })
    ).toHaveLength(2);
    expect(
      validateProductionEnv({
        publishableKey: sampleClerkKey,
        apiBaseUrl: 'https://api.example.com',
      })
    ).toEqual([]);
  });
});

describe('delay', () => {
  it('resolves after the given time', async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    const pending = delay(1500).then(done);
    await vi.advanceTimersByTimeAsync(1499);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(done).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('rejects with an AbortError when aborted during the wait', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = delay(1500, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    vi.useRealTimers();
  });
});

describe('parseCharacterIdInput', () => {
  it('accepts only plain numeric Lodestone character IDs', () => {
    expect(parseCharacterIdInput('8165427')).toBe('8165427');
    expect(parseCharacterIdInput('  8165427  ')).toBe('8165427');
    expect(
      parseCharacterIdInput('https://na.finalfantasyxiv.com/lodestone/character/8165427/')
    ).toBeNull();
    expect(parseCharacterIdInput('01234')).toBeNull();
    expect(parseCharacterIdInput('Shin Sakura')).toBeNull();
    expect(parseCharacterIdInput('')).toBeNull();
  });
});

describe('worldStorage', () => {
  it('saves valid worlds, ignores invalid ones, and notifies subscribers', () => {
    window.localStorage.clear();
    expect(getSavedWorld()).toBe('');

    const seen: string[] = [];
    const unsubscribe = subscribeSelectedWorld((w) => seen.push(w));

    saveSelectedWorld('faerie');
    expect(getSavedWorld()).toBe('Faerie');
    expect(seen).toEqual(['Faerie']);

    window.localStorage.setItem('rmwol:selectedWorld', 'NotARealWorld');
    expect(getSavedWorld()).toBe('');

    unsubscribe();
    window.localStorage.clear();
  });
});
