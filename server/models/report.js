const mongoose = require('mongoose');
const { REPORT_REASONS } = require('../utils/validation');

const reportSchema = new mongoose.Schema({
    reviewId: { type: mongoose.Schema.Types.ObjectId, required: true },
    reason: { type: String, required: true, enum: REPORT_REASONS },
    characterName: { type: String, required: true },
    server: { type: String, required: true },
    reviewContent: { type: String, required: true },
    timestamp: { type: Date, default: Date.now },
    reporterUserId: { type: String, required: true },
    reporterUsername: { type: String, required: true }
    // The review author's username is never persisted (resolved in memory for moderators)
});

reportSchema.index({ reviewId: 1, reporterUserId: 1 }, { unique: true });
reportSchema.index({ timestamp: -1 });

module.exports = mongoose.model('Report', reportSchema);
