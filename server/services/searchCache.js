const mongoose = require('mongoose');
const StatsModel = require('../models/stats');
const SearchCacheModel = require('../models/searchCache');
const { logger } = require('../utils/logger');

// Lodestone search pages barely change day to day; keep them long to avoid repeat upstream requests.
// Empty results use a shorter TTL so newly created characters become searchable sooner.
const SEARCH_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const EMPTY_SEARCH_CACHE_TTL_MS = 60 * 60 * 1000;
const SEARCH_CACHE_MAX_ENTRIES = 2000;
const FAILED_SEARCH_TTL_MS = 30 * 1000;
const FAILED_SEARCH_MAX_ENTRIES = 500;
const STATS_FLUSH_INTERVAL_MS = 15 * 1000;

const searchCache = new Map();
const failedSearches = new Map();
const inFlightSearches = new Map();

let pendingTotalLookups = 0;
let pendingCacheHits = 0;
let inFlightFlush = null;

function normalizeSearchQuery(raw) {
    return String(raw || '')
        .replace(/"/g, ' ')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

function makeSearchCacheKey(worldName, characterName, page = 1) {
    return JSON.stringify([
        String(worldName || '')
            .trim()
            .toLowerCase(),
        normalizeSearchQuery(characterName),
        page
    ]);
}

function getCachedSearch(key) {
    const entry = searchCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        searchCache.delete(key);
        return null;
    }
    return entry.data;
}

function resolveSearchTtlMs(data, ttlMs) {
    if (typeof ttlMs === 'number') return ttlMs;
    if (Array.isArray(data?.results) && data.results.length === 0) {
        return EMPTY_SEARCH_CACHE_TTL_MS;
    }
    return SEARCH_CACHE_TTL_MS;
}

function setCachedSearch(key, data, ttlMs, maxEntries = SEARCH_CACHE_MAX_ENTRIES) {
    const effectiveTtl = resolveSearchTtlMs(data, ttlMs);
    searchCache.delete(key);
    while (searchCache.size >= maxEntries) {
        searchCache.delete(searchCache.keys().next().value);
    }
    searchCache.set(key, { data, expiresAt: Date.now() + effectiveTtl });
}

// Loads a search page from MongoDB on an in-memory miss so cached searches survive restarts/deploys.
async function getStoredSearch(key) {
    if (mongoose.connection.readyState !== 1) return null;
    try {
        const now = new Date();
        const doc = await SearchCacheModel.findOne({ _id: key, expiresAt: { $gt: now } }).lean();
        if (!doc || !Array.isArray(doc.results)) return null;
        const payload = {
            results: doc.results,
            page: doc.page,
            totalPages: doc.totalPages,
            paginated: Boolean(doc.paginated)
        };
        const remainingMs = new Date(doc.expiresAt).getTime() - now.getTime();
        if (remainingMs > 0) {
            setCachedSearch(key, payload, remainingMs);
        }
        return payload;
    } catch (error) {
        logger.error('read_search_cache_failed', { error: error.message });
        return null;
    }
}

// Persists a search page in MongoDB (best-effort) so it survives server restarts and spin-downs.
async function persistCachedSearch(key, data, ttlMs) {
    if (mongoose.connection.readyState !== 1) return false;
    if (!data || !Array.isArray(data.results)) return false;
    const effectiveTtl = resolveSearchTtlMs(data, ttlMs);
    try {
        await SearchCacheModel.findOneAndUpdate(
            { _id: key },
            {
                $set: {
                    results: data.results,
                    page: data.page,
                    totalPages: data.totalPages,
                    paginated: Boolean(data.paginated),
                    expiresAt: new Date(Date.now() + effectiveTtl)
                }
            },
            { upsert: true }
        );
        return true;
    } catch (error) {
        logger.error('persist_search_cache_failed', { error: error.message });
        return false;
    }
}

function clearSearchCache() {
    searchCache.clear();
    failedSearches.clear();
}

// Short negative cache so a hot query that keeps failing doesn't hit the proxy on every request
function getFailedSearch(key) {
    const entry = failedSearches.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        failedSearches.delete(key);
        return null;
    }
    return entry.error;
}

function setFailedSearch(key, error, ttlMs = FAILED_SEARCH_TTL_MS) {
    failedSearches.delete(key);
    while (failedSearches.size >= FAILED_SEARCH_MAX_ENTRIES) {
        failedSearches.delete(failedSearches.keys().next().value);
    }
    failedSearches.set(key, { error, expiresAt: Date.now() + ttlMs });
}

function recordSearchStat(isCacheHit) {
    pendingTotalLookups += 1;
    if (isCacheHit) {
        pendingCacheHits += 1;
    }
}

async function flushStats() {
    while (inFlightFlush) {
        await inFlightFlush;
    }
    if (pendingTotalLookups === 0 && pendingCacheHits === 0) return;
    if (mongoose.connection.readyState !== 1) return;

    const totalDelta = pendingTotalLookups;
    const hitDelta = pendingCacheHits;
    pendingTotalLookups = 0;
    pendingCacheHits = 0;

    inFlightFlush = (async () => {
        try {
            await StatsModel.findOneAndUpdate(
                {},
                { $inc: { totalLookups: totalDelta, cacheHits: hitDelta } },
                { upsert: true }
            );
        } catch (err) {
            // Restore deltas so the next flush retries
            pendingTotalLookups += totalDelta;
            pendingCacheHits += hitDelta;
            logger.error('persist_stats_failed', { error: err.message });
        } finally {
            inFlightFlush = null;
        }
    })();

    await inFlightFlush;
}

function startStatsFlusher() {
    const timer = setInterval(() => {
        flushStats();
    }, STATS_FLUSH_INTERVAL_MS);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    return timer;
}

function getPendingStats() {
    return { totalLookups: pendingTotalLookups, cacheHits: pendingCacheHits };
}

module.exports = {
    SEARCH_CACHE_TTL_MS,
    EMPTY_SEARCH_CACHE_TTL_MS,
    makeSearchCacheKey,
    getCachedSearch,
    setCachedSearch,
    getStoredSearch,
    persistCachedSearch,
    clearSearchCache,
    getFailedSearch,
    setFailedSearch,
    inFlightSearches,
    recordSearchStat,
    flushStats,
    startStatsFlusher,
    getPendingStats
};
