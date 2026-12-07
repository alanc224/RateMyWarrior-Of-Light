const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const MINUTE = 60 * 1000;

// Uses Express's resolved req.ip (governed by TRUST_PROXY); never trusts spoofable CDN headers.
const clientIpKey = (req) => {
    const rawIp = req.ip || '127.0.0.1';
    return typeof ipKeyGenerator === 'function' ? ipKeyGenerator(rawIp) : rawIp;
};

const createLimiter = (limit, windowMs, message, options = {}) => rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: clientIpKey,
    message: { error: message },
    ...options
});

const hasWorld = (req) => typeof req.query.world === 'string' && req.query.world.trim() !== '';

module.exports = {
    // Safety net for every /api route
    apiLimiter: createLimiter(300, MINUTE, 'Too many requests. Please slow down.'),

    // Each search can fan out to several Lodestone page requests
    searchLimiter: createLimiter(30, MINUTE, 'Too many search requests. Please try again later.'),

    // Searches without a world fetch the most pages, so they get a much tighter budget
    worldlessSearchLimiter: createLimiter(
        5,
        MINUTE,
        'Too many searches without a world selected. Pick a world or try again in a minute.',
        { skip: hasWorld }
    ),

    writeLimiter: createLimiter(20, MINUTE, 'Too many changes. Please try again later.'),
    voteLimiter: createLimiter(60, MINUTE, 'Too many votes. Please slow down.'),
    reportLimiter: createLimiter(10, 15 * MINUTE, 'Too many reports. Please try again later.'),
    syncLimiter: createLimiter(30, MINUTE, 'Too many requests. Please try again later.'),
    suggestLimiter: createLimiter(120, MINUTE, 'Too many autocomplete requests. Please slow down.'),
    bulkRatingsLimiter: createLimiter(60, MINUTE, 'Too many requests. Please try again later.'),
    clientIpKey
};
