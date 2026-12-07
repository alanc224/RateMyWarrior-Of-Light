const axios = require('axios');
const mongoose = require('mongoose');
const Character = require('../models/players');
const Review = require('../models/reviews');
const { proxyBaseUrl, proxyHeaders } = require('./proxy');
const { isValidCharacterId } = require('../utils/validation');

const CHARACTER_REFRESH_MS = 24 * 60 * 60 * 1000;
const UNREVIEWED_CHARACTER_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000; // 60 days
const PRUNE_INTERVAL_MS = 12 * 60 * 60 * 1000; // every 12 hours
const PRUNE_BATCH_SIZE = 500;
const inFlightLookups = new Map();

class CharacterLookupError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
        this.expose = true;
    }
}

// Fetches authoritative character details from the Lodestone (via the proxy)
async function fetchCharacterFromLodestone(id) {
    const { data } = await axios.get(`${proxyBaseUrl()}/character/${id}`, {
        headers: proxyHeaders(),
        timeout: 30000
    });

    const name = String(data?.Name || '').trim();
    const world = String(data?.World || '').trim();
    if (!name) {
        throw new Error('Lodestone response did not include a character name');
    }

    return { name, server: world, portrait: String(data?.Avatar || '') };
}

async function refreshCharacter(id, existing) {
    try {
        const details = await fetchCharacterFromLodestone(id);
        return await Character.findByIdAndUpdate(id, details, { new: true, upsert: true });
    } catch (error) {
        if (existing) {
            // Stale data is better than failing when the Lodestone is unavailable
            return existing;
        }
        if (error.response?.status === 404) {
            throw new CharacterLookupError('Character not found on the Lodestone.', 404);
        }
        console.error(`Character lookup failed for ${id}:`, error.message);
        throw new CharacterLookupError('Could not verify this character right now. Please try again later.', 502);
    }
}

/**
 * Returns the stored character, refreshing it from the Lodestone when missing or stale.
 * Concurrent refreshes for the same ID share one upstream request.
 * Character details always come from the Lodestone, never from the client.
 */
async function ensureCharacter(id, existingDoc) {
    const existing = existingDoc !== undefined ? existingDoc : await Character.findById(id);
    const isFresh = existing?.updatedAt && Date.now() - existing.updatedAt.getTime() < CHARACTER_REFRESH_MS;
    if (existing && isFresh) {
        return existing;
    }

    let pending = inFlightLookups.get(id);
    if (!pending) {
        pending = refreshCharacter(id, existing).finally(() => inFlightLookups.delete(id));
        inFlightLookups.set(id, pending);
    }
    return pending;
}

/**
 * Saves/updates characters returned from a Lodestone search page in one background batch.
 * Uses only data already returned by the scraper (zero extra Lodestone requests).
 */
async function upsertSearchCharacters(results) {
    if (!Array.isArray(results) || results.length === 0) return 0;
    if (mongoose.connection.readyState !== 1) return 0;

    const now = new Date();
    const ops = [];
    for (const item of results) {
        const rawId = item?.ID ?? item?.id;
        const name = String(item?.Name ?? item?.name ?? '').trim();
        if (!isValidCharacterId(rawId) || !name) continue;

        const id = String(rawId).trim();
        const server = String(item?.World ?? item?.server ?? '').trim();
        const portrait = String(item?.Avatar ?? item?.portrait ?? '');

        ops.push({
            updateOne: {
                filter: { _id: id },
                update: {
                    $set: { name, server, portrait, updatedAt: now },
                    $setOnInsert: { createdAt: now }
                },
                upsert: true
            }
        });
    }

    if (ops.length === 0) return 0;
    try {
        await Character.bulkWrite(ops, { ordered: false });
        return ops.length;
    } catch (error) {
        console.error('Failed to bulk upsert searched characters:', error.message);
        return 0;
    }
}

/**
 * Deletes stale cached characters older than maxAgeMs that have zero reviews,
 * keeping reviewed characters permanently while bounding Atlas storage usage.
 */
async function pruneUnreviewedCharacters(maxAgeMs = UNREVIEWED_CHARACTER_MAX_AGE_MS) {
    if (mongoose.connection.readyState !== 1) return 0;

    const cutoff = new Date(Date.now() - maxAgeMs);
    const staleDocs = await Character.find({ updatedAt: { $lt: cutoff } }, '_id')
        .limit(PRUNE_BATCH_SIZE)
        .lean();
    if (staleDocs.length === 0) return 0;

    const staleIds = staleDocs.map(doc => doc._id);
    const reviewedIds = new Set(
        await Review.distinct('character_id', { character_id: { $in: staleIds } })
    );
    const unreviewedIds = staleIds.filter(id => !reviewedIds.has(id));
    if (unreviewedIds.length === 0) return 0;

    const result = await Character.deleteMany({ _id: { $in: unreviewedIds } });
    return result.deletedCount || 0;
}

function startCharacterPruner() {
    const run = () => {
        pruneUnreviewedCharacters().catch((err) => {
            console.error('Failed to prune unreviewed characters:', err.message);
        });
    };
    const timer = setInterval(run, PRUNE_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
}

module.exports = {
    ensureCharacter,
    upsertSearchCharacters,
    pruneUnreviewedCharacters,
    startCharacterPruner,
    CharacterLookupError
};
