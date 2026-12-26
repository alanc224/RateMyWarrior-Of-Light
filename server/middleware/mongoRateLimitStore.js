const mongoose = require('mongoose');
const { MemoryStore } = require('express-rate-limit');
const RateLimitHit = require('../models/rateLimitHit');
const { logger } = require('../utils/logger');

/**
 * Shared MongoDB-backed Store for express-rate-limit v8 (used when RATE_LIMIT_STORE=mongo
 * across multiple API instances). Falls back to an in-memory store if MongoDB is disconnected
 * or returns a transient error so outages never crash request handling with 500s.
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

    async _fallbackIncrement(key) {
        const info = await this.fallback.increment(key);
        return { totalHits: info.totalHits, resetTime: info.resetTime ? new Date(info.resetTime) : undefined };
    }

    async _incrementInMongo(key) {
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

    async get(key) {
        if (!this._isConnected()) {
            return this.fallback.get(key);
        }
        try {
            const doc = await RateLimitHit.findById(this._dbKey(key), 'hits expiresAt').lean();
            if (!doc || doc.expiresAt <= new Date()) {
                return undefined;
            }
            return { totalHits: doc.hits, resetTime: new Date(doc.expiresAt) };
        } catch (err) {
            logger.warn('rate_limit_store_fallback', { prefix: this.prefix, op: 'get', error: err.message });
            return this.fallback.get(key);
        }
    }

    async increment(key) {
        if (!this._isConnected()) {
            return this._fallbackIncrement(key);
        }
        try {
            return await this._incrementInMongo(key);
        } catch (err) {
            // Concurrent cold-key upserts can race on the unique _id index; retry once
            if (err?.code === 11000) {
                try {
                    return await this._incrementInMongo(key);
                } catch (retryErr) {
                    logger.warn('rate_limit_store_fallback', {
                        prefix: this.prefix,
                        op: 'increment_retry',
                        error: retryErr.message
                    });
                    return this._fallbackIncrement(key);
                }
            }
            logger.warn('rate_limit_store_fallback', { prefix: this.prefix, op: 'increment', error: err.message });
            return this._fallbackIncrement(key);
        }
    }

    async decrement(key) {
        if (!this._isConnected()) {
            return this.fallback.decrement(key);
        }
        try {
            await RateLimitHit.updateOne({ _id: this._dbKey(key), hits: { $gt: 0 } }, { $inc: { hits: -1 } });
        } catch (err) {
            logger.warn('rate_limit_store_fallback', { prefix: this.prefix, op: 'decrement', error: err.message });
            await this.fallback.decrement(key);
        }
    }

    async resetKey(key) {
        await this.fallback.resetKey(key);
        if (!this._isConnected()) return;
        try {
            await RateLimitHit.deleteOne({ _id: this._dbKey(key) });
        } catch (err) {
            logger.warn('rate_limit_store_error', { prefix: this.prefix, op: 'resetKey', error: err.message });
        }
    }

    async resetAll() {
        await this.fallback.resetAll();
        if (!this._isConnected()) return;
        try {
            const escaped = this.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            await RateLimitHit.deleteMany({ _id: { $regex: `^${escaped}:` } });
        } catch (err) {
            logger.warn('rate_limit_store_error', { prefix: this.prefix, op: 'resetAll', error: err.message });
        }
    }

    shutdown() {
        this.fallback.shutdown();
    }
}

module.exports = { MongoRateLimitStore };
