const mongoose = require('mongoose');
const { Schema } = mongoose;
const { CONTENT_TYPES, MAX_COMMENT_LENGTH } = require('../utils/validation');
const { CURRENT_HASH_VERSION } = require('../utils/hashing');

// Reviews never store who wrote them. Authorship and votes are kept only as salted hashes
// (see utils/hashing.js), so the database alone can't link a review or vote to an account.
const reviewSchema = new Schema({
    hash_user: { type: String, required: true, unique: true }, // author + character
    global_user_hash: { type: String, required: true }, // indexed via compound { global_user_hash, _id }
    hashVersion: { type: Number, default: CURRENT_HASH_VERSION },
    character_id: { type: String, required: true }, // indexed via compound { character_id, date }
    character_name: { type: String, required: true },
    server: { type: String, required: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, required: true, maxlength: MAX_COMMENT_LENGTH },
    date: { type: Date, default: Date.now, required: true },
    editedAt: { type: Date, default: null },
    playAgain: { type: Boolean, required: true },
    recommend: { type: Boolean, required: true },
    contentType: { type: String, required: true, default: 'Other', enum: CONTENT_TYPES },
    upvotedBy: { type: [String], default: [] }, // vote hashes
    downvotedBy: { type: [String], default: [] }, // vote hashes
    voteCount: { type: Number, default: 0 }
});

reviewSchema.index({ character_id: 1, date: -1, _id: -1 });
reviewSchema.index({ global_user_hash: 1, _id: -1 });
reviewSchema.index({ date: -1, _id: -1 });
// Partial index skips all unvoted reviews when cleaning up a deleted user's votes
reviewSchema.index({ voteCount: 1 }, { partialFilterExpression: { voteCount: { $gt: 0 } } });

module.exports = mongoose.model('Review', reviewSchema);
