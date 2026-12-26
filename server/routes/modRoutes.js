const express = require('express');
const router = express.Router();
const { clerkClient } = require('@clerk/express');
const ReportModel = require('../models/report');
const ReviewModel = require('../models/reviews');
const BlockedEmail = require('../models/blockedEmail');
const UserModel = require('../models/users');
const { isValidClerkUserId, isValidObjectId } = require('../utils/validation');
const { normalizeEmail } = require('../utils/email');
const { logger } = require('../utils/logger');
const {
    deleteReviewsByIds,
    removeAllActivityForUser,
    getUsernamesByGlobalHashes,
    noteUsername,
    forgetUsername
} = require('../services/reviews');
const { listClerkUsers, usernameFor } = require('../services/clerk');
const {
    markUserBanned,
    markUserUnbanned,
    markUserDeleted,
    invalidateRoleCache,
    isClerkNotFound
} = require('../middleware/auth');

// Every route here is mounted behind requireRole('mod', 'admin'), which sets req.userId and req.userRole

const ASSIGNABLE_ROLES = ['user', 'mod'];
const DEFAULT_USER_LIMIT = 50;
const MAX_USER_LIMIT = 100;
const MAX_REPORTS_LIMIT = 200;
const REPORT_LIST_PROJECTION = '_id reviewId reason characterName server reviewContent reporterUsername timestamp';

const requireAdmin = (req, res, next) => {
    if (req.userRole !== 'admin') {
        return res.status(403).json({ error: 'Only administrators can do that.' });
    }
    next();
};

const validateTargetUser = (req, res, next) => {
    if (!isValidClerkUserId(req.params.id)) {
        return res.status(400).json({ error: 'Invalid user ID.' });
    }
    if (req.params.id === req.userId) {
        return res.status(403).json({ error: 'You cannot perform this action on your own account.' });
    }
    next();
};

function primaryEmailFor(user) {
    const emails = Array.isArray(user?.emailAddresses) ? user.emailAddresses : [];
    const primary = emails.find((e) => e.id && e.id === user.primaryEmailAddressId) || emails[0];
    return primary?.emailAddress || 'N/A';
}

async function getTargetClerkUser(id, res) {
    try {
        return await clerkClient.users.getUser(id);
    } catch (error) {
        if (isClerkNotFound(error)) {
            res.status(404).json({ error: 'User not found.' });
            return null;
        }
        throw error;
    }
}

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

router.get('/users', async (req, res) => {
    const rawLimit = Number.parseInt(String(req.query.limit ?? DEFAULT_USER_LIMIT), 10);
    const rawOffset = Number.parseInt(String(req.query.offset ?? 0), 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_USER_LIMIT) : DEFAULT_USER_LIMIT;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    const query = typeof req.query.query === 'string' ? req.query.query.trim().slice(0, 100) : '';
    const isAdmin = req.userRole === 'admin';

    // Clerk's `query` also matches email addresses; moderators may not look accounts up by email
    if (!isAdmin && query.includes('@')) {
        return res.status(400).json({ error: 'Only administrators can search by email address.' });
    }

    // For non-admin searches with a query, search the local UserModel (which never stores emails)
    // so Clerk's email-inclusive totalCount cannot act as an email-prefix oracle or skew pagination.
    if (!isAdmin && query) {
        const regex = new RegExp(escapeRegex(query), 'i');
        const filter = { $or: [{ username: regex }, { clerkId: regex }] };
        const [localUsers, totalCount] = await Promise.all([
            UserModel.find(filter, 'clerkId username banned').sort({ _id: -1 }).skip(offset).limit(limit).lean(),
            UserModel.countDocuments(filter)
        ]);
        const clerkById = new Map();
        if (localUsers.length > 0) {
            const clerkPage = await clerkClient.users.getUserList({
                userId: localUsers.map((u) => u.clerkId),
                limit: localUsers.length
            });
            for (const cu of clerkPage.data || []) {
                clerkById.set(cu.id, cu);
            }
        }
        return res.json({
            users: localUsers.map((u) => {
                const cu = clerkById.get(u.clerkId);
                return {
                    id: u.clerkId,
                    username: cu ? usernameFor(cu) : u.username,
                    role: cu?.publicMetadata?.role || 'user',
                    status: (cu ? cu.banned : u.banned) ? 'banned' : 'active'
                };
            }),
            totalCount,
            limit,
            offset
        });
    }

    const { users, totalCount } = await listClerkUsers({ limit, offset, query });
    res.json({
        users: users.map((u) => ({
            id: u.id,
            username: usernameFor(u),
            // Email addresses are only shown to administrators
            ...(isAdmin && { email: primaryEmailFor(u) }),
            role: u.publicMetadata?.role || 'user',
            status: u.banned ? 'banned' : 'active'
        })),
        totalCount,
        limit,
        offset
    });
});

router.patch('/users/:id/toggle-ban', validateTargetUser, async (req, res) => {
    const { id } = req.params;
    const targetUser = await getTargetClerkUser(id, res);
    if (!targetUser) return;

    const targetRole = targetUser.publicMetadata?.role || 'user';
    if (targetRole === 'admin') {
        return res.status(403).json({ error: 'Administrators cannot be banned.' });
    }
    if (req.userRole === 'mod' && targetRole === 'mod') {
        return res.status(403).json({ error: 'Moderators cannot ban other staff members.' });
    }

    const nextBanned = typeof req.body?.banned === 'boolean' ? req.body.banned : !targetUser.banned;
    // Explicit desired state makes concurrent moderator clicks idempotent instead of cancelling out
    if (nextBanned === Boolean(targetUser.banned)) {
        return res.json({
            message: nextBanned ? 'User is already banned.' : 'User is already active.',
            status: nextBanned ? 'banned' : 'active'
        });
    }
    if (nextBanned) {
        await clerkClient.users.banUser(id);
        markUserBanned(id);
    } else {
        await clerkClient.users.unbanUser(id);
        markUserUnbanned(id);
    }
    await UserModel.updateOne(
        { clerkId: id },
        {
            $set: { banned: nextBanned, username: usernameFor(targetUser) },
            $setOnInsert: { clerkId: id }
        },
        { upsert: true }
    );
    noteUsername(id, usernameFor(targetUser));
    res.json({
        message: nextBanned ? 'User banned.' : 'User unbanned.',
        status: nextBanned ? 'banned' : 'active'
    });
});

router.patch('/users/:id/change-role', requireAdmin, validateTargetUser, async (req, res) => {
    const { id } = req.params;
    const requestedRole = req.body?.role;
    const newRole = typeof requestedRole === 'string' ? requestedRole.toLowerCase().trim() : '';

    if (!ASSIGNABLE_ROLES.includes(newRole)) {
        return res.status(400).json({
            error: `Role must be one of: ${ASSIGNABLE_ROLES.join(', ')}. Admins must be assigned in the Clerk dashboard.`
        });
    }

    const targetUser = await getTargetClerkUser(id, res);
    if (!targetUser) return;

    if ((targetUser.publicMetadata?.role || 'user') === 'admin') {
        return res.status(403).json({ error: "Administrators' roles cannot be changed here." });
    }
    if (targetUser.banned) {
        return res.status(400).json({ error: 'Unban this account before changing its role.' });
    }

    await clerkClient.users.updateUserMetadata(id, { publicMetadata: { role: newRole } });
    invalidateRoleCache(id);
    res.json({ message: `Role set to ${newRole}.`, role: newRole });
});

router.delete('/users/:id', requireAdmin, validateTargetUser, async (req, res) => {
    const { id } = req.params;
    const targetUser = await getTargetClerkUser(id, res);
    if (!targetUser) return;

    if ((targetUser.publicMetadata?.role || 'user') === 'admin') {
        return res.status(403).json({ error: 'Administrators cannot be deleted.' });
    }

    // Block every normalized email on the account so provider aliases (dots/+tags) can't re-register
    const emails = [
        ...new Set((targetUser.emailAddresses || []).map((e) => normalizeEmail(e.emailAddress)).filter(Boolean))
    ];
    const newlyBlocked = [];
    try {
        for (const email of emails) {
            const result = await BlockedEmail.updateOne(
                { email },
                { $setOnInsert: { email, reason: 'Account terminated by admin', dateBlocked: new Date() } },
                { upsert: true }
            );
            if (result.upsertedCount > 0) newlyBlocked.push(email);
        }

        await clerkClient.users.deleteUser(id);
        markUserDeleted(id);
    } catch (deleteError) {
        // Undo any newly inserted blocks so a failed deletion doesn't leave a live account with blocked emails
        if (newlyBlocked.length > 0) {
            await BlockedEmail.deleteMany({ email: { $in: newlyBlocked } }).catch(() => {});
        }
        throw deleteError;
    }

    try {
        await removeAllActivityForUser(id);
        await UserModel.findOneAndDelete({ clerkId: id });
        forgetUsername(id);
    } catch (cleanupError) {
        // The user.deleted webhook will retry this cleanup
        logger.error('account_delete_cleanup_failed', { error: cleanupError.message });
    }

    res.json({ message: 'Account deleted.' });
});

router.get('/reports', async (req, res) => {
    const [reports, totalCount] = await Promise.all([
        ReportModel.find({}, REPORT_LIST_PROJECTION).sort({ timestamp: -1 }).limit(MAX_REPORTS_LIMIT).lean(),
        ReportModel.countDocuments()
    ]);

    // Show moderators the review's current text and resolve its author in memory (never persisted)
    const reviewIds = [...new Set(reports.map((r) => String(r.reviewId)))];
    const reviews = reviewIds.length
        ? await ReviewModel.find({ _id: { $in: reviewIds } }, '_id global_user_hash comment').lean()
        : [];
    const reviewsById = new Map(reviews.map((r) => [String(r._id), r]));
    const usernames = await getUsernamesByGlobalHashes(reviews.map((r) => r.global_user_hash));

    res.json({
        reports: reports.map((r) => {
            const review = reviewsById.get(String(r.reviewId));
            return {
                _id: r._id,
                reviewId: r.reviewId,
                reason: r.reason,
                characterName: r.characterName,
                server: r.server,
                reviewContent: review?.comment ?? r.reviewContent,
                reviewOwnerUsername: (review && usernames.get(review.global_user_hash)) || 'Unknown author',
                reporterUsername: r.reporterUsername,
                timestamp: r.timestamp
            };
        }),
        totalCount
    });
});

router.post('/reports/:reportId', async (req, res) => {
    const { reportId } = req.params;
    const { action } = req.body || {};

    if (!isValidObjectId(reportId)) {
        return res.status(400).json({ error: 'Invalid report ID.' });
    }
    if (action !== 'keep' && action !== 'delete') {
        return res.status(400).json({ error: 'action must be "keep" or "delete".' });
    }

    const report = await ReportModel.findById(reportId, 'reviewId').lean();
    if (!report) {
        return res.status(404).json({ error: 'Report not found.' });
    }

    if (action === 'delete') {
        // Removes the review and every report about it
        await deleteReviewsByIds([report.reviewId]);
    } else {
        // Keeping the review dismisses every open report about it
        await ReportModel.deleteMany({ reviewId: report.reviewId });
    }
    res.json({ message: 'Action processed.', reviewId: report.reviewId });
});

module.exports = router;
