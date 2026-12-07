const mongoose = require('mongoose');
const StatsModel = require('../models/stats');

const SEARCH_CACHE_TTL_MS = 15 * 60 * 1000;
const SEARCH_CACHE_MAX_ENTRIES = 500;
const STATS_FLUSH_INTERVAL_MS = 15 * 1000;

const searchCache = new Map();
const inFlightSearches = new Map();

let pendingTotalLookups = 0;
let pendingCacheHits = 0;

function makeSearchCacheKey(worldName, characterName, page = 1) {
    return JSON.stringify([worldName.toLowerCase(), characterName.toLowerCase(), page]);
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
}

function recordSearchStat(isCacheHit) {
    pendingTotalLookups += 1;
    if (isCacheHit) {
        pendingCacheHits += 1;
    }
}

async function flushStats() {
    if (pendingTotalLookups === 0 && pendingCacheHits === 0) return;
    if (mongoose.connection.readyState !== 1) return;

    const totalDelta = pendingTotalLookups;
    const hitDelta = pendingCacheHits;
    pendingTotalLookups = 0;
    pendingCacheHits = 0;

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
        console.error('Failed to persist stats:', err.message);
    }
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
    inFlightSearches,
    recordSearchStat,
    flushStats,
    startStatsFlusher,
    getPendingStats
};
