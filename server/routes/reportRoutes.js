const express = require('express');
const router = express.Router();
const Report = require('../models/report');
const ReviewModel = require('../models/reviews');
const {
    requireSignedIn,
    markUserBanned,
    persistBanStatus,
    getClerkUserCoalesced,
    isClerkNotFound
} = require('../middleware/auth');
const { reportLimiter } = require('../middleware/rateLimits');
const { isValidObjectId, REPORT_REASONS } = require('../utils/validation');
const { isReviewOwner } = require('../utils/hashing');
const { usernameFor } = require('../services/clerk');

router.post('/', reportLimiter, requireSignedIn, async (req, res) => {
    const { reviewId, reason } = req.body || {};

    if (!isValidObjectId(reviewId)) {
        return res.status(400).json({ error: 'Invalid review ID.' });
    }
    if (!REPORT_REASONS.includes(reason)) {
        return res.status(400).json({ error: `Reason must be one of: ${REPORT_REASONS.join(', ')}.` });
    }

    const originalReview = await ReviewModel.findById(
        reviewId,
        'hash_user character_id character_name server comment'
    ).lean();
    if (!originalReview) {
        return res.status(404).json({ error: 'Review not found.' });
    }

    if (isReviewOwner(originalReview, req.userId)) {
        return res.status(403).json({ error: 'You cannot report your own review.' });
    }

    // Fail fast on duplicates before making a Clerk lookup
    if (await Report.exists({ reviewId, reporterUserId: req.userId })) {
        return res.status(409).json({ error: 'You have already reported this review.' });
    }

    let reporterUser;
    try {
        reporterUser = await getClerkUserCoalesced(req.userId);
    } catch (error) {
        if (isClerkNotFound(error)) {
            markUserBanned(req.userId);
            return res.status(401).json({ error: 'Your account is no longer active.' });
        }
        throw error;
    }
    if (reporterUser.banned) {
        markUserBanned(req.userId);
        await persistBanStatus(req.userId, true);
        return res.status(403).json({ error: 'Banned accounts cannot submit reports.' });
    }
    // Never fall back to email address; moderators are not permitted to view user emails
    const reporterUsername = usernameFor(reporterUser);

    // The review author's username is intentionally NOT stored: it is resolved in memory when
    // moderators list reports, so a database dump cannot link reported reviews to accounts.
    try {
        await Report.create({
            reviewId,
            reason,
            characterName: originalReview.character_name,
            server: originalReview.server,
            reviewContent: originalReview.comment,
            reporterUserId: req.userId,
            reporterUsername,
            timestamp: new Date()
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ error: 'You have already reported this review.' });
        }
        throw error;
    }
    res.status(201).json({ message: 'Report submitted successfully.' });
});

module.exports = router;
