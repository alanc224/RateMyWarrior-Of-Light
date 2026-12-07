const express = require('express');
const router = express.Router();
const ReviewModel = require('../models/reviews');
const { getAuth } = require('@clerk/express');
const { requireSignedIn } = require('../middleware/auth');
const { writeLimiter, voteLimiter } = require('../middleware/rateLimits');
const { globalUserHash, characterUserHash, voteHash } = require('../utils/hashing');
const { parseReviewFields, isValidCharacterId, isValidObjectId } = require('../utils/validation');
const { ensureCharacter } = require('../services/characters');
const { deleteReviewsByIds } = require('../services/reviews');

// Shapes a review for API responses. Never exposes hashes or vote lists.
const toPublicReview = (review, userId) => {
    const upvotedBy = Array.isArray(review.upvotedBy) ? review.upvotedBy : [];
    const downvotedBy = Array.isArray(review.downvotedBy) ? review.downvotedBy : [];

    let isOwner = false;
    let userVote = null;
    if (userId) {
        isOwner = review.hash_user === characterUserHash(userId, review.character_id);
        const myVote = voteHash(userId, review._id);
        if (upvotedBy.includes(myVote)) userVote = 'up';
        else if (downvotedBy.includes(myVote)) userVote = 'down';
    }

    return {
        id: review._id.toString(),
        character_id: review.character_id,
        character_name: review.character_name,
        server: review.server,
        rating: review.rating,
        comment: review.comment,
        date: review.date ? new Date(review.date).toISOString() : null,
        playAgain: review.playAgain,
        recommend: review.recommend,
        contentType: review.contentType,
        isOwner,
        upvotes: upvotedBy.length,
        downvotes: downvotedBy.length,
        userVote
    };
};

// Loads a review the signed-in user owns, or sends the right error response and returns null
async function loadOwnedReview(req, res) {
    const { reviewId } = req.params;
    if (!isValidObjectId(reviewId)) {
        res.status(404).json({ error: 'Review not found.' });
        return null;
    }

    const review = await ReviewModel.findById(reviewId);
    if (!review) {
        res.status(404).json({ error: 'Review not found.' });
        return null;
    }

    if (review.hash_user !== characterUserHash(req.userId, review.character_id)) {
        res.status(403).json({ error: 'You can only change your own reviews.' });
        return null;
    }
    return review;
}

// The signed-in user's own reviews (profile page)
router.get('/user', requireSignedIn, async (req, res) => {
    const reviews = await ReviewModel.find({ global_user_hash: globalUserHash(req.userId) })
        .sort({ _id: -1 })
        .lean();
    res.json(reviews.map(r => toPublicReview(r, req.userId)));
});

// The signed-in user's own review for a single character (DB-only, used to recover edit mode on refresh)
router.get('/:characterId/mine', requireSignedIn, async (req, res) => {
    const { characterId } = req.params;
    if (!isValidCharacterId(characterId)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }
    const cleanCharacterId = characterId.trim();
    const review = await ReviewModel.findOne({
        hash_user: characterUserHash(req.userId, cleanCharacterId)
    }).lean();
    res.json({ review: review ? toPublicReview(review, req.userId) : null });
});

// All reviews for a character (public; ownership and votes are filled in when signed in)
router.get('/:characterId/reviews', async (req, res) => {
    const { characterId } = req.params;
    if (!isValidCharacterId(characterId)) {
        return res.status(400).json({ error: 'Invalid character ID.' });
    }
    const cleanCharacterId = characterId.trim();
    const { userId } = getAuth(req);
    const reviews = await ReviewModel.find({ character_id: cleanCharacterId }).sort({ date: -1 }).lean();
    res.json({ reviews: reviews.map(r => toPublicReview(r, userId)) });
});

router.post('/', requireSignedIn, writeLimiter, async (req, res) => {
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

    if (await ReviewModel.exists({ hash_user: hashUser })) {
        return res.status(409).json({ error: 'You have already reviewed this character.' });
    }

    // Name and world come from the Lodestone, not from the request
    const character = await ensureCharacter(cleanCharacterId);

    try {
        await ReviewModel.create({
            hash_user: hashUser,
            global_user_hash: globalUserHash(req.userId),
            character_id: cleanCharacterId,
            character_name: character.name,
            server: character.server || character.world || 'Unknown',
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

router.put('/:reviewId', requireSignedIn, writeLimiter, async (req, res) => {
    const parsed = parseReviewFields(req.body);
    if (parsed.error) {
        return res.status(400).json({ error: parsed.error });
    }

    const review = await loadOwnedReview(req, res);
    if (!review) return;

    Object.assign(review, parsed.value, { date: new Date() });
    await review.save();
    res.json({ message: 'Review updated successfully.' });
});

router.delete('/:reviewId', requireSignedIn, writeLimiter, async (req, res) => {
    const review = await loadOwnedReview(req, res);
    if (!review) return;

    await deleteReviewsByIds([review._id]);
    res.json({ message: 'Review deleted.' });
});

router.patch('/:reviewId/vote', requireSignedIn, voteLimiter, async (req, res) => {
    const { reviewId } = req.params;
    const { voteType } = req.body || {};

    if (!isValidObjectId(reviewId)) {
        return res.status(404).json({ error: 'Review not found.' });
    }
    if (voteType !== 'up' && voteType !== 'down' && voteType !== null) {
        return res.status(400).json({ error: 'voteType must be "up", "down" or null.' });
    }

    const review = await ReviewModel.findById(reviewId);
    if (!review) {
        return res.status(404).json({ error: 'Review not found.' });
    }

    if (review.hash_user === characterUserHash(req.userId, review.character_id)) {
        return res.status(403).json({ error: 'You cannot vote on your own review.' });
    }

    const myVote = voteHash(req.userId, review._id);
    const nextUp = voteType === 'up'
        ? { $setUnion: [{ $ifNull: ['$upvotedBy', []] }, [myVote]] }
        : { $filter: { input: { $ifNull: ['$upvotedBy', []] }, cond: { $ne: ['$$this', myVote] } } };
    const nextDown = voteType === 'down'
        ? { $setUnion: [{ $ifNull: ['$downvotedBy', []] }, [myVote]] }
        : { $filter: { input: { $ifNull: ['$downvotedBy', []] }, cond: { $ne: ['$$this', myVote] } } };

    const updated = await ReviewModel.findByIdAndUpdate(
        reviewId,
        [
            { $set: { upvotedBy: nextUp, downvotedBy: nextDown } },
            { $set: { voteCount: { $add: [{ $size: '$upvotedBy' }, { $size: '$downvotedBy' }] } } }
        ],
        { new: true, updatePipeline: true }
    );
    if (!updated) {
        return res.status(404).json({ error: 'Review not found.' });
    }
    res.json({
        message: 'Vote updated.',
        upvotes: updated.upvotedBy.length,
        downvotes: updated.downvotedBy.length,
        userVote: voteType
    });
});

module.exports = router;
