const express = require('express');
const router = express.Router();
const { clerkClient } = require('@clerk/express');
const ReportModel = require('../models/report');
const BlockedEmail = require('../models/blockedEmail');
const UserModel = require('../models/users');
const { isValidClerkUserId, isValidObjectId } = require('../utils/validation');
const { deleteReviewsByIds, removeAllActivityForUser } = require('../services/reviews');
const { listClerkUsers, usernameFor } = require('../services/clerk');
const { markUserBanned, markUserUnbanned, invalidateRoleCache } = require('../middleware/auth');

// Every route here is mounted behind requireRole('mod', 'admin'), which sets req.userId and req.userRole

const ASSIGNABLE_ROLES = ['user', 'mod'];
const DEFAULT_USER_LIMIT = 50;
const MAX_USER_LIMIT = 100;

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

router.get('/users', async (req, res) => {
    const rawLimit = Number.parseInt(String(req.query.limit ?? DEFAULT_USER_LIMIT), 10);
    const rawOffset = Number.parseInt(String(req.query.offset ?? 0), 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_USER_LIMIT) : DEFAULT_USER_LIMIT;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    const query = typeof req.query.query === 'string' ? req.query.query.trim().slice(0, 100) : '';

    const { users, totalCount } = await listClerkUsers({ limit, offset, query });
    const isAdmin = req.userRole === 'admin';
    res.json({
        users: users.map(u => ({
            id: u.id,
            username: usernameFor(u),
            // Email addresses are only shown to administrators
            ...(isAdmin && { email: u.emailAddresses[0]?.emailAddress || 'N/A' }),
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
    const targetUser = await clerkClient.users.getUser(id);
    const targetRole = targetUser.publicMetadata?.role || 'user';

    if (targetRole === 'admin') {
        return res.status(403).json({ error: 'Administrators cannot be banned.' });
    }
    if (req.userRole === 'mod' && targetRole === 'mod') {
        return res.status(403).json({ error: 'Moderators cannot ban other staff members.' });
    }

    if (targetUser.banned) {
        await clerkClient.users.unbanUser(id);
        markUserUnbanned(id);
        await UserModel.updateOne({ clerkId: id }, { $set: { banned: false } });
        return res.json({ message: 'User unbanned.', status: 'active' });
    }
    await clerkClient.users.banUser(id);
    markUserBanned(id);
    await UserModel.updateOne({ clerkId: id }, { $set: { banned: true } });
    res.json({ message: 'User banned.', status: 'banned' });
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

    const targetUser = await clerkClient.users.getUser(id);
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
    const targetUser = await clerkClient.users.getUser(id);
    if ((targetUser.publicMetadata?.role || 'user') === 'admin') {
        return res.status(403).json({ error: 'Administrators cannot be deleted.' });
    }

    // Block every email on the account, remembering which ones were newly blocked
    const emails = [...new Set(targetUser.emailAddresses
        .map(e => e.emailAddress?.toLowerCase().trim())
        .filter(Boolean))];
    const newlyBlocked = [];
    for (const email of emails) {
        const result = await BlockedEmail.updateOne(
            { email },
            { $setOnInsert: { email, reason: 'Account terminated by admin', dateBlocked: new Date() } },
            { upsert: true }
        );
        if (result.upsertedCount > 0) newlyBlocked.push(email);
    }

    try {
        await clerkClient.users.deleteUser(id);
        markUserBanned(id);
    } catch (deleteError) {
        // Undo the block so a failed deletion doesn't leave a live account with blocked emails
        await BlockedEmail.deleteMany({ email: { $in: newlyBlocked } });
        throw deleteError;
    }

    try {
        await removeAllActivityForUser(id);
        await UserModel.findOneAndDelete({ clerkId: id });
    } catch (cleanupError) {
        // The user.deleted webhook will retry this cleanup
        console.error('Cleanup after account deletion failed:', cleanupError.message);
    }

    res.json({ message: 'Account deleted.' });
});

router.get('/reports', async (req, res) => {
    const reports = await ReportModel.find().sort({ timestamp: -1 }).lean();
    res.json(reports);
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

    const report = await ReportModel.findById(reportId);
    if (!report) {
        return res.status(404).json({ error: 'Report not found.' });
    }

    if (action === 'delete') {
        // Removes the review and every report about it
        await deleteReviewsByIds([report.reviewId]);
    } else {
        await ReportModel.findByIdAndDelete(reportId);
    }
    res.json({ message: 'Action processed.', reviewId: report.reviewId });
});

module.exports = router;
