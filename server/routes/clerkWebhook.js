const express = require('express');
const router = express.Router();
const { Webhook } = require('svix');
const { clerkClient } = require('@clerk/express');
const UserModel = require('../models/users');
const BlockedEmail = require('../models/blockedEmail');
const { removeAllActivityForUser, noteUsername, forgetUsername } = require('../services/reviews');
const { usernameFor } = require('../services/clerk');
const { emailLookupCandidates } = require('../utils/email');
const { logger } = require('../utils/logger');
const {
    markUserBanned,
    markUserUnbanned,
    markUserDeleted,
    isRecentlyDeleted,
    isClerkNotFound
} = require('../middleware/auth');

const emailCandidatesFor = (data) => [
    ...new Set((data.email_addresses || []).flatMap((e) => emailLookupCandidates(e.email_address)))
];

const hasBlockedEmail = async (data) => {
    const candidates = emailCandidatesFor(data);
    if (candidates.length === 0) return false;
    return Boolean(await BlockedEmail.exists({ email: { $in: candidates } }));
};

// Must be mounted before express.json() so the raw body is available for signature verification
router.post('/', express.raw({ type: 'application/json', limit: '64kb' }), async (req, res) => {
    const WEBHOOK_SECRET = process.env.CLERK_WEBHOOK_SECRET;
    if (!WEBHOOK_SECRET) {
        return res.status(500).json({ error: 'Webhook configuration missing on server.' });
    }

    const headers = {
        'svix-id': req.headers['svix-id'],
        'svix-timestamp': req.headers['svix-timestamp'],
        'svix-signature': req.headers['svix-signature']
    };
    if (!headers['svix-id'] || !headers['svix-timestamp'] || !headers['svix-signature']) {
        return res.status(400).json({ error: 'Missing required svix verification headers.' });
    }

    let evt;
    try {
        evt = new Webhook(WEBHOOK_SECRET).verify(req.body.toString(), headers);
    } catch {
        return res.status(400).json({ error: 'Invalid signature.' });
    }

    const data = evt.data;
    try {
        switch (evt.type) {
            case 'user.created':
                if (await hasBlockedEmail(data)) {
                    // Terminated accounts may not re-register; mark deleted so out-of-order user.updated cannot resurrect
                    markUserDeleted(data.id);
                    try {
                        await clerkClient.users.deleteUser(data.id);
                    } catch (err) {
                        if (!isClerkNotFound(err)) throw err;
                    }
                    return res.json({ success: true, message: 'Blocked email; account removed.' });
                }
                await UserModel.findOneAndUpdate(
                    { clerkId: data.id },
                    {
                        $setOnInsert: { clerkId: data.id, username: usernameFor(data) }
                    },
                    { upsert: true }
                );
                noteUsername(data.id, usernameFor(data));
                break;

            case 'user.updated': {
                // Svix may deliver events out of order; never resurrect an account that was just deleted
                if (isRecentlyDeleted(data.id)) {
                    break;
                }
                const blockedEmailFound = !data.banned && (await hasBlockedEmail(data));
                const isBanned = Boolean(data.banned) || blockedEmailFound;

                await UserModel.findOneAndUpdate(
                    { clerkId: data.id },
                    {
                        $set: {
                            username: usernameFor(data),
                            banned: isBanned
                        }
                    },
                    { upsert: true }
                );
                noteUsername(data.id, usernameFor(data));
                // A blocked email added to an existing account gets the account banned
                if (blockedEmailFound) {
                    markUserBanned(data.id);
                    try {
                        await clerkClient.users.banUser(data.id);
                    } catch (err) {
                        if (!isClerkNotFound(err)) throw err;
                    }
                } else if (data.banned) {
                    markUserBanned(data.id);
                } else {
                    markUserUnbanned(data.id);
                }
                break;
            }

            case 'user.deleted':
                markUserDeleted(data.id);
                await removeAllActivityForUser(data.id);
                await UserModel.findOneAndDelete({ clerkId: data.id });
                forgetUsername(data.id);
                break;

            default:
                break;
        }
    } catch (error) {
        logger.error('clerk_webhook_failed', { eventType: evt.type, error: error.message });
        // A 500 makes svix retry the event later
        return res.status(500).json({ error: 'Webhook processing failed.' });
    }

    res.json({ success: true, message: 'Webhook processed.' });
});

module.exports = router;
