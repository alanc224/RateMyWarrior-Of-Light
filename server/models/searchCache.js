const mongoose = require('mongoose');

const searchCacheSchema = new mongoose.Schema(
    {
        _id: { type: String, required: true },
        results: { type: Array, required: true },
        page: { type: Number, required: true },
        totalPages: { type: Number, required: true },
        paginated: { type: Boolean, required: true, default: true },
        expiresAt: { type: Date, required: true }
    },
    { versionKey: false }
);

// Automatically reap expired search cache entries in MongoDB
searchCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('SearchCache', searchCacheSchema);
