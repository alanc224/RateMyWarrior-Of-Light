const mongoose = require('mongoose');
const { getAuth, clerkClient } = require('@clerk/express');
const UserModel = require('../models/users');
const { logger } = require('../utils/logger');

// Short-lived in-memory caches so newly banned/deleted accounts lose access immediately
// and verified active/staff accounts don't hit Clerk redundantly on back-to-back requests.
const BAN_CACHE_TTL_MS = 15 * 60 * 1000;
const DELETED_CACHE_TTL_MS = 60 * 60 * 1000;
const ACTIVE_CACHE_TTL_MS = 60 * 1000;
const ROLE_CACHE_TTL_MS = 10 * 1000;
const MAX_CACHE_ENTRIES = 2000;
const recentlyBannedUsers = new Map();
const recentlyActiveUsers = new Map();
const roleCache = new Map();
const roleEpochs = new Map();
const inFlightUserLookups = new Map();
// Recently deleted accounts, so late/out-of-order webhooks don't resurrect them
const recentlyDeletedUsers = new Map();

const setBounded = (map, key, value) => {
    map.delete(key);
    while (map.size >= MAX_CACHE_ENTRIES) {
        map.delete(map.keys().next().value);
    }
    map.set(key, value);
};

const isCached = (map, key) => {
    const expiresAt = map.get(key);
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) {
        map.delete(key);
        return false;
    }
    return true;
};

const getCachedRole = (userId) => {
    const entry = roleCache.get(userId);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        roleCache.delete(userId);
        return null;
    }
    return entry.role;
};

const bumpRoleEpoch = (userId) => {
    const next = (roleEpochs.get(userId) || 0) + 1;
    setBounded(roleEpochs, userId, next);
};

const invalidateRoleCache = (userId) => {
    if (!userId) return;
    roleCache.delete(userId);
    bumpRoleEpoch(userId);
};

const markUserBanned = (userId) => {
    if (!userId) return;
    recentlyActiveUsers.delete(userId);
    roleCache.delete(userId);
    bumpRoleEpoch(userId);
    setBounded(recentlyBannedUsers, userId, Date.now() + BAN_CACHE_TTL_MS);
};

const markUserUnbanned = (userId) => {
    if (!userId) return;
    recentlyBannedUsers.delete(userId);
    recentlyActiveUsers.delete(userId);
    roleCache.delete(userId);
    bumpRoleEpoch(userId);
};

const markUserDeleted = (userId) => {
    if (!userId) return;
    markUserBanned(userId);
    setBounded(recentlyDeletedUsers, userId, Date.now() + DELETED_CACHE_TTL_MS);
};

const isRecentlyDeleted = (userId) => isCached(recentlyDeletedUsers, userId);

const clearAuthCaches = () => {
    recentlyBannedUsers.clear();
    recentlyDeletedUsers.clear();
    recentlyActiveUsers.clear();
    roleCache.clear();
    roleEpochs.clear();
    inFlightUserLookups.clear();
};

const isRecentlyBanned = (userId) => isCached(recentlyBannedUsers, userId);

function isClerkNotFound(error) {
    return error?.status === 404 || (error?.clerkError === true && error?.errors?.[0]?.code === 'resource_not_found');
}

// Coalesces parallel Clerk user lookups for the same userId (e.g., mod/admin dashboard initial load)
async function getClerkUserCoalesced(userId) {
    let pending = inFlightUserLookups.get(userId);
    if (!pending) {
        pending = clerkClient.users.getUser(userId).finally(() => inFlightUserLookups.delete(userId));
        inFlightUserLookups.set(userId, pending);
    }
    return pending;
}

async function persistBanStatus(userId, banned) {
    if (mongoose.connection.readyState !== 1) return;
    try {
        await UserModel.updateOne({ clerkId: userId }, { $set: { banned } });
    } catch (error) {
        logger.error('persist_ban_status_failed', { error: error.message });
    }
}

// Rejects requests without a verified Clerk session with a JSON 401 (instead of Clerk's redirect),
// and blocks banned accounts using in-memory cache, persisted MongoDB state, and periodic live Clerk checks.
const requireSignedIn = async (req, res, next) => {
    const auth = getAuth(req);
    const userId = auth?.userId;
    if (!userId) {
        return res.status(401).json({ error: 'You must be signed in to do that.' });
    }
    if (auth.sessionClaims?.banned === true || isRecentlyBanned(userId)) {
        return res.status(403).json({ error: 'Your account has been suspended.' });
    }

    if (isCached(recentlyActiveUsers, userId)) {
        req.userId = userId;
        return next();
    }

    const epochBefore = roleEpochs.get(userId) || 0;
    try {
        if (mongoose.connection.readyState === 1) {
            const localUser = await UserModel.findOne({ clerkId: userId }, 'banned').lean();
            if (localUser?.banned) {
                markUserBanned(userId);
                return res.status(403).json({ error: 'Your account has been suspended.' });
            }
        }

        const user = await getClerkUserCoalesced(userId);
        if (user.banned || isRecentlyBanned(userId)) {
            markUserBanned(userId);
            if (user.banned) await persistBanStatus(userId, true);
            return res.status(403).json({ error: 'Your account has been suspended.' });
        }

        // Only populate active cache if no concurrent ban/delete/unban occurred mid-lookup
        if ((roleEpochs.get(userId) || 0) === epochBefore) {
            setBounded(recentlyActiveUsers, userId, Date.now() + ACTIVE_CACHE_TTL_MS);
        }
        req.userId = userId;
        next();
    } catch (error) {
        if (isClerkNotFound(error)) {
            markUserBanned(userId);
            return res.status(401).json({ error: 'Your account is no longer active.' });
        }
        logger.error('account_status_verification_failed', { error: error.message });
        res.status(503).json({ error: 'Could not verify account status. Please try again.' });
    }
};

/**
 * Allows only users whose Clerk role is in `roles`.
 * Uses a brief 10s cache with an invalidation epoch so concurrent demotions cannot be overwritten
 * by an in-flight lookup, while avoiding redundant Clerk calls on back-to-back staff actions.
 */
const requireRole =
    (...roles) =>
    async (req, res, next) => {
        const auth = getAuth(req);
        const userId = auth?.userId;
        if (!userId) {
            return res.status(401).json({ error: 'You must be signed in to do that.' });
        }
        if (auth.sessionClaims?.banned === true || isRecentlyBanned(userId)) {
            return res.status(403).json({ error: 'Your account has been suspended.' });
        }

        const cachedRole = getCachedRole(userId);
        if (cachedRole) {
            if (!roles.includes(cachedRole)) {
                return res.status(403).json({ error: 'Access denied: insufficient permissions.' });
            }
            req.userId = userId;
            req.userRole = cachedRole;
            return next();
        }

        const epochBefore = roleEpochs.get(userId) || 0;
        try {
            const user = await getClerkUserCoalesced(userId);
            const role = user.publicMetadata?.role || 'user';
            if (user.banned) {
                markUserBanned(userId);
                await persistBanStatus(userId, true);
                return res.status(403).json({ error: 'Your account has been suspended.' });
            }
            // Only populate cache if no invalidation/demotion occurred while lookup was in flight
            if ((roleEpochs.get(userId) || 0) === epochBefore) {
                setBounded(roleCache, userId, { role, expiresAt: Date.now() + ROLE_CACHE_TTL_MS });
            }
            if (!roles.includes(role)) {
                return res.status(403).json({ error: 'Access denied: insufficient permissions.' });
            }
            req.userId = userId;
            req.userRole = role;
            next();
        } catch (error) {
            if (isClerkNotFound(error)) {
                markUserBanned(userId);
                return res.status(401).json({ error: 'Your account is no longer active.' });
            }
            logger.error('role_lookup_failed', { error: error.message });
            res.status(503).json({ error: 'Could not verify permissions. Please try again.' });
        }
    };

module.exports = {
    requireSignedIn,
    requireRole,
    markUserBanned,
    markUserUnbanned,
    markUserDeleted,
    isRecentlyDeleted,
    invalidateRoleCache,
    clearAuthCaches,
    isRecentlyBanned,
    isClerkNotFound,
    getClerkUserCoalesced,
    persistBanStatus
};
