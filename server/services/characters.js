const mongoose = require('mongoose');
const Character = require('../models/players');
const Review = require('../models/reviews');
const { fetchProxyJson, formatBlockedMessage, getBlockRemainingSeconds } = require('./proxy');
const { DATA_CENTER_WORLDS, isValidCharacterId } = require('../utils/validation');
const { logger } = require('../utils/logger');

// Portraits stay current on their own (the Lodestone keeps a stable image URL and swaps the file), so a
// refresh only catches rare name changes / world transfers. Search results also reset this timer for free.
const CHARACTER_REFRESH_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
// Minimum wait between manual "Update" button refreshes for the same character across all users.
const MANUAL_REFRESH_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes
const UNREVIEWED_CHARACTER_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000; // 60 days
const PRUNE_INITIAL_DELAY_MS = 60 * 1000; // run shortly after boot so frequent restarts still prune
const PRUNE_INTERVAL_MS = 12 * 60 * 60 * 1000; // every 12 hours
const PRUNE_BATCH_SIZE = 500;
const PRUNE_MAX_BATCHES_PER_RUN = 20;
// After a failed Lodestone refresh, keep serving stored data for a while instead of retrying on every request
const REFRESH_FAILURE_COOLDOWN_MS = 60 * 60 * 1000;
// Transient failures on unknown IDs back off briefly; confirmed 404s stay cached much longer
const MISSING_LOOKUP_COOLDOWN_MS = 5 * 60 * 1000;
const MISSING_NOT_FOUND_COOLDOWN_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_COOLDOWN_ENTRIES = 5000;
const ALLOWED_IMAGE_HOST_SUFFIX = '.finalfantasyxiv.com';
const inFlightLookups = new Map();
const refreshCooldowns = new Map(); // id -> { until, error }
// Persists across scheduled prune runs so >10k stale reviewed characters never starve unreviewed ones
let pruneCursor = null;

class CharacterLookupError extends Error {
    constructor(message, status, code = null, retryAfterSeconds = null) {
        super(message);
        this.status = status;
        this.code = code;
        this.retryAfterSeconds = retryAfterSeconds;
        this.expose = true;
    }
}

// Only Lodestone-hosted https image URLs are stored and later rendered by the client
function sanitizeImageUrl(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    try {
        const url = new URL(raw);
        if (url.protocol !== 'https:') return '';
        const host = url.hostname.toLowerCase();
        if (host !== ALLOWED_IMAGE_HOST_SUFFIX.slice(1) && !host.endsWith(ALLOWED_IMAGE_HOST_SUFFIX)) return '';
        return url.toString();
    } catch {
        return '';
    }
}

function getCooldown(id) {
    const entry = refreshCooldowns.get(id);
    if (!entry) return null;
    if (Date.now() > entry.until) {
        refreshCooldowns.delete(id);
        return null;
    }
    return entry;
}

function setCooldown(id, ms, error = null, { isFailure = Boolean(error) } = {}) {
    refreshCooldowns.delete(id);
    while (refreshCooldowns.size >= MAX_COOLDOWN_ENTRIES) {
        refreshCooldowns.delete(refreshCooldowns.keys().next().value);
    }
    refreshCooldowns.set(id, { until: Date.now() + ms, error, isFailure });
}

// Fetches authoritative character summary (Name, World, Avatar) from the Lodestone via the proxy
async function fetchCharacterFromLodestone(id, { fresh = false } = {}) {
    const params = fresh ? { summary: '1', refresh: '1' } : { summary: '1' };
    const data = await fetchProxyJson(`/character/${id}`, {
        params,
        timeoutMs: 30000
    });

    const name = String(data?.Name || '').trim();
    const world = String(data?.World || '').trim();
    if (!name) {
        throw new Error('Lodestone response did not include a character name');
    }

    return {
        name,
        server: world,
        portrait: sanitizeImageUrl(data?.Avatar),
        ...Character.characterIndexFields(name, world)
    };
}

function toLookupError(error, { manual = false } = {}) {
    if (error.status === 404) {
        return new CharacterLookupError('Character not found on the Lodestone.', 404);
    }
    if (error.code === 'LODESTONE_BLOCKED') {
        const retryAfterSeconds = getBlockRemainingSeconds() || error.retryAfterSeconds || 0;
        return new CharacterLookupError(
            formatBlockedMessage(manual ? 'character updates' : 'character lookups', retryAfterSeconds),
            503,
            'LODESTONE_BLOCKED',
            retryAfterSeconds || null
        );
    }
    if (manual && (error.status === 429 || error.status === 503)) {
        return new CharacterLookupError('Character updates are busy right now. Please try again shortly.', 503);
    }
    return new CharacterLookupError(
        manual
            ? 'Could not update this character right now. Please try again later.'
            : 'Could not verify this character right now. Please try again later.',
        502
    );
}

async function refreshCharacter(id, existing, { fresh = false, throwOnError = false } = {}) {
    try {
        const details = await fetchCharacterFromLodestone(id, { fresh });
        refreshCooldowns.delete(id);
        return await Character.findByIdAndUpdate(id, details, { returnDocument: 'after', upsert: true });
    } catch (error) {
        const lookupError = toLookupError(error, { manual: throwOnError });
        if (error.status !== 404) {
            logger.error('character_lookup_failed', {
                characterId: id,
                code: error.code || undefined,
                error: error.message
            });
        }
        if (existing) {
            setCooldown(id, REFRESH_FAILURE_COOLDOWN_MS, lookupError, { isFailure: true });
            if (throwOnError) {
                throw lookupError;
            }
            // Stale data is better than failing when the Lodestone is unavailable
            return existing;
        }
        const missingCooldownMs = error.status === 404 ? MISSING_NOT_FOUND_COOLDOWN_MS : MISSING_LOOKUP_COOLDOWN_MS;
        setCooldown(id, missingCooldownMs, lookupError, { isFailure: true });
        throw lookupError;
    }
}

function startRefresh(id, existing, opts) {
    let pending = inFlightLookups.get(id);
    if (!pending) {
        pending = refreshCharacter(id, existing, opts).finally(() => inFlightLookups.delete(id));
        inFlightLookups.set(id, pending);
    }
    return pending;
}

/**
 * Refreshes an already-stored character from the Lodestone when a user clicks "Update".
 * Enforces a per-character cooldown (backed by both MongoDB `updatedAt` and in-memory state)
 * so spam-clicking never sends repeat Lodestone requests.
 * Returns null if the character is not stored (never scrapes unknown IDs).
 */
async function manualRefreshCharacter(id) {
    const existing = await Character.findById(id);
    if (!existing) return null;

    const now = Date.now();
    if (existing.updatedAt) {
        const elapsed = now - new Date(existing.updatedAt).getTime();
        if (elapsed >= 0 && elapsed < MANUAL_REFRESH_COOLDOWN_MS) {
            return {
                character: existing,
                refreshed: false,
                retryAfterSeconds: Math.max(1, Math.ceil((MANUAL_REFRESH_COOLDOWN_MS - elapsed) / 1000))
            };
        }
    }

    const cooldown = getCooldown(id);
    if (cooldown) {
        if (cooldown.isFailure) {
            throw (
                cooldown.error ||
                new CharacterLookupError('Could not update this character recently. Please try again later.', 503)
            );
        }
        return {
            character: existing,
            refreshed: false,
            retryAfterSeconds: Math.max(1, Math.ceil((cooldown.until - now) / 1000))
        };
    }

    const hadInFlight = inFlightLookups.has(id);
    const updated = await startRefresh(id, existing, { fresh: true, throwOnError: true });
    if (hadInFlight) {
        // An existing background refresh may have swallowed an upstream error and recorded a failure cooldown
        const postCooldown = getCooldown(id);
        if (postCooldown?.isFailure) {
            throw (
                postCooldown.error ||
                new CharacterLookupError('Could not update this character right now. Please try again later.', 503)
            );
        }
    }

    setCooldown(id, MANUAL_REFRESH_COOLDOWN_MS, null, { isFailure: false });
    return {
        character: updated,
        refreshed: true,
        retryAfterSeconds: Math.ceil(MANUAL_REFRESH_COOLDOWN_MS / 1000)
    };
}

/**
 * Returns the stored character, refreshing it from the Lodestone when missing or stale.
 * Concurrent refreshes for the same ID share one upstream request, and failed refreshes
 * back off so a Lodestone outage doesn't turn every request into an upstream call.
 * Character details always come from the Lodestone, never from the client.
 *
 * With `{ background: true }`, a stale stored character is returned immediately and refreshed
 * in the background (used by public, unauthenticated lookups).
 */
async function ensureCharacter(id, existingDoc, { background = false } = {}) {
    const existing = existingDoc !== undefined ? existingDoc : await Character.findById(id);
    const isFresh = existing?.updatedAt && Date.now() - new Date(existing.updatedAt).getTime() < CHARACTER_REFRESH_MS;
    if (existing && isFresh) {
        return existing;
    }

    const cooldown = getCooldown(id);
    if (cooldown) {
        if (existing) return existing;
        if (cooldown.error) throw cooldown.error;
    }

    const pending = startRefresh(id, existing);
    if (existing && background) {
        pending.catch(() => {});
        return existing;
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

    const ops = [];
    for (const item of results) {
        const rawId = item?.ID ?? item?.id;
        const name = String(item?.Name ?? item?.name ?? '').trim();
        if (!isValidCharacterId(rawId) || !name) continue;

        const id = String(rawId).trim();
        const server = String(item?.World ?? item?.server ?? '').trim();
        const portrait = sanitizeImageUrl(String(item?.Avatar ?? item?.portrait ?? ''));

        ops.push({
            updateOne: {
                filter: { _id: id },
                update: {
                    $set: {
                        name,
                        server,
                        portrait,
                        ...Character.characterIndexFields(name, server)
                    }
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
        logger.error('bulk_upsert_characters_failed', { error: error.message });
        return 0;
    }
}

/**
 * Paginates across stale cached characters older than maxAgeMs in `{ updatedAt: 1, _id: 1 }` order
 * and deletes only those with zero reviews, re-checking `updatedAt < cutoff` on delete to avoid
 * racing with refreshes. Persists its cursor across scheduled runs so reviewed stale characters
 * never starve unreviewed ones later in the collection.
 */
async function pruneUnreviewedCharacters(maxAgeMs = UNREVIEWED_CHARACTER_MAX_AGE_MS) {
    if (mongoose.connection.readyState !== 1) return 0;

    const cutoff = new Date(Date.now() - maxAgeMs);
    let totalDeleted = 0;

    for (let batch = 0; batch < PRUNE_MAX_BATCHES_PER_RUN; batch++) {
        const filter = pruneCursor
            ? {
                  updatedAt: { $gte: pruneCursor.updatedAt, $lt: cutoff },
                  $or: [
                      { updatedAt: { $gt: pruneCursor.updatedAt } },
                      { updatedAt: pruneCursor.updatedAt, _id: { $gt: pruneCursor.id } }
                  ]
              }
            : { updatedAt: { $lt: cutoff } };

        const staleDocs = await Character.find(filter, '_id updatedAt')
            .sort({ updatedAt: 1, _id: 1 })
            .limit(PRUNE_BATCH_SIZE)
            .lean();
        if (staleDocs.length === 0) {
            pruneCursor = null;
            break;
        }

        const lastDoc = staleDocs[staleDocs.length - 1];
        pruneCursor = lastDoc.updatedAt ? { updatedAt: new Date(lastDoc.updatedAt), id: lastDoc._id } : null;

        const staleIds = staleDocs.map((doc) => doc._id);
        const reviewedIds = new Set(await Review.distinct('character_id', { character_id: { $in: staleIds } }));
        const unreviewedIds = staleIds.filter((id) => !reviewedIds.has(id));
        if (unreviewedIds.length > 0) {
            const result = await Character.deleteMany({
                _id: { $in: unreviewedIds },
                updatedAt: { $lt: cutoff }
            });
            totalDeleted += result.deletedCount || 0;
        }

        if (staleDocs.length < PRUNE_BATCH_SIZE) {
            pruneCursor = null;
            break;
        }
    }

    return totalDeleted;
}

function startCharacterPruner() {
    // Off by default: stored characters power database-first search, and each is tiny.
    // Opt back in with ENABLE_CHARACTER_PRUNING=true.
    if (
        String(process.env.ENABLE_CHARACTER_PRUNING || '')
            .trim()
            .toLowerCase() !== 'true'
    ) {
        return () => {};
    }

    const run = () => {
        pruneUnreviewedCharacters().catch((err) => {
            logger.error('prune_unreviewed_characters_failed', { error: err.message });
        });
    };
    const initialTimer = setTimeout(run, PRUNE_INITIAL_DELAY_MS);
    if (typeof initialTimer.unref === 'function') initialTimer.unref();

    const intervalTimer = setInterval(run, PRUNE_INTERVAL_MS);
    if (typeof intervalTimer.unref === 'function') intervalTimer.unref();

    return () => {
        clearTimeout(initialTimer);
        clearInterval(intervalTimer);
    };
}

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LOCAL_SEARCH_PAGE_SIZE = 50;
const LOCAL_SEARCH_MAX_PAGES = 20;

/**
 * Looks up a character by ID for the "Search by ID" flow:
 * 1. Returns stored MongoDB character immediately (0 Lodestone requests, never calls beforeLodestone).
 * 2. Honors negative-cache cooldowns for recently failed/missing IDs.
 * 3. Only on an uncached DB miss, invokes optional beforeLodestone() (for miss-only rate limits)
 *    and fetches from the Lodestone, storing the character in MongoDB if found.
 */
async function lookupCharacterById(id, { beforeLodestone } = {}) {
    const existing = await Character.findById(id);
    if (existing) {
        return existing;
    }

    const cooldown = getCooldown(id);
    if (cooldown?.error) {
        throw cooldown.error;
    }

    if (!inFlightLookups.has(id) && typeof beforeLodestone === 'function') {
        const allowed = await beforeLodestone();
        if (!allowed) return null;
    }

    return startRefresh(id, null);
}

/**
 * Looks up a character by exact full name on a specific world. FFXIV names are unique per world,
 * so a stored match is a complete search answer. Returns null when not stored or the DB is unavailable.
 */
async function findStoredExactCharacter(firstName, lastName, world) {
    if (mongoose.connection.readyState !== 1) return null;
    const first = String(firstName || '')
        .trim()
        .toLowerCase();
    const last = String(lastName || '')
        .trim()
        .toLowerCase();
    const serverLower = String(world || '')
        .trim()
        .toLowerCase();
    if (!first || !last || !serverLower) return null;
    try {
        return await Character.findOne(
            { serverLower, firstLower: first, lastLower: last },
            '_id name server portrait updatedAt'
        ).lean();
    } catch (error) {
        logger.error('stored_character_lookup_failed', { error: error.message });
        return null;
    }
}

/**
 * Searches already-stored characters in MongoDB using B-tree indexed prefix fields
 * (`firstLower`, `lastLower`, `serverLower`) with pagination. Zero Lodestone requests.
 * Returns null if the database is unavailable or the query is unusable.
 */
async function searchStoredCharacters(characterName, worldName, page = 1, pageSize = LOCAL_SEARCH_PAGE_SIZE) {
    if (mongoose.connection.readyState !== 1) return null;
    const cleaned = String(characterName || '')
        .replace(/"/g, ' ')
        .trim();
    const parts = cleaned
        .split(/\s+/)
        .filter(Boolean)
        .map((p) => p.toLowerCase());
    if (parts.length === 0 || parts.length > 2) return null;

    const filter =
        parts.length === 1
            ? { firstLower: new RegExp(`^${escapeRegex(parts[0])}`) }
            : { firstLower: parts[0], lastLower: new RegExp(`^${escapeRegex(parts[1])}`) };

    if (worldName) {
        const lowerWorld = String(worldName).trim().toLowerCase();
        if (lowerWorld.startsWith('_dc_')) {
            const dcWorlds = DATA_CENTER_WORLDS.get(lowerWorld.slice(4));
            if (dcWorlds && dcWorlds.length > 0) {
                filter.serverLower = { $in: dcWorlds };
            }
        } else {
            filter.serverLower = lowerWorld;
        }
    }

    const safePage = Math.max(1, Math.min(LOCAL_SEARCH_MAX_PAGES, Number(page) || 1));
    const skip = (safePage - 1) * pageSize;

    try {
        const [docs, totalCount] = await Promise.all([
            Character.find(filter, '_id name server portrait updatedAt')
                .sort({ firstLower: 1, lastLower: 1, _id: 1 })
                .skip(skip)
                .limit(pageSize)
                .lean(),
            Character.countDocuments(filter)
        ]);
        const totalPages = Math.min(LOCAL_SEARCH_MAX_PAGES, Math.max(1, Math.ceil(totalCount / pageSize)));
        return {
            results: docs.map((d) => ({
                ID: d._id,
                Name: d.name,
                World: d.server || worldName || 'Unknown Server',
                Avatar: d.portrait || '',
                ...(d.updatedAt ? { updatedAt: d.updatedAt } : {})
            })),
            page: safePage,
            totalPages,
            paginated: true,
            source: 'local'
        };
    } catch (error) {
        logger.error('stored_character_search_failed', { error: error.message });
        return null;
    }
}

module.exports = {
    MANUAL_REFRESH_COOLDOWN_MS,
    ensureCharacter,
    manualRefreshCharacter,
    lookupCharacterById,
    findStoredExactCharacter,
    searchStoredCharacters,
    upsertSearchCharacters,
    pruneUnreviewedCharacters,
    startCharacterPruner,
    sanitizeImageUrl,
    clearCharacterCooldowns: () => refreshCooldowns.clear(),
    resetPruneCursor: () => {
        pruneCursor = null;
    },
    CharacterLookupError
};
