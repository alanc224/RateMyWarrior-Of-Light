const crypto = require('crypto');

const LEGACY_HASH_VERSION = 1;
const CURRENT_HASH_VERSION = 2;

const isLegacyHashEnabled = () =>
    String(process.env.ALLOW_LEGACY_HASHES || 'true')
        .trim()
        .toLowerCase() !== 'false';

// SALT is read lazily so dotenv has always been loaded before the first hash is computed.
// For v2 -> v2 key rotation, move the old key to SALT_V2_PREV and put the new key in SALT (or SALT_V2).
// For legacy v1 SHA-256 compatibility, set SALT_V1=<old_v1_salt> while ALLOW_LEGACY_HASHES !== 'false'.
const getSaltV2 = () => {
    const salt = process.env.SALT_V2 || process.env.SALT;
    if (!salt) {
        throw new Error('SALT environment variable is not set');
    }
    return salt;
};

const getSaltV2Prev = () => {
    const prev = process.env.SALT_V2_PREV;
    if (!prev) return null;
    try {
        if (prev === getSaltV2()) return null;
    } catch {
        // Primary salt missing; getSaltV2() will throw when computing current hashes
    }
    return prev;
};

const hasPrevSaltV2 = () => Boolean(getSaltV2Prev());

const getSaltV1 = () => process.env.SALT_V1 || process.env.SALT || null;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// Domain-separated HMAC-SHA256 with a self-describing version prefix (`v2:`)
const hmacV2WithSalt = (salt, context, ...parts) => {
    const mac = crypto
        .createHmac('sha256', salt)
        .update([context, ...parts.map(String)].join('\0'))
        .digest('hex');
    return `v2:${mac}`;
};

const hmacV2 = (context, ...parts) => hmacV2WithSalt(getSaltV2(), context, ...parts);

const safeHashEqual = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

// --- Current v2 (HMAC-SHA256) ---

// Identifies a user across all of their reviews (used for "my reviews" and account deletion)
const globalUserHash = (userId) => hmacV2('v2:global', userId);

// Identifies one user's review of one character (enforces one review per character, proves ownership)
const characterUserHash = (userId, characterId) => hmacV2('v2:character', userId, String(characterId).trim());

// Identifies one user's vote on one review, so stored votes can't be linked to an account or to each other
const voteHash = (userId, reviewId) => hmacV2('v2:vote', userId, String(reviewId));

// --- Previous v2 (HMAC-SHA256 with SALT_V2_PREV) for zero-downtime v2 -> v2 key rotation ---

const prevGlobalUserHash = (userId) => {
    const salt = getSaltV2Prev();
    return salt ? hmacV2WithSalt(salt, 'v2:global', userId) : null;
};

const prevCharacterUserHash = (userId, characterId) => {
    const salt = getSaltV2Prev();
    return salt ? hmacV2WithSalt(salt, 'v2:character', userId, String(characterId).trim()) : null;
};

const prevVoteHash = (userId, reviewId) => {
    const salt = getSaltV2Prev();
    return salt ? hmacV2WithSalt(salt, 'v2:vote', userId, String(reviewId)) : null;
};

// --- Legacy v1 (SHA-256) for zero-downtime dual-read & migration ---

const legacyGlobalUserHash = (userId) => {
    const salt = getSaltV1();
    if (!salt) throw new Error('SALT (or SALT_V1) environment variable is not set');
    return sha256(`${userId}_${salt}`);
};

const legacyCharacterUserHash = (userId, characterId) => {
    const salt = getSaltV1();
    if (!salt) throw new Error('SALT (or SALT_V1) environment variable is not set');
    return sha256(`${userId}_${String(characterId).trim()}_${salt}`);
};

const legacyVoteHash = (userId, reviewId) => {
    const salt = getSaltV1();
    if (!salt) throw new Error('SALT (or SALT_V1) environment variable is not set');
    return sha256(`vote_${userId}_${String(reviewId)}_${salt}`);
};

// --- Dual/multi-read helpers ---

const allGlobalUserHashes = (userId) => {
    const hashes = [globalUserHash(userId)];
    const prev = prevGlobalUserHash(userId);
    if (prev && !hashes.includes(prev)) hashes.push(prev);
    if (isLegacyHashEnabled() && getSaltV1()) {
        hashes.push(legacyGlobalUserHash(userId));
    }
    return hashes;
};

const allCharacterUserHashes = (userId, characterId) => {
    const hashes = [characterUserHash(userId, characterId)];
    const prev = prevCharacterUserHash(userId, characterId);
    if (prev && !hashes.includes(prev)) hashes.push(prev);
    if (isLegacyHashEnabled() && getSaltV1()) {
        hashes.push(legacyCharacterUserHash(userId, characterId));
    }
    return hashes;
};

const allVoteHashes = (userId, reviewId) => {
    const hashes = [voteHash(userId, reviewId)];
    const prev = prevVoteHash(userId, reviewId);
    if (prev && !hashes.includes(prev)) hashes.push(prev);
    if (isLegacyHashEnabled() && getSaltV1()) {
        hashes.push(legacyVoteHash(userId, reviewId));
    }
    return hashes;
};

const isReviewOwner = (review, userId) => {
    if (!review || !userId) return false;
    return allCharacterUserHashes(userId, review.character_id).some((candidate) =>
        safeHashEqual(review.hash_user, candidate)
    );
};

const isV2Hash = (value) => typeof value === 'string' && value.startsWith('v2:');

module.exports = {
    LEGACY_HASH_VERSION,
    CURRENT_HASH_VERSION,
    isLegacyHashEnabled,
    hasPrevSaltV2,
    globalUserHash,
    characterUserHash,
    voteHash,
    prevGlobalUserHash,
    prevCharacterUserHash,
    prevVoteHash,
    legacyGlobalUserHash,
    legacyCharacterUserHash,
    legacyVoteHash,
    allGlobalUserHashes,
    allCharacterUserHashes,
    allVoteHashes,
    isReviewOwner,
    isV2Hash
};
