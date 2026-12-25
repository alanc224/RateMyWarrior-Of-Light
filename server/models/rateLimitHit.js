const mongoose = require('mongoose');

const rateLimitHitSchema = new mongoose.Schema(
    {
        _id: { type: String, required: true },
        hits: { type: Number, required: true, default: 0 },
        expiresAt: { type: Date, required: true }
    },
    { versionKey: false }
);

// Automatically reap expired rate-limit windows in MongoDB
rateLimitHitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('RateLimitHit', rateLimitHitSchema);
