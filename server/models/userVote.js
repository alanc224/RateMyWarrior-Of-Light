const mongoose = require('mongoose');

// Lookup index linking an anonymous voter's globalUserHash to the reviews they voted on,
// turning account-deletion vote cleanup from an O(N) collection scan into O(K) indexed lookups.
// Uses the same salted globalUserHash model as Review (never stores raw Clerk IDs).
const userVoteSchema = new mongoose.Schema(
    {
        voterHash: { type: String, required: true },
        reviewId: { type: mongoose.Schema.Types.ObjectId, required: true }
    },
    { versionKey: false }
);

userVoteSchema.index({ voterHash: 1, reviewId: 1 }, { unique: true });
userVoteSchema.index({ reviewId: 1 });

module.exports = mongoose.model('UserVote', userVoteSchema);
