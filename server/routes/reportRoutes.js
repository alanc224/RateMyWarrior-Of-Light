const express = require('express');
const router = express.Router();
const { clerkClient } = require('@clerk/express');
const Report = require('../models/report');
const ReviewModel = require('../models/reviews');
const { requireSignedIn, markUserBanned } = require('../middleware/auth');
const { reportLimiter } = require('../middleware/rateLimits');
const { isValidObjectId, REPORT_REASONS } = require('../utils/validation');
const { characterUserHash } = require('../utils/hashing');
const { findUsernameByGlobalHash } = require('../services/reviews');
const { usernameFor } = require('../services/clerk');

router.post('/', requireSignedIn, reportLimiter, async (req, res) => {
    const { reviewId, reason } = req.body || {};

    if (!isValidObjectId(reviewId)) {
        return res.status(400).json({ error: 'Invalid review ID.' });
    }
    if (!REPORT_REASONS.includes(reason)) {
        return res.status(400).json({ error: `Reason must be one of: ${REPORT_REASONS.join(', ')}.` });
    }

    const originalReview = await ReviewModel.findById(reviewId);
    if (!originalReview) {
        return res.status(404).json({ error: 'Review not found.' });
    }

    if (originalReview.hash_user === characterUserHash(req.userId, originalReview.character_id)) {
        return res.status(403).json({ error: 'You cannot report your own review.' });
    }

    const reporterUser = await clerkClient.users.getUser(req.userId);
    if (reporterUser.banned) {
        markUserBanned(req.userId);
        return res.status(403).json({ error: 'Banned accounts cannot submit reports.' });
    }
    // Never fall back to email address; moderators are not permitted to view user emails
    const reporterUsername = usernameFor(reporterUser);

    const reviewOwnerUsername = await findUsernameByGlobalHash(originalReview.global_user_hash)
        || 'Unknown author';

    try {
        await Report.create({
            reviewId,
            reason,
            characterName: originalReview.character_name,
            server: originalReview.server,
            reviewContent: originalReview.comment,
            reviewOwnerUsername,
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
