const express = require('express');
const {
    searchLimiter,
    lodestoneSearchMissLimiter,
    worldlessSearchLimiter,
    globalLodestoneMissLimiter,
    runLimiter
} = require('../middleware/rateLimits');
const { fetchProxyJson, ProxyHttpError } = require('../services/proxy');
const { upsertSearchCharacters, findStoredExactCharacter, searchStoredCharacters } = require('../services/characters');
const { isValidSearchName, normalizeValidWorld } = require('../utils/validation');
const { logger } = require('../utils/logger');
const {
    makeSearchCacheKey,
    getCachedSearch,
    setCachedSearch,
    getStoredSearch,
    persistCachedSearch,
    getFailedSearch,
    setFailedSearch,
    inFlightSearches,
    recordSearchStat
} = require('../services/searchCache');

const router = express.Router();

const MAX_NAME_LENGTH = 40;
const MAX_WORLD_LENGTH = 30;
const MAX_SEARCH_PAGES = 20;
const PAGE_NUM_RE = /^\d+$/;

function normalizeProxyResponse(data, requestedPage) {
    if (Array.isArray(data)) {
        return {
            results: data,
            page: 1,
            totalPages: 1,
            paginated: false
        };
    }

    if (!data || typeof data !== 'object') {
        throw new ProxyHttpError('Unexpected non-object search response from proxy.', 502);
    }

    const rawResults = Array.isArray(data.Results) ? data.Results : Array.isArray(data.results) ? data.results : null;
    if (rawResults === null) {
        throw new ProxyHttpError('Malformed search response from proxy.', 502);
    }

    const page = Number(data.Page ?? data.page) || requestedPage;
    const totalPages = Math.max(1, Number(data.TotalPages ?? data.totalPages) || 1);

    return {
        results: rawResults,
        page,
        totalPages,
        paginated: true
    };
}

async function fetchSearchResults(cacheKey, name, world, page) {
    const data = await fetchProxyJson('/character/search', {
        params: { name, world, page },
        timeoutMs: 30000
    });
    const payload = normalizeProxyResponse(data, page);
    setCachedSearch(cacheKey, payload);
    // Persist search page and characters in MongoDB in the background (0 extra Lodestone requests)
    void persistCachedSearch(cacheKey, payload);
    void upsertSearchCharacters(payload.results);
    return payload;
}

function sendSearchError(res, error) {
    if (error.code === 'LODESTONE_BLOCKED') {
        return res.status(503).json({
            error: 'The Lodestone is currently blocking character searches from this site. Please try again later.',
            code: 'LODESTONE_BLOCKED'
        });
    }
    if (error.status === 429) {
        return res.status(429).json({ error: 'The Lodestone is rate limiting searches. Please try again shortly.' });
    }
    if (error.status === 503) {
        return res.status(503).json({ error: 'Character search is busy right now. Please try again shortly.' });
    }
    if (error.status === 400) {
        return res.status(400).json({ error: 'Invalid search. Use a first name, or a first and last name.' });
    }
    if (!error.status) {
        return res.status(503).json({ error: 'Character search is temporarily unavailable.' });
    }
    return res.status(502).json({ error: 'Character search failed. Please try again.' });
}

// FFXIV names are unique per world: a full "First Last" name on a specific world (not a data center or
// worldless search) that is already stored is a complete answer, so no Lodestone request is needed.
async function findExactStoredResult(characterName, worldName, page) {
    if (page !== 1 || !worldName || worldName.startsWith('_dc_')) return null;
    const parts = characterName.replace(/"/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (parts.length !== 2) return null;

    const stored = await findStoredExactCharacter(parts[0], parts[1], worldName);
    if (!stored) return null;
    return {
        results: [
            {
                ID: stored._id,
                Name: stored.name,
                World: stored.server || worldName,
                Avatar: stored.portrait || '',
                ...(stored.updatedAt ? { updatedAt: stored.updatedAt } : {})
            }
        ],
        page: 1,
        totalPages: 1,
        paginated: true,
        source: 'local',
        exactMatch: true
    };
}

// Character search. Supports ?source=local (instant DB + cache only, zero Lodestone requests),
// ?source=lodestone (explicit Lodestone search with 12h cache), or default auto mode.
router.get('/', searchLimiter, async (req, res) => {
    const characterName = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const rawWorld = typeof req.query.world === 'string' ? req.query.world.trim() : '';

    if (!characterName || characterName.length > MAX_NAME_LENGTH || !isValidSearchName(characterName)) {
        return res.status(400).json({
            error: 'Use 1 or 2 FFXIV character name words (letters, apostrophes, or hyphens, up to 15 characters each).'
        });
    }
    if (rawWorld.length > MAX_WORLD_LENGTH) {
        return res.status(400).json({ error: 'Invalid world name.' });
    }
    const worldName = normalizeValidWorld(rawWorld);
    if (worldName === null) {
        return res.status(400).json({ error: 'Invalid world or data center name.' });
    }

    let page = 1;
    if (req.query.page !== undefined) {
        if (typeof req.query.page !== 'string' || !PAGE_NUM_RE.test(req.query.page.trim())) {
            return res.status(400).json({ error: `Page must be a whole number between 1 and ${MAX_SEARCH_PAGES}.` });
        }
        page = Number(req.query.page.trim());
        if (page < 1 || page > MAX_SEARCH_PAGES) {
            return res.status(400).json({ error: `Page must be a whole number between 1 and ${MAX_SEARCH_PAGES}.` });
        }
    }

    const rawSource = typeof req.query.source === 'string' ? req.query.source.trim().toLowerCase() : 'auto';
    const source = rawSource === 'local' || rawSource === 'lodestone' ? rawSource : 'auto';

    const cacheKey = makeSearchCacheKey(worldName, characterName, page);
    const cached = getCachedSearch(cacheKey);
    if (cached) {
        recordSearchStat(true);
        return res.json({ ...cached, source: 'lodestone' });
    }

    if (source !== 'lodestone') {
        const storedExact = await findExactStoredResult(characterName, worldName, page);
        if (storedExact) {
            recordSearchStat(true);
            return res.json(storedExact);
        }
    }

    const storedPage = await getStoredSearch(cacheKey);
    if (storedPage) {
        recordSearchStat(true);
        return res.json({ ...storedPage, source: 'lodestone' });
    }

    if (source === 'local') {
        const localResults = await searchStoredCharacters(characterName, worldName, page);
        if (localResults && localResults.results.length > 0) {
            recordSearchStat(true);
            return res.json(localResults);
        }
        return res.json({
            results: [],
            page,
            totalPages: 1,
            paginated: true,
            source: 'local'
        });
    }

    // If page 1 is already known to have fewer pages than requested, short-circuit with 0 Lodestone calls
    if (page > 1) {
        const p1Key = makeSearchCacheKey(worldName, characterName, 1);
        const p1 = getCachedSearch(p1Key) || (await getStoredSearch(p1Key));
        if (p1 && page > p1.totalPages) {
            recordSearchStat(true);
            return res.json({ results: [], page, totalPages: p1.totalPages, paginated: true, source: 'lodestone' });
        }
    }

    const recentFailure = getFailedSearch(cacheKey);
    if (recentFailure) {
        return sendSearchError(res, recentFailure);
    }

    try {
        let pending = inFlightSearches.get(cacheKey);
        const wasCoalesced = Boolean(pending);
        if (!pending) {
            // Only charge Lodestone-miss limiters when an actual upstream request is about to be sent
            for (const limiter of [lodestoneSearchMissLimiter, worldlessSearchLimiter, globalLodestoneMissLimiter]) {
                const allowed = await runLimiter(limiter, req, res);
                if (!allowed) return;
            }
            pending = fetchSearchResults(cacheKey, characterName, worldName, page)
                .catch((error) => {
                    setFailedSearch(cacheKey, { status: error.status, message: error.message, code: error.code });
                    throw error;
                })
                .finally(() => inFlightSearches.delete(cacheKey));
            inFlightSearches.set(cacheKey, pending);
        }
        const payload = await pending;
        recordSearchStat(wasCoalesced);
        res.json({ ...payload, source: 'lodestone' });
    } catch (error) {
        logger.error('proxy_search_failed', {
            status: error.status || 0,
            code: error.code || undefined,
            error: error.message
        });
        sendSearchError(res, error);
    }
});

module.exports = router;
