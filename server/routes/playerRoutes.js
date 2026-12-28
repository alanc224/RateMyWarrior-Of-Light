const express = require('express');
const Character = require('../models/players');
const Review = require('../models/reviews');
const { requireSignedIn } = require('../middleware/auth');
const {
    syncLimiter,
    suggestLimiter,
    bulkRatingsLimiter,
    characterLookupLimiter,
    characterRefreshLimiter,
    idLookupLimiter,
    globalLodestoneMissLimiter,
    runLimiter
} = require('../middleware/rateLimits');
const {
    DATA_CENTER_WORLDS,
    isValidCharacterId,
    isValidSearchName,
    normalizeValidWorld,
    MAX_BULK_IDS
} = require('../utils/validation');
const { ensureCharacter, manualRefreshCharacter, lookupCharacterById } = require('../services/characters');

const router = express.Router();

const MAX_SUGGEST_QUERY_LENGTH = 40;
const MAX_WORLD_LENGTH = 30;
const SUGGEST_LIMIT = 8;
const SUGGEST_CANDIDATE_LIMIT = 200;
const RECENT_PLAYERS_LIMIT = 6;
const RECENT_PLAYERS_SCAN_LIMIT = 120;
const RECENT_PLAYERS_CACHE_MS = 60 * 1000;

let cachedRecentPlayers = null;
let cachedRecentPlayersAt = 0;

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Uses B-tree indexed lowercase prefix fields (`firstLower`, `lastLower`, `serverLower`) for O(log N) lookups
function buildIndexedSuggestionQuery(rawQuery, rawWorld) {
    const cleaned = rawQuery.replace(/"/g, ' ').trim();
    if (cleaned.length < 2) return null;

    const parts = cleaned
        .split(/\s+/)
        .filter(Boolean)
        .map((p) => p.toLowerCase());
    if (parts.length === 0 || parts.length > 2) return null;

    const filter =
        parts.length === 1
            ? { firstLower: new RegExp(`^${escapeRegex(parts[0])}`) }
            : { firstLower: parts[0], lastLower: new RegExp(`^${escapeRegex(parts[1])}`) };

    if (rawWorld) {
        const lowerWorld = rawWorld.trim().toLowerCase();
        if (lowerWorld.startsWith('_dc_')) {
            const dcWorlds = DATA_CENTER_WORLDS.get(lowerWorld.slice(4));
            if (dcWorlds && dcWorlds.length > 0) {
                filter.serverLower = { $in: dcWorlds };
            }
        } else {
            filter.serverLower = lowerWorld;
        }
    }
    return { filter, parts };
}

function buildSuggestionQuery(rawQuery, rawWorld) {
    const cleaned = rawQuery.replace(/"/g, ' ').trim();
    if (cleaned.length < 2) return null;

    const parts = cleaned.split(/\s+/).filter(Boolean);
    if (parts.length === 0 || parts.length > 2) return null;

    // Match the same positional name rules as the Lodestone scraper:
    //   1 word:  first name contains term
    //   2 words: exact first name + last name contains second term
    const nameRegex =
        parts.length === 1
            ? new RegExp(`^\\S*${escapeRegex(parts[0])}`, 'i')
            : new RegExp(`^${escapeRegex(parts[0])}\\s+\\S*${escapeRegex(parts[1])}`, 'i');

    const filter = { name: nameRegex };
    if (rawWorld) {
        const lowerWorld = rawWorld.trim().toLowerCase();
        if (lowerWorld.startsWith('_dc_')) {
            const dcName = lowerWorld.slice(4);
            const dcWorlds = DATA_CENTER_WORLDS.get(dcName);
            if (dcWorlds && dcWorlds.length > 0) {
                filter.server = new RegExp(
                    `^(?:${dcWorlds.map(escapeRegex).join('|')})(?:\\s|$)|\\(${escapeRegex(dcName)}\\)$`,
                    'i'
                );
            }
        } else {
            filter.server = new RegExp(`^${escapeRegex(rawWorld)}(?:\\s|$)`, 'i');
        }
    }
    return { filter, parts: parts.map((p) => p.toLowerCase()) };
}

function rankSuggestion(name, queryParts) {
    const nameParts = String(name || '')
        .toLowerCase()
        .trim()
        .split(/\s+/);
    if (!nameParts.length || !queryParts.length) return 3;
    const firstExact = nameParts[0] === queryParts[0];
    const firstPrefix = nameParts[0].startsWith(queryParts[0]);

    if (queryParts.length === 1) {
        if (firstExact) return 0;
        if (firstPrefix) return 1;
        return 2;
    }

    if (nameParts.length < 2) return 3;
    if (firstExact && nameParts[1] === queryParts[1]) return 0;
    if (firstExact && nameParts[1].startsWith(queryParts[1])) return 1;
    return 2;
}

function sortSuggestions(candidates, queryParts, ratingsById = new Map()) {
    return [...candidates].sort((a, b) => {
        const aStats = ratingsById.get(a._id);
        const bStats = ratingsById.get(b._id);
        const aHasReviews = (aStats?.reviewCount || 0) > 0 ? 1 : 0;
        const bHasReviews = (bStats?.reviewCount || 0) > 0 ? 1 : 0;
        if (bHasReviews !== aHasReviews) return bHasReviews - aHasReviews;

        if (aHasReviews && bHasReviews) {
            const ratingDiff = (bStats.rating || 0) - (aStats.rating || 0);
            if (ratingDiff !== 0) return ratingDiff;
            const countDiff = (bStats.reviewCount || 0) - (aStats.reviewCount || 0);
            if (countDiff !== 0) return countDiff;
        }

        const rankDiff = rankSuggestion(a.name, queryParts) - rankSuggestion(b.name, queryParts);
        if (rankDiff !== 0) return rankDiff;
        return String(a.name || '').localeCompare(String(b.name || ''));
    });
}

async function aggregateRatingsByIds(characterIds) {
    if (!characterIds.length) return [];
    const rows = await Review.aggregate([
        { $match: { character_id: { $in: characterIds } } },
        {
            $group: {
                _id: '$character_id',
                rating: { $avg: '$rating' },
                reviewCount: { $sum: 1 }
            }
        },
        {
            $project: {
                _id: 0,
                characterId: '$_id',
                rating: 1,
                reviewCount: 1
            }
        }
    ]);
    // Round in JS with Math.round to match getCharacterReviewStats (avoiding Mongo $round half-to-even mismatch)
    return rows.map((row) => ({
        characterId: row.characterId,
        rating: Math.round((row.rating || 0) * 10) / 10,
        reviewCount: row.reviewCount
    }));
}

// Fast DB-only autocomplete suggestions from already-stored characters (zero Lodestone scraper calls)
router.get('/suggest', suggestLimiter, async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const world = typeof req.query.world === 'string' ? req.query.world.trim() : '';

    if (
        q.length < 2 ||
        q.length > MAX_SUGGEST_QUERY_LENGTH ||
        world.length > MAX_WORLD_LENGTH ||
        !isValidSearchName(q)
    ) {
        return res.json([]);
    }
    const cleanWorld = normalizeValidWorld(world);
    if (cleanWorld === null) return res.json([]);

    const indexed = buildIndexedSuggestionQuery(q, cleanWorld);
    if (!indexed) return res.json([]);

    let candidates = await Character.find(indexed.filter, '_id name server portrait updatedAt')
        .sort({ firstLower: 1, lastLower: 1 })
        .limit(SUGGEST_CANDIDATE_LIMIT)
        .lean();

    // Unindexed legacy regex fallback is disabled by default now that characters are backfilled;
    // opt in explicitly with ENABLE_LEGACY_SUGGEST_FALLBACK=true only during pre-backfill transitions.
    if (candidates.length === 0 && process.env.ENABLE_LEGACY_SUGGEST_FALLBACK === 'true') {
        const fallback = buildSuggestionQuery(q, cleanWorld);
        if (fallback) {
            candidates = await Character.find(fallback.filter, '_id name server portrait updatedAt')
                .sort({ name: 1 })
                .limit(SUGGEST_CANDIDATE_LIMIT)
                .lean();
        }
    }

    if (candidates.length === 0) return res.json([]);

    const ratingDocs = await aggregateRatingsByIds(candidates.map((c) => c._id));
    const ratingsById = new Map(ratingDocs.map((r) => [r.characterId, r]));
    const sorted = sortSuggestions(candidates, indexed.parts, ratingsById);

    res.json(
        sorted.slice(0, SUGGEST_LIMIT).map((c) => {
            const stats = ratingsById.get(c._id);
            return {
                id: c._id,
                name: c.name,
                server: c.server || 'Unknown Server',
                portrait: c.portrait || '',
                ...(c.updatedAt ? { updatedAt: c.updatedAt } : {}),
                rating: stats?.rating || 0,
                reviewCount: stats?.reviewCount || 0
            };
        })
    );
});

// Recently reviewed characters from MongoDB (cached 60s, zero Lodestone requests)
router.get('/recent', characterLookupLimiter, async (req, res) => {
    if (cachedRecentPlayers && Date.now() - cachedRecentPlayersAt < RECENT_PLAYERS_CACHE_MS) {
        return res.json(cachedRecentPlayers);
    }

    const recentReviews = await Review.find({}, 'character_id character_name server date')
        .sort({ date: -1, _id: -1 })
        .limit(RECENT_PLAYERS_SCAN_LIMIT)
        .lean();

    const ordered = [];
    const seen = new Set();
    for (const review of recentReviews) {
        const id = String(review.character_id || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        ordered.push({
            id,
            fallbackName: review.character_name || 'Unknown Player',
            fallbackServer: review.server || 'Unknown Server',
            lastReviewedAt: review.date || null
        });
        if (ordered.length >= RECENT_PLAYERS_LIMIT) break;
    }

    if (ordered.length === 0) {
        cachedRecentPlayers = [];
        cachedRecentPlayersAt = Date.now();
        return res.json([]);
    }

    const ids = ordered.map((item) => item.id);
    const [charDocs, ratingDocs] = await Promise.all([
        Character.find({ _id: { $in: ids } }, '_id name server portrait updatedAt').lean(),
        aggregateRatingsByIds(ids)
    ]);

    const charById = new Map(charDocs.map((c) => [c._id, c]));
    const ratingById = new Map(ratingDocs.map((r) => [r.characterId, r]));

    const payload = ordered.map((item) => {
        const char = charById.get(item.id);
        const stats = ratingById.get(item.id);
        return {
            id: item.id,
            name: char?.name || item.fallbackName,
            server: char?.server || item.fallbackServer,
            portrait: char?.portrait || '',
            ...(char?.updatedAt ? { updatedAt: char.updatedAt } : {}),
            rating: stats?.rating || 0,
            reviewCount: stats?.reviewCount || 0,
            lastReviewedAt: item.lastReviewedAt
        };
    });

    cachedRecentPlayers = payload;
    cachedRecentPlayersAt = Date.now();
    res.json(payload);
});

// Average rating and review count for many characters at once (search results page)
router.post('/ratings/bulk', bulkRatingsLimiter, async (req, res) => {
    const { ids } = req.body || {};
    if (!Array.isArray(ids)) {
        return res.status(400).json({ error: 'ids must be an array.' });
    }
    if (ids.length > MAX_BULK_IDS) {
        return res.status(400).json({ error: `At most ${MAX_BULK_IDS} ids are allowed.` });
    }
    if (!ids.every(isValidCharacterId)) {
        return res.status(400).json({ error: 'Invalid character ID in list.' });
    }
    if (ids.length === 0) return res.json([]);

    const uniqueIds = [...new Set(ids.map((id) => String(id).trim()))];
    const ratings = await aggregateRatingsByIds(uniqueIds);
    res.json(ratings);
});

// Stores a character for a signed-in user. Details are fetched from the Lodestone, never trusted from the client.
router.post('/sync', syncLimiter, requireSignedIn, async (req, res) => {
    const { id } = req.body || {};
    if (!isValidCharacterId(id)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }

    // A stored copy is returned immediately (refreshed in the background if old)
    const character = await ensureCharacter(String(id).trim(), undefined, { background: true });
    res.json(character);
});

// Explicit "Search by ID" lookup: checks MongoDB first (0 Lodestone calls); only on a miss
// does it charge rate limiters and fetch the character from the Lodestone.
router.get('/lookup/:id', characterLookupLimiter, async (req, res) => {
    const { id } = req.params;
    if (!isValidCharacterId(id)) {
        return res.status(400).json({ error: 'Please enter a valid numeric Lodestone Character ID.' });
    }

    const character = await lookupCharacterById(id.trim(), {
        beforeLodestone: async () => {
            for (const limiter of [idLookupLimiter, globalLodestoneMissLimiter]) {
                const allowed = await runLimiter(limiter, req, res);
                if (!allowed) return false;
            }
            return true;
        }
    });
    if (!character) return; // rate limiter already sent 429
    res.json(character);
});

// On-demand Lodestone refresh for an already-stored character (per-character cooldown enforced).
// Unknown IDs return 404 without scraping.
router.post('/:id/refresh', characterRefreshLimiter, async (req, res) => {
    const { id } = req.params;
    if (!isValidCharacterId(id)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }

    const result = await manualRefreshCharacter(id.trim());
    if (!result) {
        return res.status(404).json({ error: 'Character not found.' });
    }
    res.json(result);
});

// Looks up an already-stored character by ID with zero Lodestone traffic (portraits stay current via
// img2.finalfantasyxiv.com, search results refresh characters for free, and users can click "Update").
// Unknown IDs return 404 without scraping so anonymous callers and crawlers cannot trigger Lodestone hits.
router.get('/:id', characterLookupLimiter, async (req, res) => {
    const { id } = req.params;
    if (!isValidCharacterId(id)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }
    const cleanId = id.trim();

    const existing = await Character.findById(cleanId);
    if (!existing) {
        return res.status(404).json({ error: 'Character not found.' });
    }
    res.json(existing);
});

router.buildIndexedSuggestionQuery = buildIndexedSuggestionQuery;
router.buildSuggestionQuery = buildSuggestionQuery;
router.sortSuggestions = sortSuggestions;
router.clearRecentPlayersCache = () => {
    cachedRecentPlayers = null;
    cachedRecentPlayersAt = 0;
};

module.exports = router;
