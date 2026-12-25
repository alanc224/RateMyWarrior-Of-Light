const crypto = require('crypto');

const LEGACY_HASH_VERSION = 1;
const CURRENT_HASH_VERSION = 2;

const isLegacyHashEnabled = () =>
    String(process.env.ALLOW_LEGACY_HASHES || 'true')
        .trim()
        .toLowerCase() !== 'false';

// SALT is read lazily so dotenv has always been loaded before the first hash is computed.
// During a key rotation, set SALT_V1=<old> and SALT=<new> (or SALT_V2=<new>).
const getSaltV2 = () => {
    const salt = process.env.SALT_V2 || process.env.SALT;
    if (!salt) {
        throw new Error('SALT environment variable is not set');
    }
    return salt;
};

const getSaltV1 = () => process.env.SALT_V1 || process.env.SALT || null;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// Domain-separated HMAC-SHA256 with a self-describing version prefix (`v2:`)
const hmacV2 = (context, ...parts) => {
    const mac = crypto
        .createHmac('sha256', getSaltV2())
        .update([context, ...parts.map(String)].join('\0'))
        .digest('hex');
    return `v2:${mac}`;
};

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

// --- Dual-read helpers ---

const allGlobalUserHashes = (userId) => {
    const current = globalUserHash(userId);
    if (!isLegacyHashEnabled() || !getSaltV1()) return [current];
    return [current, legacyGlobalUserHash(userId)];
};

const allCharacterUserHashes = (userId, characterId) => {
    const current = characterUserHash(userId, characterId);
    if (!isLegacyHashEnabled() || !getSaltV1()) return [current];
    return [current, legacyCharacterUserHash(userId, characterId)];
};

const allVoteHashes = (userId, reviewId) => {
    const current = voteHash(userId, reviewId);
    if (!isLegacyHashEnabled() || !getSaltV1()) return [current];
    return [current, legacyVoteHash(userId, reviewId)];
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
    globalUserHash,
    characterUserHash,
    voteHash,
    legacyGlobalUserHash,
    legacyCharacterUserHash,
    legacyVoteHash,
    allGlobalUserHashes,
    allCharacterUserHashes,
    allVoteHashes,
    isReviewOwner,
    isV2Hash
};
