const mongoose = require('mongoose');
const StatsModel = require('../models/stats');
const { logger } = require('../utils/logger');

const SEARCH_CACHE_TTL_MS = 15 * 60 * 1000;
const SEARCH_CACHE_MAX_ENTRIES = 500;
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

function setCachedSearch(key, data, ttlMs = SEARCH_CACHE_TTL_MS, maxEntries = SEARCH_CACHE_MAX_ENTRIES) {
    searchCache.delete(key);
    while (searchCache.size >= maxEntries) {
        searchCache.delete(searchCache.keys().next().value);
    }
    searchCache.set(key, { data, expiresAt: Date.now() + ttlMs });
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
    makeSearchCacheKey,
    getCachedSearch,
    setCachedSearch,
    clearSearchCache,
    getFailedSearch,
    setFailedSearch,
    inFlightSearches,
    recordSearchStat,
    flushStats,
    startStatsFlusher,
    getPendingStats
};
