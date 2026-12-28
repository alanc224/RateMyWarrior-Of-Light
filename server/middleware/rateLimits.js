const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { MongoRateLimitStore } = require('./mongoRateLimitStore');

const MINUTE = 60 * 1000;

function getRateLimitStoreMode() {
    return String(process.env.RATE_LIMIT_STORE || 'memory')
        .trim()
        .toLowerCase() === 'mongo'
        ? 'mongo'
        : 'memory';
}

// Uses Express's resolved req.ip (governed by TRUST_PROXY); never trusts spoofable CDN headers.
const clientIpKey = (req) => {
    const rawIp = req.ip || '127.0.0.1';
    return typeof ipKeyGenerator === 'function' ? ipKeyGenerator(rawIp) : rawIp;
};

const createLimiter = (prefix, limit, windowMs, message, options = {}) => {
    const store = getRateLimitStoreMode() === 'mongo' ? new MongoRateLimitStore(prefix) : undefined;
    return rateLimit({
        windowMs,
        limit,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        keyGenerator: clientIpKey,
        message: { error: message },
        ...(store ? { store } : {}),
        ...options
    });
};

const hasWorld = (req) => typeof req.query.world === 'string' && req.query.world.trim() !== '';

module.exports = {
    // Safety net for every /api route
    apiLimiter: createLimiter('api', 300, MINUTE, 'Too many requests. Please slow down.'),

    // Caps incoming Clerk/Svix webhook floods before raw body parsing and HMAC verification
    webhookLimiter: createLimiter('webhook', 120, MINUTE, 'Too many webhook requests.'),

    // Protects the Lodestone scraper proxy from search floods
    searchLimiter: createLimiter('search', 30, MINUTE, 'Too many search requests. Please try again later.'),

    // Worldless searches can hit 2 Lodestone queries on fallback and trigger wider upserts
    worldlessSearchLimiter: createLimiter(
        'worldless',
        5,
        MINUTE,
        'Too many searches without a world selected. Pick a world or try again in a minute.',
        { skip: hasWorld }
    ),

    writeLimiter: createLimiter('write', 20, MINUTE, 'Too many changes. Please try again later.'),
    voteLimiter: createLimiter('vote', 60, MINUTE, 'Too many votes. Please slow down.'),
    reportLimiter: createLimiter('report', 10, 15 * MINUTE, 'Too many reports. Please try again later.'),
    syncLimiter: createLimiter('sync', 30, MINUTE, 'Too many requests. Please try again later.'),
    suggestLimiter: createLimiter('suggest', 120, MINUTE, 'Too many autocomplete requests. Please slow down.'),
    bulkRatingsLimiter: createLimiter('bulkRatings', 60, MINUTE, 'Too many requests. Please try again later.'),
    // Public character lookups can trigger background Lodestone refreshes for stale characters
    characterLookupLimiter: createLimiter(
        'characterLookup',
        60,
        MINUTE,
        'Too many character lookups. Please slow down.'
    ),
    // Caps manual "Update" button clicks per IP across characters (per-character cooldown also applies)
    characterRefreshLimiter: createLimiter(
        'characterRefresh',
        5,
        5 * MINUTE,
        'Too many character update requests. Please try again in a few minutes.'
    ),
    clientIpKey,
    getRateLimitStoreMode
};
