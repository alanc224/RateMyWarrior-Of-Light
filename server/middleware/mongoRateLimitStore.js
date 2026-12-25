const mongoose = require('mongoose');
const { MemoryStore } = require('express-rate-limit');
const RateLimitHit = require('../models/rateLimitHit');

/**
 * Shared MongoDB-backed Store for express-rate-limit v8 (used when RATE_LIMIT_STORE=mongo
 * across multiple API instances). Falls back to an in-memory store if MongoDB is disconnected
 * so tests and transient outages never crash request handling.
 */
class MongoRateLimitStore {
    constructor(prefix) {
        this.prefix = prefix;
        this.localKeys = false;
        this.windowMs = 60 * 1000;
        this.fallback = new MemoryStore();
    }

    init(options) {
        this.windowMs = options.windowMs;
        this.fallback.init(options);
    }

    _dbKey(key) {
        return `${this.prefix}:${key}`;
    }

    _isConnected() {
        return mongoose.connection.readyState === 1;
    }

    async get(key) {
        if (!this._isConnected()) {
            return this.fallback.get(key);
        }
        const doc = await RateLimitHit.findById(this._dbKey(key), 'hits expiresAt').lean();
        if (!doc || doc.expiresAt <= new Date()) {
            return undefined;
        }
        return { totalHits: doc.hits, resetTime: new Date(doc.expiresAt) };
    }

    async increment(key) {
        if (!this._isConnected()) {
            const info = await this.fallback.increment(key);
            return { totalHits: info.totalHits, resetTime: info.resetTime ? new Date(info.resetTime) : undefined };
        }
        const now = new Date();
        const nextReset = new Date(now.getTime() + this.windowMs);
        // Atomically reset expired windows or increment active ones in a single round-trip
        const doc = await RateLimitHit.findOneAndUpdate(
            { _id: this._dbKey(key) },
            [
                {
                    $set: {
                        hits: {
                            $cond: [
                                { $and: [{ $ne: ['$expiresAt', null] }, { $gt: ['$expiresAt', now] }] },
                                { $add: [{ $ifNull: ['$hits', 0] }, 1] },
                                1
                            ]
                        },
                        expiresAt: {
                            $cond: [
                                { $and: [{ $ne: ['$expiresAt', null] }, { $gt: ['$expiresAt', now] }] },
                                '$expiresAt',
                                nextReset
                            ]
                        }
                    }
                }
            ],
            { upsert: true, returnDocument: 'after', updatePipeline: true, lean: true }
        );
        return { totalHits: doc.hits, resetTime: new Date(doc.expiresAt) };
    }

    async decrement(key) {
        if (!this._isConnected()) {
            return this.fallback.decrement(key);
        }
        await RateLimitHit.updateOne({ _id: this._dbKey(key), hits: { $gt: 0 } }, { $inc: { hits: -1 } });
    }

    async resetKey(key) {
        if (!this._isConnected()) {
            return this.fallback.resetKey(key);
        }
        await RateLimitHit.deleteOne({ _id: this._dbKey(key) });
    }

    async resetAll() {
        if (!this._isConnected()) {
            return this.fallback.resetAll();
        }
        const escaped = this.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        await RateLimitHit.deleteMany({ _id: { $regex: `^${escaped}:` } });
    }

    shutdown() {
        this.fallback.shutdown();
    }
}

module.exports = { MongoRateLimitStore };
