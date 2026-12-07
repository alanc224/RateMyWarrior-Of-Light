const mongoose = require('mongoose');

const reportSchema = new mongoose.Schema({
    reviewId: { type: mongoose.Schema.Types.ObjectId, required: true },
    reason: { type: String, required: true },
    characterName: { type: String, required: true },
    server: { type: String, required: true },
    reviewContent: { type: String, required: true },
    timestamp: { type: Date, default: Date.now },
    reporterUserId: { type: String, required: true },
    reporterUsername: { type: String, required: true },
    reviewOwnerUsername: { type: String, required: true },
});

reportSchema.index({ reviewId: 1, reporterUserId: 1 }, { unique: true });
reportSchema.index({ timestamp: -1 });

module.exports = mongoose.model('Report', reportSchema);
