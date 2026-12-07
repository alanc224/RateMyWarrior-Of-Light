const express = require('express');
const axios = require('axios');
const { searchLimiter, worldlessSearchLimiter } = require('../middleware/rateLimits');
const { proxyBaseUrl, proxyHeaders } = require('../services/proxy');
const { upsertSearchCharacters } = require('../services/characters');
const {
    makeSearchCacheKey,
    getCachedSearch,
    setCachedSearch,
    inFlightSearches,
    recordSearchStat
} = require('../services/searchCache');

const router = express.Router();

const MAX_NAME_LENGTH = 40;
const MAX_WORLD_LENGTH = 30;
const MAX_PAGES_WITH_WORLD = 20;
const MAX_PAGES_WITHOUT_WORLD = 20;

function normalizeProxyResponse(data, requestedPage) {
    if (Array.isArray(data)) {
        return {
            results: data,
            page: 1,
            totalPages: 1,
            paginated: false
        };
    }

    const results = Array.isArray(data?.Results)
        ? data.Results
        : Array.isArray(data?.results)
            ? data.results
            : [];
    const page = Number(data?.Page ?? data?.page) || requestedPage;
    const totalPages = Math.max(1, Number(data?.TotalPages ?? data?.totalPages) || 1);

    return {
        results,
        page,
        totalPages,
        paginated: true
    };
}

async function fetchSearchResults(cacheKey, name, world, page) {
    const response = await axios.get(`${proxyBaseUrl()}/character/search`, {
        params: { name, world, page },
        headers: proxyHeaders(),
        timeout: 30000
    });
    const payload = normalizeProxyResponse(response.data, page);
    setCachedSearch(cacheKey, payload);
    // Persist searched characters in MongoDB in the background (0 extra Lodestone requests)
    void upsertSearchCharacters(payload.results);
    return payload;
}

// Character search (scraped from the Lodestone one page at a time by the proxy)
router.get('/', searchLimiter, worldlessSearchLimiter, async (req, res) => {
    const characterName = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const worldName = typeof req.query.world === 'string' ? req.query.world.trim() : '';
    const maxPages = worldName ? MAX_PAGES_WITH_WORLD : MAX_PAGES_WITHOUT_WORLD;
    const rawPage = req.query.page === undefined ? 1 : Number.parseInt(String(req.query.page), 10);

    if (!characterName || characterName.length > MAX_NAME_LENGTH) {
        return res.status(400).json({ error: `A character name of up to ${MAX_NAME_LENGTH} characters is required.` });
    }
    if (worldName.length > MAX_WORLD_LENGTH) {
        return res.status(400).json({ error: 'Invalid world name.' });
    }
    if (!Number.isInteger(rawPage) || rawPage < 1 || rawPage > maxPages) {
        return res.status(400).json({ error: `Page must be a whole number between 1 and ${maxPages}.` });
    }

    const cacheKey = makeSearchCacheKey(worldName, characterName, rawPage);
    const cached = getCachedSearch(cacheKey);
    if (cached) {
        recordSearchStat(true);
        return res.json(cached);
    }

    try {
        let pending = inFlightSearches.get(cacheKey);
        const wasCoalesced = Boolean(pending);
        if (!pending) {
            pending = fetchSearchResults(cacheKey, characterName, worldName, rawPage)
                .finally(() => inFlightSearches.delete(cacheKey));
            inFlightSearches.set(cacheKey, pending);
        }
        const payload = await pending;
        recordSearchStat(wasCoalesced);
        res.json(payload);
    } catch (error) {
        console.error('Error fetching from ffxivapi:', error.response?.status || error.message);
        if (error.response?.status === 429) {
            return res.status(429).json({ error: 'The Lodestone is rate limiting searches. Please try again shortly.' });
        }
        if (!error.response) {
            return res.status(503).json({ error: 'Character search is temporarily unavailable.' });
        }
        res.status(502).json({ error: 'Character search failed. Please try again.' });
    }
});

module.exports = router;
