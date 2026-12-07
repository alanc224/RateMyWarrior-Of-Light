const ReviewModel = require('../models/reviews');
const ReportModel = require('../models/report');
const UserModel = require('../models/users');
const { globalUserHash, voteHash } = require('../utils/hashing');

const CLEANUP_DEDUP_TTL_MS = 5 * 60 * 1000;
const recentlyCleanedUsers = new Map();

function wasRecentlyCleaned(userId) {
    const expiresAt = recentlyCleanedUsers.get(userId);
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) {
        recentlyCleanedUsers.delete(userId);
        return false;
    }
    return true;
}

function markCleaned(userId) {
    const now = Date.now();
    for (const [key, exp] of recentlyCleanedUsers.entries()) {
        if (now > exp) recentlyCleanedUsers.delete(key);
    }
    recentlyCleanedUsers.set(userId, now + CLEANUP_DEDUP_TTL_MS);
}

// Deletes reviews along with every report that points at them
async function deleteReviewsByIds(reviewIds) {
    if (!reviewIds.length) return;
    await ReportModel.deleteMany({ reviewId: { $in: reviewIds } });
    await ReviewModel.deleteMany({ _id: { $in: reviewIds } });
}

async function deleteAllReviewsForUser(userId) {
    const reviews = await ReviewModel.find({ global_user_hash: globalUserHash(userId) }, '_id').lean();
    const ids = reviews.map(r => r._id);
    await deleteReviewsByIds(ids);
    return ids.length;
}

/**
 * Removes every vote a user cast while preserving strict DB-level anonymity.
 * Uses the partial index on `voteCount > 0` (with fallback for legacy docs lacking `voteCount`)
 * so unvoted reviews are skipped, and keeps `voteCount` synchronized on update.
 */
async function removeAllVotesForUser(userId) {
    const cursor = ReviewModel.find(
        {
            $or: [
                { voteCount: { $gt: 0 } },
                {
                    voteCount: { $exists: false },
                    $or: [{ 'upvotedBy.0': { $exists: true } }, { 'downvotedBy.0': { $exists: true } }]
                }
            ]
        },
        '_id upvotedBy downvotedBy'
    ).lean().batchSize(500).cursor();

    let ops = [];
    let removed = 0;
    for await (const review of cursor) {
        const hash = voteHash(userId, review._id);
        const up = Array.isArray(review.upvotedBy) ? review.upvotedBy : [];
        const down = Array.isArray(review.downvotedBy) ? review.downvotedBy : [];
        const inUp = up.includes(hash);
        const inDown = down.includes(hash);

        if (inUp || inDown) {
            const nextVoteCount = Math.max(0, up.length + down.length - (inUp ? 1 : 0) - (inDown ? 1 : 0));
            ops.push({
                updateOne: {
                    filter: { _id: review._id },
                    update: {
                        $pull: { upvotedBy: hash, downvotedBy: hash },
                        $set: { voteCount: nextVoteCount }
                    }
                }
            });
            removed++;
        }
        if (ops.length >= 500) {
            await ReviewModel.bulkWrite(ops, { ordered: false });
            ops = [];
        }
    }
    if (ops.length) await ReviewModel.bulkWrite(ops, { ordered: false });
    return removed;
}

// Everything to clean up when an account is deleted.
// Deduplicates back-to-back calls (e.g., admin DELETE followed immediately by Clerk's user.deleted webhook).
async function removeAllActivityForUser(userId) {
    if (wasRecentlyCleaned(userId)) {
        return { reviewsDeleted: 0, votesRemoved: 0, skipped: true };
    }
    const reviewsDeleted = await deleteAllReviewsForUser(userId);
    const votesRemoved = await removeAllVotesForUser(userId);
    markCleaned(userId);
    return { reviewsDeleted, votesRemoved, skipped: false };
}

/**
 * Strict DB-level anonymity: users never store `globalUserHash` in MongoDB.
 * During moderation reports, author usernames are resolved in-memory using the server's SALT
 * so a database dump alone can never link reviews to user accounts.
 */
async function findUsernameByGlobalHash(hash) {
    const cursor = UserModel.find({}, 'clerkId username').lean().batchSize(500).cursor();
    for await (const u of cursor) {
        if (globalUserHash(u.clerkId) === hash) {
            return u.username;
        }
    }
    return null;
}

module.exports = {
    deleteReviewsByIds,
    removeAllActivityForUser,
    findUsernameByGlobalHash
};
