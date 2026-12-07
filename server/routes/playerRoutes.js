const express = require('express');
const Character = require('../models/players');
const Review = require('../models/reviews');
const { requireSignedIn } = require('../middleware/auth');
const { syncLimiter, suggestLimiter, bulkRatingsLimiter } = require('../middleware/rateLimits');
const { isValidCharacterId, MAX_BULK_IDS } = require('../utils/validation');
const { ensureCharacter } = require('../services/characters');

const router = express.Router();

const MAX_SUGGEST_QUERY_LENGTH = 40;
const MAX_WORLD_LENGTH = 30;
const SUGGEST_LIMIT = 8;
const SUGGEST_CANDIDATE_LIMIT = 100;

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function buildSuggestionQuery(rawQuery, rawWorld) {
    const parts = rawQuery.replace(/"/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0 || parts.length > 2) return null;

    // Match the same positional name rules as the Lodestone scraper:
    //   1 word:  first name contains term
    //   2 words: exact first name + last name contains second term
    const nameRegex = parts.length === 1
        ? new RegExp(`^\\S*${escapeRegex(parts[0])}`, 'i')
        : new RegExp(`^${escapeRegex(parts[0])}\\s+\\S*${escapeRegex(parts[1])}`, 'i');

    const filter = { name: nameRegex };
    if (rawWorld) {
        filter.server = new RegExp(`^${escapeRegex(rawWorld)}(?:\\s|$)`, 'i');
    }
    return { filter, parts: parts.map(p => p.toLowerCase()) };
}

function rankSuggestion(name, queryParts) {
    const nameParts = String(name || '').toLowerCase().trim().split(/\s+/);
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

// Fast DB-only autocomplete suggestions from already-stored characters (zero Lodestone scraper calls)
router.get('/suggest', suggestLimiter, async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const world = typeof req.query.world === 'string' ? req.query.world.trim() : '';

    if (q.length < 2 || q.length > MAX_SUGGEST_QUERY_LENGTH || world.length > MAX_WORLD_LENGTH) {
        return res.json([]);
    }

    const built = buildSuggestionQuery(q, world);
    if (!built) return res.json([]);

    const candidates = await Character.find(built.filter, '_id name server portrait')
        .limit(SUGGEST_CANDIDATE_LIMIT)
        .lean();

    if (candidates.length === 0) return res.json([]);

    const candidateIds = candidates.map(c => c._id);
    const ratingDocs = await Review.aggregate([
        { $match: { character_id: { $in: candidateIds } } },
        {
            $group: {
                _id: '$character_id',
                rating: { $avg: '$rating' },
                reviewCount: { $sum: 1 }
            }
        },
        {
            $project: {
                _id: 1,
                rating: { $round: ['$rating', 1] },
                reviewCount: 1
            }
        }
    ]);
    const ratingsById = new Map(ratingDocs.map(r => [r._id, r]));
    const sorted = sortSuggestions(candidates, built.parts, ratingsById);

    res.json(
        sorted.slice(0, SUGGEST_LIMIT).map(c => {
            const stats = ratingsById.get(c._id);
            return {
                id: c._id,
                name: c.name,
                server: c.server || 'Unknown Server',
                portrait: c.portrait || '',
                rating: stats?.rating || 0,
                reviewCount: stats?.reviewCount || 0
            };
        })
    );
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

    const ratings = await Review.aggregate([
        { $match: { character_id: { $in: ids.map(id => String(id).trim()) } } },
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
                rating: { $round: ['$rating', 1] },
                reviewCount: 1
            }
        }
    ]);
    res.json(ratings);
});

// Stores a character for a signed-in user. Details are fetched from the Lodestone, never trusted from the client.
router.post('/sync', requireSignedIn, syncLimiter, async (req, res) => {
    const { id } = req.body || {};
    if (!isValidCharacterId(id)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }

    const character = await ensureCharacter(String(id).trim());
    res.json(character);
});

// Looks up an already-stored character by ID, refreshing it via Lodestone -> MongoDB upsert when stale (>24h).
// Unknown IDs return 404 without scraping so anonymous callers cannot enumerate Lodestone IDs.
router.get('/:id', async (req, res) => {
    const { id } = req.params;
    if (!isValidCharacterId(id)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }
    const cleanId = id.trim();

    const existing = await Character.findById(cleanId);
    if (!existing) {
        return res.status(404).json({ error: 'Character not found.' });
    }
    const character = await ensureCharacter(cleanId, existing);
    res.json(character);
});

router.buildSuggestionQuery = buildSuggestionQuery;
router.rankSuggestion = rankSuggestion;
router.sortSuggestions = sortSuggestions;

module.exports = router;
