const crypto = require('crypto');

// SALT is read lazily so dotenv has always been loaded before the first hash is computed
const getSalt = () => {
    const salt = process.env.SALT;
    if (!salt) {
        throw new Error('SALT environment variable is not set');
    }
    return salt;
};

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// Identifies a user across all of their reviews (used for "my reviews" and account deletion)
const globalUserHash = (userId) => sha256(`${userId}_${getSalt()}`);

// Identifies one user's review of one character (enforces one review per character, proves ownership)
const characterUserHash = (userId, characterId) =>
    sha256(`${userId}_${String(characterId).trim()}_${getSalt()}`);

// Identifies one user's vote on one review, so stored votes can't be linked to an account or to each other
const voteHash = (userId, reviewId) => sha256(`vote_${userId}_${String(reviewId)}_${getSalt()}`);

module.exports = { globalUserHash, characterUserHash, voteHash };
