const express = require('express');
const router = express.Router();
const { Webhook } = require('svix');
const { clerkClient } = require('@clerk/express');
const UserModel = require('../models/users');
const BlockedEmail = require('../models/blockedEmail');
const { removeAllActivityForUser } = require('../services/reviews');
const { usernameFor } = require('../services/clerk');
const { markUserBanned, markUserUnbanned, invalidateRoleCache } = require('../middleware/auth');

const emailsFor = (data) => (data.email_addresses || [])
    .map(e => e.email_address?.toLowerCase().trim())
    .filter(Boolean);

const hasBlockedEmail = async (data) => {
    const emails = emailsFor(data);
    if (emails.length === 0) return false;
    return Boolean(await BlockedEmail.exists({ email: { $in: emails } }));
};

// Must be mounted before express.json() so the raw body is available for signature verification
router.post('/', express.raw({ type: 'application/json' }), async (req, res) => {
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
                    // Terminated accounts may not re-register; the resulting user.deleted event cleans up
                    markUserBanned(data.id);
                    await clerkClient.users.deleteUser(data.id);
                    return res.json({ success: true, message: 'Blocked email; account removed.' });
                }
                await UserModel.findOneAndUpdate(
                    { clerkId: data.id },
                    {
                        $setOnInsert: { clerkId: data.id, username: usernameFor(data) }
                    },
                    { upsert: true }
                );
                break;

            case 'user.updated': {
                const blockedEmailFound = !data.banned && await hasBlockedEmail(data);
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
                // A blocked email added to an existing account gets the account banned
                invalidateRoleCache(data.id);
                if (blockedEmailFound) {
                    markUserBanned(data.id);
                    await clerkClient.users.banUser(data.id);
                } else if (data.banned) {
                    markUserBanned(data.id);
                } else {
                    markUserUnbanned(data.id);
                }
                break;
            }

            case 'user.deleted':
                markUserBanned(data.id);
                await removeAllActivityForUser(data.id);
                await UserModel.findOneAndDelete({ clerkId: data.id });
                break;

            default:
                break;
        }
    } catch (error) {
        console.error(`Webhook ${evt.type} handling failed:`, error.message);
        // A 500 makes svix retry the event later
        return res.status(500).json({ error: 'Webhook processing failed.' });
    }

    res.json({ success: true, message: 'Webhook processed.' });
});

module.exports = router;
