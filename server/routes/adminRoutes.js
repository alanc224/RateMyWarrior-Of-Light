const express = require('express');
const router = express.Router();
const { clerkClient } = require('@clerk/express');
const ReportModel = require('../models/report');
const ReviewModel = require('../models/reviews');
const StatsModel = require('../models/stats');
const { checkProxyHealth } = require('../services/proxy');
const { flushStats, getPendingStats } = require('../services/searchCache');

// Every route here is mounted behind requireRole('admin')

router.get('/stats', async (req, res) => {
    await flushStats();
    const persisted = (await StatsModel.findOne({}).lean()) || { totalLookups: 0, cacheHits: 0 };
    const pending = getPendingStats();
    const totalLookups = (persisted.totalLookups || 0) + pending.totalLookups;
    const cacheHits = (persisted.cacheHits || 0) + pending.cacheHits;

    const [userCount, openReports, totalReviews, apiGateStatus] = await Promise.all([
        clerkClient.users.getCount(),
        ReportModel.countDocuments(),
        ReviewModel.countDocuments(),
        checkProxyHealth()
    ]);

    res.json({
        totalUsers: userCount,
        characterLookups: totalLookups,
        totalReviews,
        apiGateStatus,
        cacheHitRate: Number(((cacheHits / (totalLookups || 1)) * 100).toFixed(1)),
        openReports
    });
});

module.exports = router;
