const mongoose = require('mongoose');
const ReviewModel = require('../models/reviews');
const ReportModel = require('../models/report');
const UserModel = require('../models/users');
const UserVoteModel = require('../models/userVote');
const { allGlobalUserHashes, allVoteHashes } = require('../utils/hashing');

const CLEANUP_DEDUP_TTL_MS = 5 * 60 * 1000;
const recentlyCleanedUsers = new Map();
const inFlightCleanups = new Map();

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

// Deletes reviews along with every report and vote-index entry that points at them
async function deleteReviewsByIds(reviewIds) {
    if (!reviewIds.length) return;
    await ReportModel.deleteMany({ reviewId: { $in: reviewIds } });
    if (mongoose.connection.readyState === 1) {
        await UserVoteModel.deleteMany({ reviewId: { $in: reviewIds } });
    }
    await ReviewModel.deleteMany({ _id: { $in: reviewIds } });
}

async function deleteAllReviewsForUser(userId) {
    const reviews = await ReviewModel.find({ global_user_hash: { $in: allGlobalUserHashes(userId) } }, '_id').lean();
    const ids = reviews.map((r) => r._id);
    await deleteReviewsByIds(ids);
    return ids.length;
}

function buildVoteRemovalOp(reviewId, hashes) {
    return {
        updateOne: {
            filter: { _id: reviewId },
            update: [
                {
                    $set: {
                        upvotedBy: {
                            $filter: {
                                input: { $ifNull: ['$upvotedBy', []] },
                                cond: { $not: { $in: ['$$this', hashes] } }
                            }
                        },
                        downvotedBy: {
                            $filter: {
                                input: { $ifNull: ['$downvotedBy', []] },
                                cond: { $not: { $in: ['$$this', hashes] } }
                            }
                        }
                    }
                },
                {
                    $set: {
                        voteCount: { $add: [{ $size: '$upvotedBy' }, { $size: '$downvotedBy' }] }
                    }
                }
            ]
        }
    };
}

/**
 * Legacy O(N) sweep for votes cast before the `UserVote` index existed.
 * Uses the partial `voteCount > 0` index and skips reviews already handled by the O(K) path.
 */
async function removeLegacyVotesForUser(userId, alreadyHandledIds = new Set()) {
    const cursor = ReviewModel.find({ voteCount: { $gt: 0 } }, '_id upvotedBy downvotedBy')
        .lean()
        .batchSize(500)
        .cursor();

    let ops = [];
    let removed = 0;
    for await (const review of cursor) {
        if (alreadyHandledIds.has(String(review._id))) continue;
        const hashes = allVoteHashes(userId, review._id);
        const up = Array.isArray(review.upvotedBy) ? review.upvotedBy : [];
        const down = Array.isArray(review.downvotedBy) ? review.downvotedBy : [];

        if (hashes.some((h) => up.includes(h) || down.includes(h))) {
            ops.push(buildVoteRemovalOp(review._id, hashes));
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

/**
 * Removes every vote a user cast in O(K) using the `UserVote` index (K = votes cast by this user).
 * Schedules a non-blocking background sweep for any pre-index legacy votes unless
 * `SKIP_LEGACY_VOTE_SCAN=true`.
 */
async function removeAllVotesForUser(userId) {
    const voterHashes = allGlobalUserHashes(userId);
    const indexedVotes = await UserVoteModel.find({ voterHash: { $in: voterHashes } }, 'reviewId').lean();

    const handledIds = new Set();
    let ops = [];
    for (const v of indexedVotes) {
        const key = String(v.reviewId);
        if (handledIds.has(key)) continue;
        handledIds.add(key);
        ops.push(buildVoteRemovalOp(v.reviewId, allVoteHashes(userId, v.reviewId)));
        if (ops.length >= 500) {
            await ReviewModel.bulkWrite(ops, { ordered: false });
            ops = [];
        }
    }
    if (ops.length) await ReviewModel.bulkWrite(ops, { ordered: false });
    if (indexedVotes.length > 0) {
        await UserVoteModel.deleteMany({ voterHash: { $in: voterHashes } });
    }

    const skipLegacy =
        String(process.env.SKIP_LEGACY_VOTE_SCAN || '')
            .trim()
            .toLowerCase() === 'true';
    if (!skipLegacy && mongoose.connection.readyState === 1) {
        setImmediate(() => {
            removeLegacyVotesForUser(userId, handledIds).catch((err) => {
                console.error('Background legacy vote sweep failed:', err.message);
            });
        });
    }

    return handledIds.size;
}

// Everything to clean up when an account is deleted.
// Coalesces concurrent calls and deduplicates back-to-back calls (e.g., admin DELETE + Clerk user.deleted webhook).
async function removeAllActivityForUser(userId) {
    if (wasRecentlyCleaned(userId)) {
        return { reviewsDeleted: 0, votesRemoved: 0, skipped: true };
    }
    if (inFlightCleanups.has(userId)) {
        await inFlightCleanups.get(userId);
        return { reviewsDeleted: 0, votesRemoved: 0, skipped: true };
    }

    const work = (async () => {
        const reviewsDeleted = await deleteAllReviewsForUser(userId);
        const votesRemoved = await removeAllVotesForUser(userId);
        markCleaned(userId);
        return { reviewsDeleted, votesRemoved, skipped: false };
    })().finally(() => inFlightCleanups.delete(userId));

    inFlightCleanups.set(userId, work);
    return work;
}

/**
 * Strict DB-level anonymity: users never store `globalUserHash` in MongoDB, and reports never
 * persist the review author's username. For moderation, author usernames are resolved in memory
 * with the server's SALT, so a database dump alone can never link reviews to user accounts.
 *
 * The hash -> { clerkId, username } index is built with one scan of the users collection and kept
 * up to date by the Clerk webhooks; it is rebuilt when stale or when an unknown hash is requested
 * (at most once per USERNAME_INDEX_MIN_REBUILD_MS).
 */
const USERNAME_INDEX_TTL_MS = 30 * 60 * 1000;
const USERNAME_INDEX_MIN_REBUILD_MS = 60 * 1000;
let usernameIndex = new Map();
let usernameIndexBuiltAt = 0;
let usernameIndexBuild = null;

async function rebuildUsernameIndex() {
    if (usernameIndexBuild) return usernameIndexBuild;
    usernameIndexBuild = (async () => {
        const next = new Map();
        const cursor = UserModel.find({}, 'clerkId username').lean().batchSize(500).cursor();
        for await (const u of cursor) {
            for (const h of allGlobalUserHashes(u.clerkId)) {
                next.set(h, { clerkId: u.clerkId, username: u.username });
            }
        }
        usernameIndex = next;
        usernameIndexBuiltAt = Date.now();
    })().finally(() => {
        usernameIndexBuild = null;
    });
    return usernameIndexBuild;
}

async function getUsernamesByGlobalHashes(hashes) {
    const wanted = [...new Set(hashes.filter(Boolean))];
    const age = Date.now() - usernameIndexBuiltAt;
    const hasMissing = wanted.some((h) => !usernameIndex.has(h));
    if (age > USERNAME_INDEX_TTL_MS || (hasMissing && age > USERNAME_INDEX_MIN_REBUILD_MS)) {
        await rebuildUsernameIndex();
    }
    const result = new Map();
    for (const h of wanted) {
        const entry = usernameIndex.get(h);
        if (entry) result.set(h, entry.username);
    }
    return result;
}

async function findUsernameByGlobalHash(hash) {
    const names = await getUsernamesByGlobalHashes([hash]);
    return names.get(hash) || null;
}

// Keeps the in-memory index in sync with webhook/moderation updates
function noteUsername(clerkId, username) {
    if (!clerkId || !username) return;
    for (const h of allGlobalUserHashes(clerkId)) {
        usernameIndex.set(h, { clerkId, username });
    }
}

function forgetUsername(clerkId) {
    if (!clerkId) return;
    for (const h of allGlobalUserHashes(clerkId)) {
        usernameIndex.delete(h);
    }
}

function clearUsernameIndex() {
    usernameIndex = new Map();
    usernameIndexBuiltAt = 0;
}

module.exports = {
    deleteReviewsByIds,
    removeAllActivityForUser,
    removeAllVotesForUser,
    removeLegacyVotesForUser,
    findUsernameByGlobalHash,
    getUsernamesByGlobalHashes,
    noteUsername,
    forgetUsername,
    clearUsernameIndex
};
