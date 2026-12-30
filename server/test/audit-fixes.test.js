const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.SALT = process.env.SALT || 'integration-test-salt';
process.env.CLERK_SECRET_KEY = process.env.CLERK_SECRET_KEY || 'sk_test_unit_mock_key';

const express = require('express');
const { clerkClient } = require('@clerk/express');

const ReviewModel = require('../models/reviews');
const Character = require('../models/players');
const ReportModel = require('../models/report');
const UserModel = require('../models/users');
const reviewRoutes = require('../routes/reviewRoutes');
const playerRoutes = require('../routes/playerRoutes');
const modRoutes = require('../routes/modRoutes');
const characterRoutes = require('../routes/characterRoutes');
const auth = require('../middleware/auth');
const hashing = require('../utils/hashing');
const characters = require('../services/characters');
const reviewsService = require('../services/reviews');
const searchCache = require('../services/searchCache');
const mongoose = require('mongoose');
const RateLimitHit = require('../models/rateLimitHit');
const SearchCacheModel = require('../models/searchCache');
const StatsModel = require('../models/stats');
const proxy = require('../services/proxy');
const { MongoRateLimitStore } = require('../middleware/mongoRateLimitStore');
const { normalizeEmail, emailLookupCandidates } = require('../utils/email');
const { isValidSearchName, normalizeValidWorld } = require('../utils/validation');

const realFetch = global.fetch;
// Mocks only requests to fake test proxies; everything else (calls to the local test server) is real
const mockProxyFetch = (t, handler) =>
    t.mock.method(global, 'fetch', async (url, opts) =>
        /^http:\/\/proxy\d*\.test(\/|$)/.test(String(url)) ? handler(url, opts) : realFetch(url, opts)
    );

function setTestProxyUrls(t, ...urls) {
    const saved = new Map();
    for (const key of Object.keys(process.env)) {
        if (/^EXTERNAL_API_PROXY\d+$/.test(key)) {
            saved.set(key, process.env[key]);
            delete process.env[key];
        }
    }
    const touched = new Set(saved.keys());
    urls.forEach((url, idx) => {
        const key = `EXTERNAL_API_PROXY${idx + 1}`;
        touched.add(key);
        if (url === undefined) delete process.env[key];
        else process.env[key] = url;
    });
    t.after(() => {
        for (const key of touched) {
            if (saved.has(key)) process.env[key] = saved.get(key);
            else delete process.env[key];
        }
    });
}

function buildTestApp() {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        const userId = req.headers['x-test-user-id'] || null;
        req.auth = () => ({ userId, sessionClaims: { banned: false }, tokenType: 'session_token' });
        next();
    });
    app.use('/api/characters', characterRoutes);
    app.use('/api/reviews', reviewRoutes);
    app.use('/api/players', playerRoutes);
    app.use('/api/mod', auth.requireRole('mod', 'admin'), modRoutes);
    app.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        if (err?.expose && Number.isInteger(err.status)) {
            return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
        }
        res.status(500).json({ error: 'Internal server error.' });
    });
    return app;
}

async function withServer(app, fn) {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
        await fn(`http://127.0.0.1:${port}`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

// Minimal async-iterable cursor for UserModel.find().lean().batchSize().cursor()
const cursorOf = (docs) => ({
    lean: () => ({
        batchSize: () => ({
            cursor: () => ({
                async *[Symbol.asyncIterator]() {
                    yield* docs;
                }
            })
        })
    })
});

test('sanitizeImageUrl only keeps https Lodestone-hosted images', () => {
    const { sanitizeImageUrl } = characters;
    assert.equal(
        sanitizeImageUrl('https://img2.finalfantasyxiv.com/f/abc.jpg'),
        'https://img2.finalfantasyxiv.com/f/abc.jpg'
    );
    assert.equal(sanitizeImageUrl('http://img2.finalfantasyxiv.com/f/abc.jpg'), '');
    assert.equal(sanitizeImageUrl('https://evil.example/finalfantasyxiv.com.jpg'), '');
    assert.equal(sanitizeImageUrl('https://finalfantasyxiv.com.evil.example/a.jpg'), '');
    assert.equal(sanitizeImageUrl('javascript:alert(1)'), '');
    assert.equal(sanitizeImageUrl(''), '');
    assert.equal(sanitizeImageUrl(undefined), '');
});

test('ensureCharacter serves stale data in background mode and backs off after a failed refresh', async (t) => {
    characters.clearCharacterCooldowns();
    // Older than the 30-day refresh window
    const stale = {
        _id: '777',
        name: 'Old Name',
        server: 'Odin',
        updatedAt: new Date(Date.now() - 31 * 24 * 3600 * 1000)
    };

    let fetchCalls = 0;
    mockProxyFetch(t, async () => {
        fetchCalls++;
        return new Response('down', { status: 500 });
    });
    setTestProxyUrls(t, 'http://proxy.test');

    // Background mode returns the stale doc immediately
    const result = await characters.ensureCharacter('777', stale, { background: true });
    assert.equal(result, stale);
    // Let the background refresh settle
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fetchCalls, 1);

    // During the failure cooldown, no further upstream calls are made
    const again = await characters.ensureCharacter('777', stale);
    assert.equal(again, stale);
    assert.equal(fetchCalls, 1);

    // Unknown IDs that fail are negatively cached too
    await assert.rejects(characters.ensureCharacter('888', null), { status: 502 });
    await assert.rejects(characters.ensureCharacter('888', null), { status: 502 });
    assert.equal(fetchCalls, 2);
    characters.clearCharacterCooldowns();
});

test('character search negatively caches upstream failures and maps 503/400', async (t) => {
    searchCache.clearSearchCache();
    setTestProxyUrls(t, 'http://proxy.test');
    let calls = 0;
    let nextStatus = 503;
    mockProxyFetch(t, async () => {
        calls++;
        return new Response('{}', { status: nextStatus });
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        const first = await fetch(`${baseUrl}/api/characters?name=Shin&world=Odin`);
        assert.equal(first.status, 503);
        const second = await fetch(`${baseUrl}/api/characters?name=Shin&world=Odin`);
        assert.equal(second.status, 503);
        assert.equal(calls, 1, 'second failure should come from the negative cache');

        nextStatus = 400;
        const bad = await fetch(`${baseUrl}/api/characters?name=a+b+c&world=Odin`);
        assert.equal(bad.status, 400);
    });
    searchCache.clearSearchCache();
});

test('character search reports a Lodestone block distinctly and negatively caches it', async (t) => {
    searchCache.clearSearchCache();
    proxy.resetProxyBlockState();
    t.after(() => proxy.resetProxyBlockState());
    setTestProxyUrls(t, 'http://proxy.test');
    let calls = 0;
    mockProxyFetch(t, async () => {
        calls++;
        return new Response('lodestone blocked automated request', {
            status: 503,
            headers: { 'X-Lodestone-Blocked': '1', 'X-Lodestone-Block-Seconds': '600' }
        });
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        for (let i = 0; i < 2; i++) {
            const res = await fetch(`${baseUrl}/api/characters?name=Shin&world=Odin`);
            assert.equal(res.status, 503);
            const body = await res.json();
            assert.equal(body.code, 'LODESTONE_BLOCKED');
            assert.match(body.error, /blocking/i);
        }
        // Even a DIFFERENT search fails fast locally without calling the proxy during the block
        const other = await fetch(`${baseUrl}/api/characters?name=Cloud&world=Odin`);
        assert.equal(other.status, 503);
        const otherBody = await other.json();
        assert.equal(otherBody.code, 'LODESTONE_BLOCKED');
        assert.ok(otherBody.retryAfterSeconds > 500, 'should report live remaining pause seconds');
        assert.match(otherBody.error, /about 10 minutes/i);
        assert.equal(calls, 1, 'repeat and other queries during block should not hit the proxy');
    });
    searchCache.clearSearchCache();
});

test('character search answers an exact stored name on a specific world from the database', async (t) => {
    searchCache.clearSearchCache();
    proxy.resetProxyBlockState();
    t.after(() => proxy.resetProxyBlockState());
    setTestProxyUrls(t, 'http://proxy.test');
    const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    t.after(() => {
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete mongoose.connection.readyState;
    });

    let seenFilter = null;
    t.mock.method(Character, 'findOne', (filter) => {
        seenFilter = filter;
        const doc =
            filter.firstLower === 'shin' && filter.lastLower === 'sakura' && filter.serverLower === 'faerie'
                ? {
                      _id: '8165427',
                      name: 'Shin Sakura',
                      server: 'Faerie [Aether]',
                      portrait: 'https://img2.finalfantasyxiv.com/f/x.jpg'
                  }
                : null;
        return { lean: async () => doc };
    });
    t.mock.method(Character, 'bulkWrite', async () => ({}));
    t.mock.method(SearchCacheModel, 'findOne', () => ({ lean: async () => null }));
    t.mock.method(SearchCacheModel, 'findOneAndUpdate', async () => ({}));
    t.mock.method(StatsModel, 'findOne', () => ({ lean: async () => null }));
    let proxyCalls = 0;
    mockProxyFetch(t, async () => {
        proxyCalls++;
        return Response.json({ results: [], page: 1, totalPages: 1 });
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        const hit = await fetch(`${baseUrl}/api/characters?name=Shin+Sakura&world=faerie`);
        assert.equal(hit.status, 200);
        const body = await hit.json();
        assert.deepEqual(seenFilter, { serverLower: 'faerie', firstLower: 'shin', lastLower: 'sakura' });
        assert.equal(body.results.length, 1);
        assert.equal(body.results[0].ID, '8165427');
        assert.equal(proxyCalls, 0, 'exact stored match must not reach the Lodestone');

        // Missing world or data-center-only searches are rejected with 400 without hitting the Lodestone
        for (const qs of ['name=Shin+Sakura', 'name=Shin+Sakura&world=_dc_Aether']) {
            const res = await fetch(`${baseUrl}/api/characters?${qs}`);
            assert.equal(res.status, 400, qs);
        }
        assert.equal(proxyCalls, 0);

        // Unstored or single-word searches on a valid world still go to the Lodestone
        for (const qs of ['name=Shin+Nobody&world=Faerie', 'name=Shin&world=Faerie']) {
            const res = await fetch(`${baseUrl}/api/characters?${qs}`);
            assert.equal(res.status, 200, qs);
        }
        assert.equal(proxyCalls, 2);
    });
    searchCache.clearSearchCache();
});

test('character search persists results in MongoDB and serves them after an in-memory cache wipe', async (t) => {
    searchCache.clearSearchCache();
    proxy.resetProxyBlockState();
    t.after(() => proxy.resetProxyBlockState());
    setTestProxyUrls(t, 'http://proxy.test');
    const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    t.after(() => {
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete mongoose.connection.readyState;
    });

    const dbCache = new Map();
    t.mock.method(Character, 'findOne', () => ({ lean: async () => null }));
    t.mock.method(Character, 'bulkWrite', async () => ({}));
    t.mock.method(StatsModel, 'findOne', () => ({ lean: async () => null }));
    t.mock.method(SearchCacheModel, 'findOne', (filter) => ({
        lean: async () => {
            const doc = dbCache.get(filter._id);
            if (!doc || doc.expiresAt <= filter.expiresAt.$gt) return null;
            return doc;
        }
    }));
    t.mock.method(SearchCacheModel, 'findOneAndUpdate', async (filter, update) => {
        dbCache.set(filter._id, { _id: filter._id, ...update.$set });
        return dbCache.get(filter._id);
    });

    let proxyCalls = 0;
    mockProxyFetch(t, async () => {
        proxyCalls++;
        return Response.json({
            results: [{ ID: 42, Name: 'Cloud Strife', World: 'Odin [Light]', Avatar: '' }],
            page: 1,
            totalPages: 1
        });
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        const first = await fetch(`${baseUrl}/api/characters?name=Cloud&world=Odin`);
        assert.equal(first.status, 200);
        assert.equal(proxyCalls, 1);
        // Let background Mongo persistence finish
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(dbCache.size, 1);

        // Simulate a server restart / spin-down by wiping in-memory caches
        searchCache.clearSearchCache();

        const second = await fetch(`${baseUrl}/api/characters?name=Cloud&world=Odin`);
        assert.equal(second.status, 200);
        const body = await second.json();
        assert.equal(body.results.length, 1);
        assert.equal(body.results[0].Name, 'Cloud Strife');
        assert.equal(proxyCalls, 1, 'second search after memory wipe should be served from MongoDB');

        // Out-of-range page short-circuits using MongoDB's cached page 1 (0 proxy calls)
        const p3 = await fetch(`${baseUrl}/api/characters?name=Cloud&world=Odin&page=3`);
        assert.equal(p3.status, 200);
        const p3Body = await p3.json();
        assert.deepEqual(p3Body.results, []);
        assert.equal(p3Body.totalPages, 1);
        assert.equal(proxyCalls, 1, 'out-of-range page must not hit the proxy when page 1 is cached');
    });
    searchCache.clearSearchCache();
});

test('POST /api/players/:id/refresh updates stale characters, enforces per-character cooldown, and rejects unknown IDs', async (t) => {
    characters.clearCharacterCooldowns();
    proxy.resetProxyBlockState();
    t.after(() => proxy.resetProxyBlockState());
    setTestProxyUrls(t, 'http://proxy.test');

    const store = new Map([
        [
            '8165427',
            {
                _id: '8165427',
                name: 'Old Name',
                server: 'Faerie [Aether]',
                portrait: 'https://img2.finalfantasyxiv.com/f/a.jpg',
                updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) // 2h old (> 30m cooldown)
            }
        ],
        [
            '9999999',
            {
                _id: '9999999',
                name: 'Blocked Char',
                server: 'Odin [Light]',
                portrait: '',
                updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000)
            }
        ]
    ]);

    t.mock.method(Character, 'findById', async (id) => store.get(id) || null);
    t.mock.method(Character, 'findByIdAndUpdate', async (id, details) => {
        const updated = { _id: id, ...details, updatedAt: new Date() };
        store.set(id, updated);
        return updated;
    });

    let proxyCalls = 0;
    let lastUrl = '';
    mockProxyFetch(t, async (url) => {
        proxyCalls++;
        lastUrl = String(url);
        if (lastUrl.includes('/character/9999999')) {
            return new Response('lodestone blocked automated request', {
                status: 503,
                headers: { 'X-Lodestone-Blocked': '1' }
            });
        }
        return Response.json({
            ID: 8165427,
            Name: 'Shin Sakura',
            World: 'Cactuar [Aether]',
            Avatar: 'https://img2.finalfantasyxiv.com/f/b.jpg'
        });
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        // Unknown ID returns 404 without hitting Lodestone
        const missing = await fetch(`${baseUrl}/api/players/123456/refresh`, { method: 'POST' });
        assert.equal(missing.status, 404);
        assert.equal(proxyCalls, 0);

        // First refresh on stale character hits proxy with refresh=1 and updates DB
        const first = await fetch(`${baseUrl}/api/players/8165427/refresh`, { method: 'POST' });
        assert.equal(first.status, 200);
        const body1 = await first.json();
        assert.equal(body1.refreshed, true);
        assert.equal(body1.character.name, 'Shin Sakura');
        assert.equal(body1.character.server, 'Cactuar [Aether]');
        assert.ok(body1.retryAfterSeconds > 0);
        assert.match(lastUrl, /refresh=1/);
        assert.equal(proxyCalls, 1);

        // Immediate repeat click hits per-character cooldown with 0 extra Lodestone calls
        const second = await fetch(`${baseUrl}/api/players/8165427/refresh`, { method: 'POST' });
        assert.equal(second.status, 200);
        const body2 = await second.json();
        assert.equal(body2.refreshed, false);
        assert.ok(body2.retryAfterSeconds > 0);
        assert.equal(proxyCalls, 1);

        // Lodestone block surfaces cleanly as 503 with LODESTONE_BLOCKED and triggers failure cooldown
        const blocked1 = await fetch(`${baseUrl}/api/players/9999999/refresh`, { method: 'POST' });
        assert.equal(blocked1.status, 503);
        const blockedBody = await blocked1.json();
        assert.equal(blockedBody.code, 'LODESTONE_BLOCKED');
        assert.equal(proxyCalls, 2);

        const blocked2 = await fetch(`${baseUrl}/api/players/9999999/refresh`, { method: 'POST' });
        assert.equal(blocked2.status, 503);
        assert.equal(proxyCalls, 2, 'failure cooldown should prevent repeat Lodestone hits');
    });
    characters.clearCharacterCooldowns();
});

test('GET /api/reviews/:id/reviews returns paginated reviews, server stats, and caller vote without loading vote arrays', async (t) => {
    auth.clearAuthCaches();
    const voterId = 'user_voterabc';
    const charId = '8165427';
    const reviewA = '64b7f0c2a1b2c3d4e5f60701';
    const reviewB = '64b7f0c2a1b2c3d4e5f60702';
    t.mock.method(clerkClient.users, 'getUser', async (id) => ({ id, banned: false }));

    let reviewPipeline = null;
    const votePipelines = [];
    t.mock.method(ReviewModel, 'aggregate', async (p) => {
        if (p.some((stage) => stage.$group)) {
            return [
                {
                    totalReviews: 2,
                    totalScore: 7,
                    playAgainCount: 1,
                    recommendCount: 1,
                    r5: 1,
                    r4: 0,
                    r3: 0,
                    r2: 1,
                    r1: 0
                }
            ];
        }
        if (p.some((stage) => stage.$project?.up)) {
            votePipelines.push(p);
            const myHashes = p[1].$project.up.$gt[0].$size.$setIntersection[1];
            return [
                { _id: reviewA, up: myHashes.includes(hashing.voteHash(voterId, reviewA)), down: false },
                { _id: reviewB, up: false, down: myHashes.includes(hashing.voteHash(voterId, reviewB)) }
            ];
        }
        reviewPipeline = p;
        return [
            {
                _id: reviewA,
                character_id: charId,
                hash_user: 'x',
                rating: 5,
                comment: 'a',
                date: new Date('2026-01-02T00:00:00Z'),
                upvotes: 3,
                downvotes: 1
            },
            {
                _id: reviewB,
                character_id: charId,
                hash_user: 'y',
                rating: 2,
                comment: 'b',
                date: new Date('2026-01-01T00:00:00Z'),
                upvotes: 0,
                downvotes: 2
            }
        ];
    });
    t.mock.method(ReviewModel, 'exists', async () => null);

    await withServer(buildTestApp(), async (baseUrl) => {
        const anon = await fetch(`${baseUrl}/api/reviews/${charId}/reviews?limit=1`);
        const anonBody = await anon.json();
        assert.equal(anonBody.reviews.length, 1);
        assert.equal(anonBody.hasMore, true);
        assert.ok(anonBody.nextCursor);
        assert.equal(anonBody.stats.totalReviews, 2);
        assert.equal(anonBody.stats.roundedAverage, 3.5);
        assert.deepEqual(anonBody.stats.dynamicRatings, [1, 0, 0, 1, 0]);
        assert.equal(anonBody.reviews[0].upvotes, 3);
        assert.equal(anonBody.reviews[0].userVote, null);
        assert.equal(votePipelines.length, 0, 'anonymous requests should not look up votes');
        assert.ok(JSON.stringify(reviewPipeline).includes('$size'));

        const signedIn = await fetch(`${baseUrl}/api/reviews/${charId}/reviews`, {
            headers: { 'x-test-user-id': voterId }
        });
        const body = await signedIn.json();
        assert.equal(votePipelines.length, 1, 'signed-in requests should resolve votes in a single aggregation');
        assert.equal(body.reviews[0].userVote, 'up');
        assert.equal(body.reviews[1].userVote, 'down');
        assert.equal(body.reviews[1].downvotes, 2);
        assert.equal(body.reviews[0].hash_user, undefined);
        assert.equal(body.hasOwnReview, false);

        const badCursor = await fetch(`${baseUrl}/api/reviews/${charId}/reviews?cursor=not-valid`);
        assert.equal(badCursor.status, 400);
    });
});

test('mod reports resolve authors in memory, keep dismisses all reports, and ban is idempotent', async (t) => {
    auth.clearAuthCaches();
    reviewsService.clearUsernameIndex();
    const authorId = 'user_author1';
    const reviewId = '64b7f0c2a1b2c3d4e5f60799';
    const roles = { user_mod1: 'mod', user_admin1: 'admin', user_target1: 'user' };
    let targetBanned = false;

    t.mock.method(clerkClient.users, 'getUser', async (id) => ({
        id,
        username: id === 'user_target1' ? 'Target' : id,
        banned: id === 'user_target1' ? targetBanned : false,
        publicMetadata: { role: roles[id] || 'user' }
    }));
    let banCalls = 0;
    t.mock.method(clerkClient.users, 'banUser', async () => {
        banCalls++;
        targetBanned = true;
    });
    t.mock.method(clerkClient.users, 'getUserList', async () => ({
        data: [{ id: 'user_target1', username: 'Target', publicMetadata: {}, emailAddresses: [] }],
        totalCount: 1
    }));
    t.mock.method(UserModel, 'updateOne', async () => ({ acknowledged: true }));
    t.mock.method(UserModel, 'find', () => cursorOf([{ clerkId: authorId, username: 'AuthorName' }]));

    t.mock.method(ReportModel, 'find', () => ({
        sort: () => ({
            limit: () => ({
                lean: async () => [
                    {
                        _id: '64b7f0c2a1b2c3d4e5f60aaa',
                        reviewId,
                        reason: 'Spam or Advertising',
                        characterName: 'Shin Sakura',
                        server: 'Faerie',
                        reviewContent: 'old text',
                        reporterUserId: 'user_reporter',
                        reporterUsername: 'Reporter',
                        timestamp: new Date()
                    }
                ]
            })
        })
    }));
    t.mock.method(ReportModel, 'countDocuments', async () => 250);
    t.mock.method(ReviewModel, 'find', () => ({
        lean: async () => [
            { _id: reviewId, global_user_hash: hashing.globalUserHash(authorId), comment: 'current text' }
        ]
    }));
    t.mock.method(ReportModel, 'findById', () => ({ lean: async () => ({ reviewId }) }));
    let deleteManyFilter = null;
    t.mock.method(ReportModel, 'deleteMany', async (filter) => {
        deleteManyFilter = filter;
        return { deletedCount: 3 };
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        const modHeaders = { 'Content-Type': 'application/json', 'x-test-user-id': 'user_mod1' };

        const reportsRes = await fetch(`${baseUrl}/api/mod/reports`, { headers: modHeaders });
        assert.equal(reportsRes.status, 200);
        const { reports, totalCount } = await reportsRes.json();
        assert.equal(totalCount, 250);
        assert.equal(reports[0].reviewOwnerUsername, 'AuthorName');
        assert.equal(reports[0].reviewContent, 'current text');
        assert.equal(reports[0].reporterUserId, undefined);

        const keepRes = await fetch(`${baseUrl}/api/mod/reports/64b7f0c2a1b2c3d4e5f60aaa`, {
            method: 'POST',
            headers: modHeaders,
            body: JSON.stringify({ action: 'keep' })
        });
        assert.equal(keepRes.status, 200);
        assert.deepEqual(deleteManyFilter, { reviewId });

        // Mods cannot look accounts up by email
        const emailSearch = await fetch(`${baseUrl}/api/mod/users?query=someone%40example.com`, {
            headers: modHeaders
        });
        assert.equal(emailSearch.status, 400);

        // Explicit desired state: banning twice only calls Clerk once
        for (let i = 0; i < 2; i++) {
            const banRes = await fetch(`${baseUrl}/api/mod/users/user_target1/toggle-ban`, {
                method: 'PATCH',
                headers: modHeaders,
                body: JSON.stringify({ banned: true })
            });
            assert.equal(banRes.status, 200);
            assert.equal((await banRes.json()).status, 'banned');
        }
        assert.equal(banCalls, 1);
    });
    auth.clearAuthCaches();
});

test('username index rebuilds once and answers lookups from memory', async (t) => {
    reviewsService.clearUsernameIndex();
    let scans = 0;
    t.mock.method(UserModel, 'find', () => {
        scans++;
        return cursorOf([
            { clerkId: 'user_one', username: 'One' },
            { clerkId: 'user_two', username: 'Two' }
        ]);
    });
    const h1 = hashing.globalUserHash('user_one');
    const h2 = hashing.globalUserHash('user_two');
    assert.equal(await reviewsService.findUsernameByGlobalHash(h1), 'One');
    assert.equal(await reviewsService.findUsernameByGlobalHash(h2), 'Two');
    assert.equal(scans, 1);

    reviewsService.noteUsername('user_three', 'Three');
    assert.equal(await reviewsService.findUsernameByGlobalHash(hashing.globalUserHash('user_three')), 'Three');
    reviewsService.forgetUsername('user_one');
    // Unknown hash within the min rebuild window does not trigger another scan
    assert.equal(await reviewsService.findUsernameByGlobalHash(h1), null);
    assert.equal(scans, 1);
    reviewsService.clearUsernameIndex();
});

test('recently deleted users are tracked so late webhooks cannot resurrect them', () => {
    auth.clearAuthCaches();
    assert.equal(auth.isRecentlyDeleted('user_gone1'), false);
    auth.markUserDeleted('user_gone1');
    assert.equal(auth.isRecentlyDeleted('user_gone1'), true);
    assert.equal(auth.isRecentlyBanned('user_gone1'), true);
    auth.clearAuthCaches();
});

test('character refresh stores sanitized portraits from the Lodestone', async (t) => {
    characters.clearCharacterCooldowns();
    setTestProxyUrls(t, 'http://proxy.test');
    mockProxyFetch(
        t,
        async () =>
            new Response(
                JSON.stringify({ Name: 'Shin Sakura', World: 'Faerie', Avatar: 'http://insecure.example/a.jpg' }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
    );
    let saved = null;
    t.mock.method(Character, 'findByIdAndUpdate', async (id, details) => {
        saved = details;
        return { _id: id, ...details };
    });
    const result = await characters.ensureCharacter('999', null);
    assert.equal(result.name, 'Shin Sakura');
    assert.equal(saved.portrait, '');
    characters.clearCharacterCooldowns();
});

test('hashing uses domain-separated HMAC-SHA256 v2 and supports legacy v1 dual-read and rotation', () => {
    const prevV1 = process.env.SALT_V1;
    const prevV2 = process.env.SALT_V2;
    const prevLegacy = process.env.ALLOW_LEGACY_HASHES;
    try {
        delete process.env.SALT_V1;
        delete process.env.SALT_V2;
        delete process.env.ALLOW_LEGACY_HASHES;

        const g2 = hashing.globalUserHash('user_abc');
        const g1 = hashing.legacyGlobalUserHash('user_abc');
        assert.ok(hashing.isV2Hash(g2));
        assert.ok(!hashing.isV2Hash(g1));
        assert.notEqual(g2, g1);

        // Domain separation: global vs character vs vote never collide even with crafted inputs
        assert.notEqual(hashing.globalUserHash('user_a\01'), hashing.characterUserHash('user_a', '1'));
        assert.notEqual(hashing.characterUserHash('user_a', 'r1'), hashing.voteHash('user_a', 'r1'));

        // Dual-read includes both v2 and v1
        assert.deepEqual(hashing.allGlobalUserHashes('user_abc'), [g2, g1]);

        // Ownership accepts both v2 and legacy v1
        const legacyReview = { character_id: '123', hash_user: hashing.legacyCharacterUserHash('user_abc', '123') };
        const v2Review = { character_id: '123', hash_user: hashing.characterUserHash('user_abc', '123') };
        assert.equal(hashing.isReviewOwner(legacyReview, 'user_abc'), true);
        assert.equal(hashing.isReviewOwner(v2Review, 'user_abc'), true);
        assert.equal(hashing.isReviewOwner(legacyReview, 'user_other'), false);

        // Key rotation: SALT_V1 + SALT_V2 keep v1 matching while issuing new v2 hashes
        process.env.SALT_V1 = process.env.SALT;
        process.env.SALT_V2 = 'brand-new-salt-v2';
        assert.notEqual(hashing.globalUserHash('user_abc'), g2);
        assert.equal(hashing.legacyGlobalUserHash('user_abc'), g1);
        assert.equal(hashing.isReviewOwner(legacyReview, 'user_abc'), true);

        // Disabling legacy hashes rejects v1 reviews
        process.env.ALLOW_LEGACY_HASHES = 'false';
        assert.equal(hashing.isReviewOwner(legacyReview, 'user_abc'), false);
        assert.deepEqual(hashing.allGlobalUserHashes('user_abc'), [hashing.globalUserHash('user_abc')]);
    } finally {
        if (prevV1 === undefined) delete process.env.SALT_V1;
        else process.env.SALT_V1 = prevV1;
        if (prevV2 === undefined) delete process.env.SALT_V2;
        else process.env.SALT_V2 = prevV2;
        if (prevLegacy === undefined) delete process.env.ALLOW_LEGACY_HASHES;
        else process.env.ALLOW_LEGACY_HASHES = prevLegacy;
    }
});

test('PUT /api/reviews/:id lazily upgrades legacy v1 hashes, preserves original date, sets editedAt, and resets votes', async (t) => {
    auth.clearAuthCaches();
    const userId = 'user_legacy1';
    const charId = '8165427';
    const reviewId = '64b7f0c2a1b2c3d4e5f60811';
    const originalDate = new Date('2025-06-01T12:00:00.000Z');

    t.mock.method(clerkClient.users, 'getUser', async () => ({ id: userId, banned: false }));

    let saved = false;
    const legacyDoc = {
        _id: reviewId,
        character_id: charId,
        hash_user: hashing.legacyCharacterUserHash(userId, charId),
        global_user_hash: hashing.legacyGlobalUserHash(userId),
        hashVersion: 1,
        rating: 1,
        comment: 'bad review',
        date: originalDate,
        editedAt: null,
        upvotedBy: ['v2:abc'],
        downvotedBy: ['v2:def', 'v2:ghi'],
        voteCount: 3,
        playAgain: false,
        recommend: false,
        contentType: 'Dungeon',
        async save() {
            saved = true;
        }
    };
    t.mock.method(ReviewModel, 'findById', async () => legacyDoc);

    await withServer(buildTestApp(), async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/reviews/${reviewId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'x-test-user-id': userId },
            body: JSON.stringify({
                rating: 5,
                reviewText: 'updated good review',
                playAgain: true,
                recommend: true,
                contentType: 'Raid'
            })
        });
        assert.equal(res.status, 200);
        assert.equal(saved, true);
        assert.equal(legacyDoc.hashVersion, hashing.CURRENT_HASH_VERSION);
        assert.equal(legacyDoc.hash_user, hashing.characterUserHash(userId, charId));
        assert.equal(legacyDoc.global_user_hash, hashing.globalUserHash(userId));
        assert.equal(legacyDoc.date, originalDate, 'original post date must be preserved');
        assert.ok(legacyDoc.editedAt instanceof Date);
        assert.deepEqual(legacyDoc.upvotedBy, []);
        assert.deepEqual(legacyDoc.downvotedBy, []);
        assert.equal(legacyDoc.voteCount, 0);
    });
});

test('MongoRateLimitStore falls back to memory when disconnected and uses atomic pipeline when connected', async (t) => {
    const store = new MongoRateLimitStore('test');
    store.init({ windowMs: 60_000 });
    t.after(() => store.shutdown());

    // Disconnected -> MemoryStore fallback
    const mem1 = await store.increment('127.0.0.1');
    const mem2 = await store.increment('127.0.0.1');
    assert.equal(mem1.totalHits, 1);
    assert.equal(mem2.totalHits, 2);

    // Connected -> Mongo atomic findOneAndUpdate with updatePipeline & returnDocument: 'after'
    const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    t.after(() => {
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete mongoose.connection.readyState;
    });

    let seenOpts = null;
    let seenFilter = null;
    t.mock.method(RateLimitHit, 'findOneAndUpdate', async (filter, update, opts) => {
        seenFilter = filter;
        seenOpts = opts;
        assert.ok(Array.isArray(update), 'expected aggregation update pipeline');
        return { _id: filter._id, hits: 3, expiresAt: new Date(Date.now() + 60_000) };
    });

    const dbRes = await store.increment('203.0.113.5');
    assert.deepEqual(seenFilter, { _id: 'test:203.0.113.5' });
    assert.equal(seenOpts.updatePipeline, true);
    assert.equal(seenOpts.returnDocument, 'after');
    assert.equal(seenOpts.upsert, true);
    assert.equal(dbRes.totalHits, 3);
    assert.ok(dbRes.resetTime instanceof Date);
});

test('normalizeEmail canonicalizes well-known provider aliases and leaves unknown domains intact', () => {
    assert.equal(normalizeEmail('A.lice+spam@googlemail.com'), 'alice@gmail.com');
    assert.equal(normalizeEmail('  a.l.i.c.e@GMAIL.COM '), 'alice@gmail.com');
    assert.equal(normalizeEmail('bob+alt@outlook.com'), 'bob@outlook.com');
    assert.equal(normalizeEmail('carol+tag@proton.me'), 'carol@proton.me');
    assert.equal(normalizeEmail('dave+1@icloud.com'), 'dave@icloud.com');
    assert.equal(normalizeEmail('f.irst+tag@custom-domain.org'), 'f.irst+tag@custom-domain.org');
    assert.deepEqual(emailLookupCandidates('A.lice+1@gmail.com'), ['alice@gmail.com', 'a.lice+1@gmail.com']);
});

test('FFXIV character search name and world allowlist reject junk while accepting all regions', () => {
    assert.equal(isValidSearchName("Y'shtola Rhul"), true);
    assert.equal(isValidSearchName('G-raha Tia'), true);
    assert.equal(isValidSearchName('"Shin Sakura"'), true);
    assert.equal(isValidSearchName('Shin'), true);
    assert.equal(isValidSearchName('One Two Three'), false);
    assert.equal(isValidSearchName('Bad123'), false);
    assert.equal(isValidSearchName('TooLongNameOver15Chars'), false);
    assert.equal(isValidSearchName('クラウド'), false);

    assert.equal(normalizeValidWorld(''), '');
    assert.equal(normalizeValidWorld('faerie'), 'Faerie');
    assert.equal(normalizeValidWorld('TONBERRY'), 'Tonberry'); // JP
    assert.equal(normalizeValidWorld('shiva'), 'Shiva'); // EU
    assert.equal(normalizeValidWorld('ravana'), 'Ravana'); // OC
    assert.equal(normalizeValidWorld('_dc_mana'), '_dc_Mana'); // JP DC
    assert.equal(normalizeValidWorld('NotARealWorld'), null);
    assert.equal(normalizeValidWorld('_dc_FakeDC'), null);
});

test('characterIndexFields and buildIndexedSuggestionQuery build lowercase B-tree prefix queries', () => {
    const playerRoutes = require('../routes/playerRoutes');
    assert.deepEqual(Character.characterIndexFields('Shin Sakura', 'Faerie (Aether)'), {
        firstLower: 'shin',
        lastLower: 'sakura',
        serverLower: 'faerie'
    });

    const oneWord = playerRoutes.buildIndexedSuggestionQuery('Shi', 'Faerie');
    assert.equal(oneWord.filter.serverLower, 'faerie');
    assert.ok(oneWord.filter.firstLower.test('shin'));
    assert.ok(!oneWord.filter.firstLower.test('kenshin'));

    const twoWords = playerRoutes.buildIndexedSuggestionQuery('Shin Sak', '');
    assert.equal(twoWords.filter.firstLower, 'shin');
    assert.ok(twoWords.filter.lastLower.test('sakura'));
    assert.equal(twoWords.filter.serverLower, undefined);
});

test('removeAllVotesForUser cleans indexed UserVote entries in O(K) without scanning all reviews', async (t) => {
    const UserVoteModel = require('../models/userVote');
    const prevSkip = process.env.SKIP_LEGACY_VOTE_SCAN;
    process.env.SKIP_LEGACY_VOTE_SCAN = 'true';
    t.after(() => {
        if (prevSkip === undefined) delete process.env.SKIP_LEGACY_VOTE_SCAN;
        else process.env.SKIP_LEGACY_VOTE_SCAN = prevSkip;
    });

    const reviewIds = ['64b7f0c2a1b2c3d4e5f60901', '64b7f0c2a1b2c3d4e5f60902'];
    t.mock.method(UserVoteModel, 'find', () => ({
        lean: async () => reviewIds.map((reviewId) => ({ reviewId }))
    }));

    let bulkOps = null;
    t.mock.method(ReviewModel, 'bulkWrite', async (ops) => {
        bulkOps = ops;
        return { modifiedCount: ops.length };
    });
    let deletedVoterFilter = null;
    t.mock.method(UserVoteModel, 'deleteMany', async (filter) => {
        deletedVoterFilter = filter;
        return { deletedCount: 2 };
    });

    const removed = await reviewsService.removeAllVotesForUser('user_deleted1');
    assert.equal(removed, 2);
    assert.equal(bulkOps.length, 2);
    assert.deepEqual(
        bulkOps.map((op) => op.updateOne.filter._id),
        reviewIds
    );
    assert.ok(Array.isArray(deletedVoterFilter.voterHash.$in));
});

test('PUT /api/reviews/:id upgrades v1 hashes even when Mongoose hydrates hashVersion to 2, and maps DocumentNotFoundError to 404', async (t) => {
    auth.clearAuthCaches();
    const userId = 'user_hydrated1';
    const charId = '8165427';
    const reviewId = '64b7f0c2a1b2c3d4e5f60812';

    t.mock.method(clerkClient.users, 'getUser', async () => ({ id: userId, banned: false }));

    let throwNotFound = false;
    const hydratedLegacyDoc = {
        _id: reviewId,
        character_id: charId,
        hash_user: hashing.legacyCharacterUserHash(userId, charId),
        global_user_hash: hashing.legacyGlobalUserHash(userId),
        // Simulates Mongoose 9 schema default hydrating missing hashVersion to 2 on a legacy v1 document
        hashVersion: 2,
        rating: 2,
        comment: 'old',
        date: new Date('2025-01-01T00:00:00Z'),
        editedAt: null,
        voteCount: 1,
        playAgain: false,
        recommend: false,
        contentType: 'Dungeon',
        async save() {
            if (throwNotFound) {
                const err = new Error('No document found');
                err.name = 'DocumentNotFoundError';
                throw err;
            }
        }
    };
    t.mock.method(ReviewModel, 'findById', async () => hydratedLegacyDoc);

    await withServer(buildTestApp(), async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/reviews/${reviewId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'x-test-user-id': userId },
            body: JSON.stringify({
                rating: 5,
                reviewText: 'upgraded cleanly',
                playAgain: true,
                recommend: true,
                contentType: 'Raid'
            })
        });
        assert.equal(res.status, 200);
        assert.equal(hydratedLegacyDoc.hash_user, hashing.characterUserHash(userId, charId));
        assert.equal(hydratedLegacyDoc.global_user_hash, hashing.globalUserHash(userId));

        throwNotFound = true;
        const deletedRes = await fetch(`${baseUrl}/api/reviews/${reviewId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'x-test-user-id': userId },
            body: JSON.stringify({
                rating: 4,
                reviewText: 'race with delete',
                playAgain: true,
                recommend: true,
                contentType: 'Raid'
            })
        });
        assert.equal(deletedRes.status, 404);
    });
});

test('hashing supports v2 -> v2 SALT rotation via SALT_V2_PREV', () => {
    const prevV2 = process.env.SALT_V2;
    const prevV2Prev = process.env.SALT_V2_PREV;
    const prevLegacy = process.env.ALLOW_LEGACY_HASHES;
    try {
        process.env.ALLOW_LEGACY_HASHES = 'false';
        process.env.SALT_V2 = 'old-v2-salt';
        delete process.env.SALT_V2_PREV;
        const oldReviewHash = hashing.characterUserHash('user_rot1', '123');
        const oldGlobalHash = hashing.globalUserHash('user_rot1');
        const oldVoteHash = hashing.voteHash('user_rot1', 'rev1');

        // Rotate to new v2 salt while keeping old v2 salt in SALT_V2_PREV
        process.env.SALT_V2_PREV = 'old-v2-salt';
        process.env.SALT_V2 = 'new-v2-salt';
        assert.equal(hashing.hasPrevSaltV2(), true);
        assert.notEqual(hashing.globalUserHash('user_rot1'), oldGlobalHash);
        assert.ok(hashing.allGlobalUserHashes('user_rot1').includes(oldGlobalHash));
        assert.ok(hashing.allVoteHashes('user_rot1', 'rev1').includes(oldVoteHash));
        assert.equal(hashing.isReviewOwner({ character_id: '123', hash_user: oldReviewHash }, 'user_rot1'), true);
    } finally {
        if (prevV2 === undefined) delete process.env.SALT_V2;
        else process.env.SALT_V2 = prevV2;
        if (prevV2Prev === undefined) delete process.env.SALT_V2_PREV;
        else process.env.SALT_V2_PREV = prevV2Prev;
        if (prevLegacy === undefined) delete process.env.ALLOW_LEGACY_HASHES;
        else process.env.ALLOW_LEGACY_HASHES = prevLegacy;
    }
});

test('MongoRateLimitStore retries once on E11000 and falls back to memory on transient Mongo errors', async (t) => {
    const store = new MongoRateLimitStore('resilience');
    store.init({ windowMs: 60_000 });
    t.after(() => store.shutdown());

    const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    t.after(() => {
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete mongoose.connection.readyState;
    });

    let calls = 0;
    t.mock.method(RateLimitHit, 'findOneAndUpdate', async () => {
        calls++;
        if (calls === 1) {
            const dup = new Error('E11000 duplicate key');
            dup.code = 11000;
            throw dup;
        }
        if (calls === 2) {
            return { _id: 'resilience:k1', hits: 1, expiresAt: new Date(Date.now() + 60_000) };
        }
        throw new Error('MongoNetworkError');
    });

    const retried = await store.increment('k1');
    assert.equal(calls, 2, 'should retry once on E11000');
    assert.equal(retried.totalHits, 1);

    const fallback = await store.increment('k2');
    assert.equal(fallback.totalHits, 1, 'transient error must fall back to MemoryStore instead of throwing');
});

test('data center filter (_dc_) works in suggest queries and junk names are rejected', async (t) => {
    assert.equal(isValidSearchName('---'), false);
    assert.equal(isValidSearchName("'''"), false);
    assert.equal(normalizeEmail('..+tag@gmail.com'), '..+tag@gmail.com');

    const indexedDc = playerRoutes.buildIndexedSuggestionQuery('Shin', '_dc_Aether');
    assert.ok(Array.isArray(indexedDc.filter.serverLower.$in));
    assert.ok(indexedDc.filter.serverLower.$in.includes('faerie'));
    assert.ok(!indexedDc.filter.serverLower.$in.includes('odin'));

    const legacyDc = playerRoutes.buildSuggestionQuery('Shin', '_dc_Aether');
    assert.ok(legacyDc.filter.server.test('Faerie (Aether)'));
    assert.ok(legacyDc.filter.server.test('Gilgamesh'));
    assert.ok(!legacyDc.filter.server.test('Odin (Light)'));

    let dbCalled = false;
    t.mock.method(Character, 'find', () => {
        dbCalled = true;
        return { sort: () => ({ limit: () => ({ lean: async () => [] }) }) };
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        const junkRes = await fetch(`${baseUrl}/api/players/suggest?q=---`);
        assert.equal(junkRes.status, 200);
        assert.deepEqual(await junkRes.json(), []);
        assert.equal(dbCalled, false, 'junk suggest queries should short-circuit before hitting MongoDB');
    });
});

test('GET /api/mod/users search for moderators queries local UserModel without email oracle', async (t) => {
    auth.clearAuthCaches();
    t.mock.method(clerkClient.users, 'getUser', async (id) => ({
        id,
        banned: false,
        publicMetadata: { role: 'mod' }
    }));

    let clerkListParams = null;
    t.mock.method(clerkClient.users, 'getUserList', async (params) => {
        clerkListParams = params;
        return {
            data: [{ id: 'user_local1', username: 'WarriorOne', banned: false, publicMetadata: { role: 'user' } }],
            totalCount: 1
        };
    });
    t.mock.method(UserModel, 'find', () => ({
        sort: () => ({
            skip: () => ({
                limit: () => ({
                    lean: async () => [{ clerkId: 'user_local1', username: 'WarriorOne', banned: false }]
                })
            })
        })
    }));
    t.mock.method(UserModel, 'countDocuments', async () => 1);

    await withServer(buildTestApp(), async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/mod/users?query=Warrior`, {
            headers: { 'x-test-user-id': 'user_mod_search' }
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.totalCount, 1);
        assert.equal(body.users[0].username, 'WarriorOne');
        assert.equal(body.users[0].email, undefined);
        assert.deepEqual(clerkListParams.userId, ['user_local1']);
    });
});

test('usernameIndex short-circuits empty lookups and preserves mutations during concurrent rebuild', async (t) => {
    reviewsService.clearUsernameIndex();
    let scans = 0;
    let releaseScan;
    const scanGate = new Promise((resolve) => {
        releaseScan = resolve;
    });

    t.mock.method(UserModel, 'find', () => {
        scans++;
        return {
            lean: () => ({
                batchSize: () => ({
                    cursor: () => ({
                        async *[Symbol.asyncIterator]() {
                            yield { clerkId: 'user_a', username: 'Alpha' };
                            await scanGate;
                            yield { clerkId: 'user_b', username: 'Beta' };
                        }
                    })
                })
            })
        };
    });

    // Empty hashes list must not scan MongoDB
    const emptyRes = await reviewsService.getUsernamesByGlobalHashes([]);
    assert.equal(emptyRes.size, 0);
    assert.equal(scans, 0);

    // Start rebuild, then mutate while scan is paused
    const pendingLookup = reviewsService.findUsernameByGlobalHash(hashing.globalUserHash('user_a'));
    await new Promise((resolve) => setImmediate(resolve));
    reviewsService.noteUsername('user_c', 'Charlie');
    reviewsService.forgetUsername('user_b');
    releaseScan();

    assert.equal(await pendingLookup, 'Alpha');
    assert.equal(await reviewsService.findUsernameByGlobalHash(hashing.globalUserHash('user_c')), 'Charlie');
    assert.equal(await reviewsService.findUsernameByGlobalHash(hashing.globalUserHash('user_b')), null);
    assert.equal(scans, 1);
    reviewsService.clearUsernameIndex();
});

test('probeProxyHealth checks /status with X-Api-Key on all proxies in parallel and falls back to / on 404', async (t) => {
    proxy.resetProxyBlockState();
    t.after(() => proxy.resetProxyBlockState());
    setTestProxyUrls(t, 'http://proxy1.test', 'http://proxy2.test');
    const prevKey = process.env.EXTERNAL_API_KEY;
    process.env.EXTERNAL_API_KEY = 'secret-key-123';
    t.after(() => {
        if (prevKey === undefined) delete process.env.EXTERNAL_API_KEY;
        else process.env.EXTERNAL_API_KEY = prevKey;
    });

    const requested = [];
    mockProxyFetch(t, async (url, opts) => {
        requested.push({ url: String(url), key: opts?.headers?.['X-Api-Key'] });
        if (String(url) === 'http://proxy1.test/status') {
            return new Response('OK', { status: 200 });
        }
        if (String(url) === 'http://proxy2.test/status') {
            return new Response('not found', { status: 404 });
        }
        if (String(url) === 'http://proxy2.test') {
            return new Response('OK', { status: 200 });
        }
        return new Response('RATE LIMITED', { status: 503 });
    });

    // Both proxies must be probed even when proxy1 succeeds (keeps proxy2 awake too)
    const statusOk = await proxy.probeProxyHealth(1000);
    assert.equal(statusOk, 'ONLINE');
    assert.deepEqual(
        requested.map((r) => r.url),
        ['http://proxy1.test/status', 'http://proxy2.test/status', 'http://proxy2.test']
    );
    assert.equal(requested[0].key, 'secret-key-123');
    assert.equal(requested[1].key, 'secret-key-123');

    // Rate-limited when all configured proxies return 503
    setTestProxyUrls(t, 'http://proxy.test');
    mockProxyFetch(t, async () => new Response('RATE LIMITED', { status: 503 }));
    const statusRateLimited = await proxy.probeProxyHealth(1000);
    assert.equal(statusRateLimited, 'RATE_LIMITED');
});

test('proxyHeaders omits X-Api-Key when EXTERNAL_API_KEY is unset and multi-proxy failover avoids false global block', async (t) => {
    proxy.resetProxyBlockState();
    t.after(() => proxy.resetProxyBlockState());
    setTestProxyUrls(t, 'http://proxy1.test', 'http://proxy2.test');
    const prevKey = process.env.EXTERNAL_API_KEY;
    delete process.env.EXTERNAL_API_KEY;
    t.after(() => {
        if (prevKey === undefined) delete process.env.EXTERNAL_API_KEY;
        else process.env.EXTERNAL_API_KEY = prevKey;
    });

    assert.deepEqual(proxy.proxyHeaders(), {});

    // Supports EXTERNAL_API_PROXY3+ in numeric order
    setTestProxyUrls(t, 'http://proxy1.test/', 'http://proxy2.test/', 'http://proxy3.test/');
    assert.deepEqual(proxy.proxyBaseUrls(), ['http://proxy1.test', 'http://proxy2.test', 'http://proxy3.test']);
    setTestProxyUrls(t, 'http://proxy1.test', 'http://proxy2.test');

    // proxy1 blocked, proxy2 offline -> does NOT persist global block pause
    mockProxyFetch(t, async (url) => {
        if (String(url).startsWith('http://proxy1.test')) {
            return new Response('blocked', {
                status: 503,
                headers: { 'X-Lodestone-Blocked': '1', 'Retry-After': '300' }
            });
        }
        throw new Error('connect ECONNREFUSED');
    });
    assert.equal(await proxy.probeProxyHealth(1000), 'BLOCKED');
    assert.equal(proxy.getBlockRemainingSeconds(), 0);

    // proxy1 blocked, proxy2 healthy -> fetchProxyJson fails over to proxy2 cleanly and caches proxy1's block
    proxy.resetProxyBlockState();
    const calls = [];
    mockProxyFetch(t, async (url) => {
        calls.push(String(url));
        if (String(url).startsWith('http://proxy1.test')) {
            return new Response('blocked', {
                status: 503,
                headers: { 'X-Lodestone-Blocked': '1', 'X-Lodestone-Block-Seconds': '300' }
            });
        }
        return Response.json({ results: [{ ID: 1 }], page: 1, totalPages: 1 });
    });
    const data = await proxy.fetchProxyJson('/character/search', { params: { name: 'Cloud' } });
    assert.equal(data.results.length, 1);
    assert.equal(proxy.getBlockRemainingSeconds(), 0);
    // Second request skips blocked proxy1 and hits proxy2 directly
    const data2 = await proxy.fetchProxyJson('/character/search', { params: { name: 'Tifa' } });
    assert.equal(data2.results.length, 1);
    assert.equal(calls.filter((u) => u.startsWith('http://proxy1.test')).length, 1);
    assert.equal(calls.filter((u) => u.startsWith('http://proxy2.test')).length, 2);

    // Legacy single-proxy block persisted in MongoDB does NOT lock out a multi-proxy setup
    proxy.resetProxyBlockState();
    const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    t.after(() => {
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete mongoose.connection.readyState;
    });
    const staleDoc = {
        lodestoneBlockedUntil: new Date(Date.now() + 300_000),
        lodestoneBlockStartedAt: new Date(Date.now() - 5000),
        lodestoneBlockPauses: 1
    };
    t.mock.method(StatsModel, 'findOne', () => ({ lean: async () => ({ ...staleDoc }) }));
    t.mock.method(StatsModel, 'findOneAndUpdate', async (_filter, update) => {
        if (update.$set) Object.assign(staleDoc, update.$set);
        return { ...staleDoc };
    });
    const data3 = await proxy.fetchProxyJson('/character/search', { params: { name: 'Aerith' } });
    assert.equal(data3.results.length, 1);
    assert.equal(staleDoc.lodestoneBlockedUntil, null, 'successful multi-proxy call clears stale DB block');

    // Both proxies blocked -> records global block using the shorter pause duration
    proxy.resetProxyBlockState();
    t.mock.method(StatsModel, 'findOne', () => ({ lean: async () => null }));
    mockProxyFetch(
        t,
        async (url) =>
            new Response('blocked', {
                status: 503,
                headers: {
                    'X-Lodestone-Blocked': '1',
                    'Retry-After': String(url).startsWith('http://proxy1.test') ? '60' : '600'
                }
            })
    );
    assert.equal(await proxy.probeProxyHealth(1000), 'BLOCKED');
    const remaining = proxy.getBlockRemainingSeconds();
    assert.ok(remaining > 0 && remaining <= 60, `expected <= 60s min pause, got ${remaining}`);
});

test('fetchProxyJson round-robins across all configured proxies and skips blocked ones evenly', async (t) => {
    proxy.resetProxyBlockState();
    t.after(() => proxy.resetProxyBlockState());
    setTestProxyUrls(t, 'http://proxy1.test', 'http://proxy2.test', 'http://proxy3.test');

    let blockProxy1 = false;
    const hitHosts = [];
    mockProxyFetch(t, async (url) => {
        const host = new URL(String(url)).origin;
        hitHosts.push(host);
        if (blockProxy1 && host === 'http://proxy1.test') {
            return new Response('blocked', {
                status: 503,
                headers: { 'X-Lodestone-Blocked': '1', 'X-Lodestone-Block-Seconds': '300' }
            });
        }
        return Response.json({ results: [], page: 1, totalPages: 1 });
    });

    // Rotates evenly across all 3 healthy proxies
    for (let i = 0; i < 4; i++) {
        await proxy.fetchProxyJson('/character/search', { params: { name: `Hero${i}` } });
    }
    assert.deepEqual(hitHosts, [
        'http://proxy1.test',
        'http://proxy2.test',
        'http://proxy3.test',
        'http://proxy1.test'
    ]);

    // When proxy1 gets blocked, failover succeeds and subsequent requests alternate evenly between proxy2 and proxy3
    hitHosts.length = 0;
    proxy.resetProxyBlockState();
    blockProxy1 = true;
    for (let i = 0; i < 4; i++) {
        await proxy.fetchProxyJson('/character/search', { params: { name: `Failover${i}` } });
    }
    assert.deepEqual(hitHosts, [
        'http://proxy1.test',
        'http://proxy2.test',
        'http://proxy3.test',
        'http://proxy2.test',
        'http://proxy3.test'
    ]);
});

test('proxy persists Lodestone block pause in MongoDB across restarts and reports BLOCKED status', async (t) => {
    proxy.resetProxyBlockState();
    t.after(() => proxy.resetProxyBlockState());
    setTestProxyUrls(t, 'http://proxy.test');

    const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    t.after(() => {
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete mongoose.connection.readyState;
    });

    const persistedDoc = {
        lodestoneBlockedUntil: null,
        lodestoneBlockStartedAt: null,
        lodestoneBlockPauses: 0,
        lastBlockDurationSec: null
    };
    t.mock.method(StatsModel, 'findOne', () => ({
        lean: async () => ({ ...persistedDoc })
    }));
    t.mock.method(StatsModel, 'findOneAndUpdate', async (_filter, update) => {
        if (update.$max?.lodestoneBlockedUntil) {
            persistedDoc.lodestoneBlockedUntil = update.$max.lodestoneBlockedUntil;
        }
        if (update.$set) {
            Object.assign(persistedDoc, update.$set);
        }
        return { ...persistedDoc };
    });

    let hits = 0;
    let shouldBlock = true;
    mockProxyFetch(t, async () => {
        hits++;
        if (shouldBlock) {
            return new Response('blocked', {
                status: 503,
                headers: { 'X-Lodestone-Blocked': '1', 'X-Lodestone-Block-Seconds': '300' }
            });
        }
        return Response.json({ results: [], page: 1, totalPages: 1 });
    });

    await assert.rejects(proxy.fetchProxyJson('/character/search', { params: { name: 'Cloud' } }), {
        code: 'LODESTONE_BLOCKED'
    });
    assert.equal(hits, 1);
    assert.ok(
        persistedDoc.lodestoneBlockedUntil && persistedDoc.lodestoneBlockedUntil.getTime() > Date.now() + 200_000
    );
    assert.ok(persistedDoc.lodestoneBlockStartedAt instanceof Date);
    assert.equal(persistedDoc.lodestoneBlockPauses, 1);
    assert.equal(await proxy.checkProxyHealth(), 'BLOCKED');

    // Simulate a Node server restart (wipes in-memory state); MongoDB restores the pause with 0 proxy hits
    proxy.resetProxyBlockState();
    await assert.rejects(proxy.fetchProxyJson('/character/search', { params: { name: 'Tifa' } }), {
        code: 'LODESTONE_BLOCKED'
    });
    assert.equal(hits, 1, 'hydrated block pause from MongoDB must prevent calling the proxy');
    assert.equal(await proxy.checkProxyHealth(), 'BLOCKED');
    assert.equal(proxy.getBlockMetrics().blockPauses, 1);
    assert.ok(proxy.getBlockMetrics().blockRemainingSeconds > 200);

    // Simulate pause expiry and recovery on the next normal request
    persistedDoc.lodestoneBlockedUntil = new Date(Date.now() - 1000);
    persistedDoc.lodestoneBlockStartedAt = new Date(Date.now() - 15_000);
    proxy.resetProxyBlockState();
    shouldBlock = false;
    await proxy.fetchProxyJson('/character/search', { params: { name: 'Aerith' } });
    assert.equal(hits, 2);
    const recovered = proxy.getBlockMetrics();
    assert.equal(recovered.blockRemainingSeconds, 0);
    assert.equal(recovered.blockPauses, 0);
    assert.ok(recovered.lastBlockDurationSec >= 14, `expected ~15s recorded, got ${recovered.lastBlockDurationSec}`);
    assert.equal(persistedDoc.lodestoneBlockStartedAt, null);
    assert.equal(persistedDoc.lastBlockDurationSec, recovered.lastBlockDurationSec);
});

test('GET /api/players/:id serves even stale stored characters with zero Lodestone calls', async (t) => {
    proxy.resetProxyBlockState();
    setTestProxyUrls(t, 'http://proxy.test');
    const veryOld = {
        _id: '5551234',
        name: 'Ancient Warrior',
        server: 'Faerie [Aether]',
        portrait: 'https://img2.finalfantasyxiv.com/f/old.jpg',
        updatedAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)
    };
    t.mock.method(Character, 'findById', async (id) => (id === '5551234' ? veryOld : null));
    let proxyHits = 0;
    mockProxyFetch(t, async () => {
        proxyHits++;
        return Response.json({});
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/players/5551234`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.name, 'Ancient Warrior');
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(proxyHits, 0, 'passive GET /api/players/:id must never trigger Lodestone requests');
    });
});

test('GET /api/characters?source=local answers partial searches from MongoDB with zero Lodestone calls', async (t) => {
    searchCache.clearSearchCache();
    proxy.resetProxyBlockState();
    t.after(() => proxy.resetProxyBlockState());
    setTestProxyUrls(t, 'http://proxy.test');
    const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    t.after(() => {
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete mongoose.connection.readyState;
    });

    t.mock.method(Character, 'findOne', () => ({ lean: async () => null }));
    t.mock.method(Character, 'find', () => ({
        sort: () => ({
            skip: () => ({
                limit: () => ({
                    lean: async () => [
                        {
                            _id: '8165427',
                            name: 'Zeke Waff',
                            server: 'Faerie [Aether]',
                            portrait: 'https://img2.finalfantasyxiv.com/f/z.jpg'
                        }
                    ]
                })
            })
        })
    }));
    t.mock.method(Character, 'countDocuments', async () => 1);
    t.mock.method(Character, 'bulkWrite', async () => ({}));
    t.mock.method(SearchCacheModel, 'findOne', () => ({ lean: async () => null }));
    t.mock.method(SearchCacheModel, 'findOneAndUpdate', async () => ({}));
    t.mock.method(StatsModel, 'findOne', () => ({ lean: async () => null }));

    let proxyCalls = 0;
    mockProxyFetch(t, async () => {
        proxyCalls++;
        return Response.json({
            results: [{ ID: 9001, Name: 'Zeke Waff', World: 'Odin [Light]', Avatar: '' }],
            page: 1,
            totalPages: 1
        });
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        const localRes = await fetch(`${baseUrl}/api/characters?name=zeke&world=Faerie&page=1&source=local`);
        assert.equal(localRes.status, 200);
        const localBody = await localRes.json();
        assert.equal(localBody.source, 'local');
        assert.equal(localBody.results.length, 1);
        assert.equal(localBody.results[0].ID, '8165427');
        assert.equal(proxyCalls, 0, 'source=local must never hit the Lodestone proxy');

        const remoteRes = await fetch(`${baseUrl}/api/characters?name=zeke&world=Faerie&page=1&source=lodestone`);
        assert.equal(remoteRes.status, 200);
        const remoteBody = await remoteRes.json();
        assert.equal(remoteBody.source, 'lodestone');
        assert.equal(remoteBody.results[0].ID, 9001);
        assert.equal(proxyCalls, 1, 'explicit source=lodestone fetches from the proxy');
    });
    searchCache.clearSearchCache();
});

test('GET /api/players/lookup/:id checks MongoDB first, fetches missing IDs from Lodestone, and caches 404s', async (t) => {
    characters.clearCharacterCooldowns();
    proxy.resetProxyBlockState();
    t.after(() => {
        characters.clearCharacterCooldowns();
        proxy.resetProxyBlockState();
    });
    setTestProxyUrls(t, 'http://proxy.test');

    const stored = new Map([
        [
            '8165427',
            {
                _id: '8165427',
                name: 'Shin Sakura',
                server: 'Faerie [Aether]',
                portrait: 'https://img2.finalfantasyxiv.com/f/a.jpg'
            }
        ]
    ]);
    t.mock.method(Character, 'findById', async (id) => stored.get(id) || null);
    t.mock.method(Character, 'findByIdAndUpdate', async (id, details) => {
        const doc = { _id: id, ...details, updatedAt: new Date() };
        stored.set(id, doc);
        return doc;
    });

    let proxyCalls = 0;
    mockProxyFetch(t, async (url) => {
        proxyCalls++;
        if (String(url).includes('/character/777777')) {
            return Response.json({
                ID: 777777,
                Name: 'Fresh Adventurer',
                World: 'Cactuar [Aether]',
                Avatar: 'https://img2.finalfantasyxiv.com/f/new.jpg'
            });
        }
        return new Response('not found', { status: 404 });
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        // Invalid ID -> 400, 0 proxy calls
        const bad = await fetch(`${baseUrl}/api/players/lookup/notanid`);
        assert.equal(bad.status, 400);
        assert.equal(proxyCalls, 0);

        // Already stored -> 200, 0 proxy calls
        const hit = await fetch(`${baseUrl}/api/players/lookup/8165427`);
        assert.equal(hit.status, 200);
        assert.equal((await hit.json()).name, 'Shin Sakura');
        assert.equal(proxyCalls, 0);

        // Not stored yet, exists on Lodestone -> 200, 1 proxy call, stored for next time
        const fetched = await fetch(`${baseUrl}/api/players/lookup/777777`);
        assert.equal(fetched.status, 200);
        assert.equal((await fetched.json()).name, 'Fresh Adventurer');
        assert.equal(proxyCalls, 1);

        const cached = await fetch(`${baseUrl}/api/players/lookup/777777`);
        assert.equal(cached.status, 200);
        assert.equal(proxyCalls, 1, 'second lookup should be served from MongoDB');

        // Not found on Lodestone -> 404 and negatively cached
        const miss1 = await fetch(`${baseUrl}/api/players/lookup/404404`);
        assert.equal(miss1.status, 404);
        assert.equal(proxyCalls, 2);
        const miss2 = await fetch(`${baseUrl}/api/players/lookup/404404`);
        assert.equal(miss2.status, 404);
        assert.equal(proxyCalls, 2, 'repeated 404 ID should hit negative cache');
    });
});

test('GET /api/characters rejects 1-letter names and seeds all discovered characters into MongoDB', async (t) => {
    searchCache.clearSearchCache();
    proxy.resetProxyBlockState();
    t.after(() => proxy.resetProxyBlockState());
    setTestProxyUrls(t, 'http://proxy.test');
    const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    t.after(() => {
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete mongoose.connection.readyState;
    });

    t.mock.method(Character, 'findOne', () => ({ lean: async () => null }));
    t.mock.method(SearchCacheModel, 'findOne', () => ({ lean: async () => null }));
    t.mock.method(SearchCacheModel, 'findOneAndUpdate', async () => ({}));
    t.mock.method(StatsModel, 'findOne', () => ({ lean: async () => null }));

    let upsertedIds = [];
    t.mock.method(Character, 'bulkWrite', async (ops) => {
        upsertedIds = ops.map((op) => op.updateOne.filter._id);
        return {};
    });

    mockProxyFetch(t, async () =>
        Response.json({
            results: [{ ID: 1001, Name: 'Shin Sakura', World: 'Faerie [Aether]', Avatar: '' }],
            discovered: [
                { ID: 1001, Name: 'Shin Sakura', World: 'Faerie [Aether]', Avatar: '' },
                { ID: 1002, Name: 'Sakura Shin', World: 'Faerie [Aether]', Avatar: '' }
            ],
            page: 1,
            totalPages: 1
        })
    );

    await withServer(buildTestApp(), async (baseUrl) => {
        // 1-letter search is rejected with 400
        const tooShort = await fetch(`${baseUrl}/api/characters?name=a&world=Faerie`);
        assert.equal(tooShort.status, 400);

        const res = await fetch(`${baseUrl}/api/characters?name=Shin&world=Faerie`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.results.length, 1, 'client response should keep only filtered matches');
        assert.equal(body.discovered, undefined, 'discovered must not be leaked to the browser');
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(upsertedIds, ['1001', '1002'], 'all discovered characters should be seeded in MongoDB');
    });
    searchCache.clearSearchCache();
});

test('GET /api/players/recent returns deduplicated recently reviewed players from MongoDB and caches 60s', async (t) => {
    playerRoutes.clearRecentPlayersCache();
    t.after(() => playerRoutes.clearRecentPlayersCache());

    let reviewScans = 0;
    t.mock.method(ReviewModel, 'find', () => {
        reviewScans++;
        return {
            sort: () => ({
                limit: () => ({
                    lean: async () => [
                        {
                            character_id: '101',
                            character_name: 'Alice',
                            server: 'Faerie',
                            date: new Date('2026-12-27T12:00:00Z')
                        },
                        {
                            character_id: '101',
                            character_name: 'Alice',
                            server: 'Faerie',
                            date: new Date('2026-12-26T12:00:00Z')
                        },
                        {
                            character_id: '202',
                            character_name: 'Bob',
                            server: 'Odin',
                            date: new Date('2026-12-25T12:00:00Z')
                        }
                    ]
                })
            })
        };
    });
    t.mock.method(Character, 'find', () => ({
        lean: async () => [
            {
                _id: '101',
                name: 'Alice One',
                server: 'Faerie [Aether]',
                portrait: 'https://img2.finalfantasyxiv.com/f/a.jpg'
            }
        ]
    }));
    t.mock.method(ReviewModel, 'aggregate', async () => [
        { characterId: '101', rating: 4.5, reviewCount: 2 },
        { characterId: '202', rating: 3.0, reviewCount: 1 }
    ]);

    await withServer(buildTestApp(), async (baseUrl) => {
        const res1 = await fetch(`${baseUrl}/api/players/recent`);
        assert.equal(res1.status, 200);
        const list = await res1.json();
        assert.equal(list.length, 2);
        assert.equal(list[0].id, '101');
        assert.equal(list[0].name, 'Alice One');
        assert.equal(list[0].rating, 4.5);
        assert.equal(list[1].id, '202');
        assert.equal(list[1].name, 'Bob');

        // Second call within 60s hits memory cache
        const res2 = await fetch(`${baseUrl}/api/players/recent`);
        assert.equal(res2.status, 200);
        assert.equal(reviewScans, 1);
    });
});
