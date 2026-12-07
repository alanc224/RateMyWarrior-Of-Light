const mongoose = require('mongoose');
const { getAuth, clerkClient } = require('@clerk/express');
const UserModel = require('../models/users');

// Short-lived in-memory caches so newly banned/deleted accounts lose access immediately
// and verified active/staff accounts don't hit Clerk redundantly on back-to-back requests.
const BAN_CACHE_TTL_MS = 15 * 60 * 1000;
const ACTIVE_CACHE_TTL_MS = 60 * 1000;
const ROLE_CACHE_TTL_MS = 10 * 1000;
const MAX_CACHE_ENTRIES = 2000;
const recentlyBannedUsers = new Map();
const recentlyActiveUsers = new Map();
const roleCache = new Map();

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

const invalidateRoleCache = (userId) => {
    if (!userId) return;
    roleCache.delete(userId);
};

const markUserBanned = (userId) => {
    if (!userId) return;
    recentlyActiveUsers.delete(userId);
    roleCache.delete(userId);
    setBounded(recentlyBannedUsers, userId, Date.now() + BAN_CACHE_TTL_MS);
};

const markUserUnbanned = (userId) => {
    if (!userId) return;
    recentlyBannedUsers.delete(userId);
    recentlyActiveUsers.delete(userId);
    roleCache.delete(userId);
};

const clearAuthCaches = () => {
    recentlyBannedUsers.clear();
    recentlyActiveUsers.clear();
    roleCache.clear();
};

const isRecentlyBanned = (userId) => isCached(recentlyBannedUsers, userId);

async function persistBanStatus(userId, banned) {
    if (mongoose.connection.readyState !== 1) return;
    try {
        await UserModel.updateOne({ clerkId: userId }, { $set: { banned } });
    } catch (error) {
        console.error('Failed to persist ban status:', error.message);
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

    try {
        if (mongoose.connection.readyState === 1) {
            const localUser = await UserModel.findOne({ clerkId: userId }, 'banned').lean();
            if (localUser?.banned) {
                markUserBanned(userId);
                return res.status(403).json({ error: 'Your account has been suspended.' });
            }
        }

        const user = await clerkClient.users.getUser(userId);
        if (user.banned) {
            markUserBanned(userId);
            await persistBanStatus(userId, true);
            return res.status(403).json({ error: 'Your account has been suspended.' });
        }

        setBounded(recentlyActiveUsers, userId, Date.now() + ACTIVE_CACHE_TTL_MS);
        req.userId = userId;
        next();
    } catch (error) {
        console.error('Account status verification failed:', error.message);
        res.status(503).json({ error: 'Could not verify account status. Please try again.' });
    }
};

/**
 * Allows only users whose Clerk role is in `roles`.
 * Uses a brief 10s cache invalidated immediately on ban/unban/role-change/webhook updates
 * so staff dashboards don't spam Clerk on rapid clicks while demotions & bans apply fast.
 */
const requireRole = (...roles) => async (req, res, next) => {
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

    try {
        const user = await clerkClient.users.getUser(userId);
        const role = user.publicMetadata?.role || 'user';
        if (user.banned) {
            markUserBanned(userId);
            await persistBanStatus(userId, true);
            return res.status(403).json({ error: 'Your account has been suspended.' });
        }
        setBounded(roleCache, userId, { role, expiresAt: Date.now() + ROLE_CACHE_TTL_MS });
        if (!roles.includes(role)) {
            return res.status(403).json({ error: 'Access denied: insufficient permissions.' });
        }
        req.userId = userId;
        req.userRole = role;
        next();
    } catch (error) {
        console.error('Role lookup failed:', error.message);
        res.status(500).json({ error: 'Could not verify permissions.' });
    }
};

module.exports = {
    requireSignedIn,
    requireRole,
    markUserBanned,
    markUserUnbanned,
    invalidateRoleCache,
    clearAuthCaches,
    isRecentlyBanned
};
