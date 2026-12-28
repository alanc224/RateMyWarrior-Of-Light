const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const ReviewModel = require('../models/reviews');
const UserVoteModel = require('../models/userVote');
const { getAuth } = require('@clerk/express');
const { requireSignedIn } = require('../middleware/auth');
const { writeLimiter, voteLimiter } = require('../middleware/rateLimits');
const {
    CURRENT_HASH_VERSION,
    globalUserHash,
    characterUserHash,
    voteHash,
    allGlobalUserHashes,
    allCharacterUserHashes,
    allVoteHashes,
    isReviewOwner,
    isV2Hash
} = require('../utils/hashing');
const { parseReviewFields, isValidCharacterId, isValidObjectId } = require('../utils/validation');
const { ensureCharacter } = require('../services/characters');
const { deleteReviewsByIds } = require('../services/reviews');
const { logger } = require('../utils/logger');

const DEFAULT_REVIEWS_LIMIT = 10;
const DEFAULT_USER_REVIEWS_LIMIT = 20;
const MAX_REVIEWS_LIMIT = 50;

const PUBLIC_REVIEW_PROJECTION_STAGE = {
    character_id: 1,
    character_name: 1,
    server: 1,
    rating: 1,
    comment: 1,
    date: 1,
    editedAt: 1,
    playAgain: 1,
    recommend: 1,
    contentType: 1,
    hash_user: 1,
    upvotes: { $size: { $ifNull: ['$upvotedBy', []] } },
    downvotes: { $size: { $ifNull: ['$downvotedBy', []] } }
};

const isDbActive = () => mongoose.connection.readyState === 1 || mongoose.connection.readyState === 2;

function parseLimit(raw, fallback) {
    if (raw === undefined) return fallback;
    const n = Number.parseInt(String(raw), 10);
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.min(n, MAX_REVIEWS_LIMIT);
}

// Encodes/decodes deterministic (date, _id) keyset cursors for character reviews
function encodeReviewCursor(review) {
    const ms = new Date(review.date).getTime();
    return `${ms}_${String(review._id)}`;
}

function decodeReviewCursor(raw) {
    if (typeof raw !== 'string') return null;
    const match = /^(\d{1,15})_([a-f0-9]{24})$/i.exec(raw.trim());
    if (!match) return null;
    const ms = Number(match[1]);
    if (!Number.isFinite(ms)) return null;
    return { date: new Date(ms), id: new mongoose.Types.ObjectId(match[2]) };
}

// Aggregates rating stats across ALL reviews for a character so paginated pages still have full totals
async function getCharacterReviewStats(characterId) {
    const [row] = await ReviewModel.aggregate([
        { $match: { character_id: characterId } },
        {
            $group: {
                _id: null,
                totalReviews: { $sum: 1 },
                totalScore: { $sum: '$rating' },
                playAgainCount: { $sum: { $cond: ['$playAgain', 1, 0] } },
                recommendCount: { $sum: { $cond: ['$recommend', 1, 0] } },
                r5: { $sum: { $cond: [{ $eq: ['$rating', 5] }, 1, 0] } },
                r4: { $sum: { $cond: [{ $eq: ['$rating', 4] }, 1, 0] } },
                r3: { $sum: { $cond: [{ $eq: ['$rating', 3] }, 1, 0] } },
                r2: { $sum: { $cond: [{ $eq: ['$rating', 2] }, 1, 0] } },
                r1: { $sum: { $cond: [{ $eq: ['$rating', 1] }, 1, 0] } }
            }
        }
    ]);

    if (!row || !row.totalReviews) {
        return {
            totalReviews: 0,
            roundedAverage: 0,
            dynamicRatings: [0, 0, 0, 0, 0],
            playAgainPercent: 0,
            recommendPercent: 0
        };
    }

    const total = row.totalReviews;
    return {
        totalReviews: total,
        roundedAverage: Math.round((row.totalScore / total) * 10) / 10,
        dynamicRatings: [row.r5 || 0, row.r4 || 0, row.r3 || 0, row.r2 || 0, row.r1 || 0],
        playAgainPercent: Math.round((row.playAgainCount / total) * 100),
        recommendPercent: Math.round((row.recommendCount / total) * 100)
    };
}

// Shapes a review for API responses. Never exposes hashes or vote lists.
// Accepts either full vote arrays or precomputed `upvotes`/`downvotes` counts (with `knownVote`).
const toPublicReview = (review, userId, knownVote) => {
    const upvotedBy = Array.isArray(review.upvotedBy) ? review.upvotedBy : [];
    const downvotedBy = Array.isArray(review.downvotedBy) ? review.downvotedBy : [];

    let isOwner = false;
    let userVote = null;
    if (userId) {
        isOwner = isReviewOwner(review, userId);
        if (knownVote !== undefined) {
            userVote = knownVote;
        } else {
            const myVotes = allVoteHashes(userId, review._id);
            if (myVotes.some((h) => upvotedBy.includes(h))) userVote = 'up';
            else if (myVotes.some((h) => downvotedBy.includes(h))) userVote = 'down';
        }
    }

    return {
        id: review._id.toString(),
        character_id: review.character_id,
        character_name: review.character_name,
        server: review.server,
        rating: review.rating,
        comment: review.comment,
        date: review.date ? new Date(review.date).toISOString() : null,
        editedAt: review.editedAt ? new Date(review.editedAt).toISOString() : null,
        playAgain: review.playAgain,
        recommend: review.recommend,
        contentType: review.contentType,
        isOwner,
        upvotes: typeof review.upvotes === 'number' ? review.upvotes : upvotedBy.length,
        downvotes: typeof review.downvotes === 'number' ? review.downvotes : downvotedBy.length,
        userVote
    };
};

// Loads a review the signed-in user owns, or sends the right error response and returns null
async function loadOwnedReview(req, res, { lean = false, projection } = {}) {
    const { reviewId } = req.params;
    if (!isValidObjectId(reviewId)) {
        res.status(404).json({ error: 'Review not found.' });
        return null;
    }

    let query = ReviewModel.findById(reviewId, projection);
    if (lean) query = query.lean();
    const review = await query;
    if (!review) {
        res.status(404).json({ error: 'Review not found.' });
        return null;
    }

    if (!isReviewOwner(review, req.userId)) {
        res.status(403).json({ error: 'You can only change your own reviews.' });
        return null;
    }
    return review;
}

// The signed-in user's own reviews (profile page), cursor-paginated by _id desc
router.get('/user', requireSignedIn, async (req, res) => {
    const limit = parseLimit(req.query.limit, DEFAULT_USER_REVIEWS_LIMIT);
    const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : '';
    if (req.query.cursor !== undefined && rawCursor !== '' && !isValidObjectId(rawCursor)) {
        return res.status(400).json({ error: 'Invalid cursor.' });
    }

    const baseFilter = { global_user_hash: { $in: allGlobalUserHashes(req.userId) } };
    const pageFilter = rawCursor ? { ...baseFilter, _id: { $lt: new mongoose.Types.ObjectId(rawCursor) } } : baseFilter;

    const [rows, totalCount] = await Promise.all([
        ReviewModel.aggregate([
            { $match: pageFilter },
            { $sort: { _id: -1 } },
            { $limit: limit + 1 },
            { $project: PUBLIC_REVIEW_PROJECTION_STAGE }
        ]),
        rawCursor ? Promise.resolve(undefined) : ReviewModel.countDocuments(baseFilter)
    ]);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? String(pageRows[pageRows.length - 1]._id) : null;

    // Authors cannot vote on their own reviews, so knownVote is always null
    res.json({
        reviews: pageRows.map((r) => toPublicReview(r, req.userId, null)),
        ...(totalCount !== undefined ? { totalCount } : {}),
        nextCursor,
        hasMore
    });
});

// Character rating summary across all reviews (for clients that want stats independently)
router.get('/:characterId/stats', async (req, res) => {
    const { characterId } = req.params;
    if (!isValidCharacterId(characterId)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }
    const stats = await getCharacterReviewStats(characterId.trim());
    res.json(stats);
});

// The signed-in user's own review for a single character (DB-only, used to recover edit mode on refresh)
router.get('/:characterId/mine', requireSignedIn, async (req, res) => {
    const { characterId } = req.params;
    if (!isValidCharacterId(characterId)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }
    const cleanCharacterId = characterId.trim();
    const review = await ReviewModel.findOne(
        { hash_user: { $in: allCharacterUserHashes(req.userId, cleanCharacterId) } },
        PUBLIC_REVIEW_PROJECTION_STAGE
    ).lean();
    res.json({ review: review ? toPublicReview(review, req.userId, null) : null });
});

// Cursor-paginated reviews for a character (public; ownership and votes are filled in when signed in).
// Page 1 (no cursor) also includes aggregate stats and `hasOwnReview` in the same round-trip.
router.get('/:characterId/reviews', async (req, res) => {
    const { characterId } = req.params;
    if (!isValidCharacterId(characterId)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }
    const cleanCharacterId = characterId.trim();
    const limit = parseLimit(req.query.limit, DEFAULT_REVIEWS_LIMIT);

    let cursor = null;
    if (req.query.cursor !== undefined && String(req.query.cursor).trim() !== '') {
        cursor = decodeReviewCursor(String(req.query.cursor));
        if (!cursor) {
            return res.status(400).json({ error: 'Invalid cursor.' });
        }
    }

    const matchStage = cursor
        ? {
              character_id: cleanCharacterId,
              date: { $lte: cursor.date },
              $or: [{ date: { $lt: cursor.date } }, { date: cursor.date, _id: { $lt: cursor.id } }]
          }
        : { character_id: cleanCharacterId };

    const { userId } = getAuth(req);
    const isFirstPage = !cursor;

    const [rows, stats, ownExists] = await Promise.all([
        ReviewModel.aggregate([
            { $match: matchStage },
            { $sort: { date: -1, _id: -1 } },
            { $limit: limit + 1 },
            { $project: PUBLIC_REVIEW_PROJECTION_STAGE }
        ]),
        isFirstPage ? getCharacterReviewStats(cleanCharacterId) : Promise.resolve(undefined),
        isFirstPage && userId
            ? ReviewModel.exists({ hash_user: { $in: allCharacterUserHashes(userId, cleanCharacterId) } })
            : Promise.resolve(undefined)
    ]);

    const hasMore = rows.length > limit;
    const reviews = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? encodeReviewCursor(reviews[reviews.length - 1]) : null;

    const votes = new Map();
    if (userId && reviews.length > 0) {
        const pageIds = reviews.map((r) => r._id);
        const myHashes = reviews.flatMap((r) => allVoteHashes(userId, r._id));
        const voteRows = await ReviewModel.aggregate([
            { $match: { _id: { $in: pageIds } } },
            {
                $project: {
                    up: {
                        $gt: [{ $size: { $setIntersection: [{ $ifNull: ['$upvotedBy', []] }, myHashes] } }, 0]
                    },
                    down: {
                        $gt: [{ $size: { $setIntersection: [{ $ifNull: ['$downvotedBy', []] }, myHashes] } }, 0]
                    }
                }
            }
        ]);
        for (const row of voteRows) {
            if (row.up) votes.set(String(row._id), 'up');
            else if (row.down) votes.set(String(row._id), 'down');
        }
    }

    res.json({
        reviews: reviews.map((r) => toPublicReview(r, userId, userId ? votes.get(String(r._id)) || null : undefined)),
        nextCursor,
        hasMore,
        ...(stats ? { stats } : {}),
        ...(isFirstPage ? { hasOwnReview: Boolean(ownExists) } : {})
    });
});

router.post('/', writeLimiter, requireSignedIn, async (req, res) => {
    const { characterId } = req.body || {};
    if (!isValidCharacterId(characterId)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }

    const parsed = parseReviewFields(req.body);
    if (parsed.error) {
        return res.status(400).json({ error: parsed.error });
    }

    const cleanCharacterId = String(characterId).trim();
    const hashUser = characterUserHash(req.userId, cleanCharacterId);

    if (await ReviewModel.exists({ hash_user: { $in: allCharacterUserHashes(req.userId, cleanCharacterId) } })) {
        return res.status(409).json({ error: 'You have already reviewed this character.' });
    }

    // Name and world come from the Lodestone, not from the request. A stored copy is used as-is
    // (refreshed in the background if old) so submitting never waits on the Lodestone.
    const character = await ensureCharacter(cleanCharacterId, undefined, { background: true });

    try {
        await ReviewModel.create({
            hash_user: hashUser,
            global_user_hash: globalUserHash(req.userId),
            hashVersion: CURRENT_HASH_VERSION,
            character_id: cleanCharacterId,
            character_name: character.name,
            server: character.server || 'Unknown',
            ...parsed.value
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ error: 'You have already reviewed this character.' });
        }
        throw error;
    }
    res.status(201).json({ message: 'Review submitted successfully.' });
});

router.put('/:reviewId', writeLimiter, requireSignedIn, async (req, res) => {
    const parsed = parseReviewFields(req.body);
    if (parsed.error) {
        return res.status(400).json({ error: parsed.error });
    }

    const review = await loadOwnedReview(req, res, {
        projection:
            '_id character_id hash_user global_user_hash hashVersion rating comment playAgain recommend contentType date editedAt voteCount'
    });
    if (!review) return;

    // Lazily upgrade legacy v1 (or rotated SALT_V2_PREV) hashes to the current v2 HMAC-SHA256 on edit.
    // Check hash values directly because Mongoose's schema default hydrates missing hashVersion to 2.
    const currentCharHash = characterUserHash(req.userId, review.character_id);
    const currentGlobalHash = globalUserHash(req.userId);
    if (
        !isV2Hash(review.hash_user) ||
        !isV2Hash(review.global_user_hash) ||
        review.hash_user !== currentCharHash ||
        review.global_user_hash !== currentGlobalHash ||
        review.hashVersion !== CURRENT_HASH_VERSION
    ) {
        review.hash_user = currentCharHash;
        review.global_user_hash = currentGlobalHash;
        review.hashVersion = CURRENT_HASH_VERSION;
    }

    // Preserve original `date` so editing doesn't reorder the feed, track `editedAt`,
    // and reset votes so past votes on a rewritten review do not carry over.
    const editedAt = new Date();
    Object.assign(review, parsed.value, {
        editedAt,
        upvotedBy: [],
        downvotedBy: [],
        voteCount: 0
    });
    try {
        await review.save();
    } catch (error) {
        if (error?.name === 'DocumentNotFoundError') {
            return res.status(404).json({ error: 'Review not found.' });
        }
        throw error;
    }
    // Clear UserVote lookup entries alongside the vote reset
    if (isDbActive()) {
        await UserVoteModel.deleteMany({ reviewId: review._id }).catch((err) => {
            logger.warn('user_vote_reset_failed', { reviewId: String(review._id), error: err.message });
        });
    }
    res.json({ message: 'Review updated successfully.', editedAt: editedAt.toISOString() });
});

router.delete('/:reviewId', writeLimiter, requireSignedIn, async (req, res) => {
    const review = await loadOwnedReview(req, res, {
        lean: true,
        projection: '_id character_id hash_user'
    });
    if (!review) return;

    await deleteReviewsByIds([review._id]);
    res.json({ message: 'Review deleted.' });
});

router.patch('/:reviewId/vote', voteLimiter, requireSignedIn, async (req, res) => {
    const { reviewId } = req.params;
    const { voteType } = req.body || {};

    if (!isValidObjectId(reviewId)) {
        return res.status(404).json({ error: 'Review not found.' });
    }
    if (voteType !== 'up' && voteType !== 'down' && voteType !== null) {
        return res.status(400).json({ error: 'voteType must be "up", "down" or null.' });
    }

    const review = await ReviewModel.findById(reviewId, '_id character_id hash_user').lean();
    if (!review) {
        return res.status(404).json({ error: 'Review not found.' });
    }

    if (isReviewOwner(review, req.userId)) {
        return res.status(403).json({ error: 'You cannot vote on your own review.' });
    }

    // Always strip any legacy v1 + current v2 hashes before inserting the current v2 hash
    const myVote = voteHash(req.userId, review._id);
    const allMyVotes = allVoteHashes(req.userId, review._id);
    const stripMyVotes = (field) => ({
        $filter: {
            input: { $ifNull: [field, []] },
            cond: { $not: { $in: ['$$this', allMyVotes] } }
        }
    });

    const nextUp =
        voteType === 'up' ? { $setUnion: [stripMyVotes('$upvotedBy'), [myVote]] } : stripMyVotes('$upvotedBy');
    const nextDown =
        voteType === 'down' ? { $setUnion: [stripMyVotes('$downvotedBy'), [myVote]] } : stripMyVotes('$downvotedBy');

    const updated = await ReviewModel.findByIdAndUpdate(
        reviewId,
        [
            { $set: { upvotedBy: nextUp, downvotedBy: nextDown } },
            { $set: { voteCount: { $add: [{ $size: '$upvotedBy' }, { $size: '$downvotedBy' }] } } }
        ],
        { returnDocument: 'after', updatePipeline: true, projection: 'upvotedBy downvotedBy', lean: true }
    );
    if (!updated) {
        return res.status(404).json({ error: 'Review not found.' });
    }
    // Keep the O(K) UserVote index in sync so account deletion doesn't require scanning every review
    if (isDbActive()) {
        const voterHashes = allGlobalUserHashes(req.userId);
        if (voteType === null) {
            await UserVoteModel.deleteMany({ voterHash: { $in: voterHashes }, reviewId: review._id }).catch((err) => {
                logger.warn('user_vote_delete_failed', { reviewId: String(review._id), error: err.message });
            });
        } else {
            await UserVoteModel.updateOne(
                { voterHash: globalUserHash(req.userId), reviewId: review._id },
                { $setOnInsert: { voterHash: globalUserHash(req.userId), reviewId: review._id } },
                { upsert: true }
            ).catch((err) => {
                logger.warn('user_vote_upsert_failed', { reviewId: String(review._id), error: err.message });
            });
        }
    }
    res.json({
        message: 'Vote updated.',
        upvotes: updated.upvotedBy.length,
        downvotes: updated.downvotedBy.length,
        userVote: voteType
    });
});

module.exports = router;
