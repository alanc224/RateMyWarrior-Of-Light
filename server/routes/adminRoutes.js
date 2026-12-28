const express = require('express');
const router = express.Router();
const { clerkClient } = require('@clerk/express');
const ReportModel = require('../models/report');
const ReviewModel = require('../models/reviews');
const StatsModel = require('../models/stats');
const { checkProxyHealth, getBlockMetrics } = require('../services/proxy');
const { flushStats, getPendingStats } = require('../services/searchCache');

// Every route here is mounted behind requireRole('admin')

// Clerk's user count changes slowly; cache it so dashboard refreshes don't spend Clerk API quota
const USER_COUNT_CACHE_MS = 60 * 1000;
let cachedUserCount = null;
let cachedUserCountAt = 0;
let inFlightUserCount = null;

async function getUserCount() {
    if (cachedUserCount !== null && Date.now() - cachedUserCountAt < USER_COUNT_CACHE_MS) {
        return cachedUserCount;
    }
    if (!inFlightUserCount) {
        inFlightUserCount = clerkClient.users
            .getCount()
            .then((count) => {
                cachedUserCount = count;
                cachedUserCountAt = Date.now();
                return count;
            })
            .finally(() => {
                inFlightUserCount = null;
            });
    }
    return inFlightUserCount;
}

router.get('/stats', async (req, res) => {
    await flushStats();

    const [persistedStats, userCount, openReports, totalReviews, apiGateStatus] = await Promise.all([
        StatsModel.findOne({}).lean(),
        getUserCount(),
        ReportModel.estimatedDocumentCount(),
        ReviewModel.estimatedDocumentCount(),
        checkProxyHealth()
    ]);

    const persisted = persistedStats || { totalLookups: 0, cacheHits: 0 };
    const pending = getPendingStats();
    const totalLookups = (persisted.totalLookups || 0) + pending.totalLookups;
    const cacheHits = (persisted.cacheHits || 0) + pending.cacheHits;

    const blockMetrics = getBlockMetrics();

    res.json({
        totalUsers: userCount,
        characterLookups: totalLookups,
        totalReviews,
        apiGateStatus,
        cacheHitRate: Number(((cacheHits / (totalLookups || 1)) * 100).toFixed(1)),
        openReports,
        blockRemainingSeconds: blockMetrics.blockRemainingSeconds,
        blockPauses: blockMetrics.blockPauses,
        lastBlockDurationSec: blockMetrics.lastBlockDurationSec
    });
});

module.exports = router;
