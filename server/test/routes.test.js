const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.SALT = process.env.SALT || 'integration-test-salt';
process.env.CLERK_SECRET_KEY = process.env.CLERK_SECRET_KEY || 'sk_test_unit_mock_key';

const express = require('express');
const mongoose = require('mongoose');
const { clerkClient } = require('@clerk/express');

const ReviewModel = require('../models/reviews');
const Character = require('../models/players');
const ReportModel = require('../models/report');
const StatsModel = require('../models/stats');
const UserModel = require('../models/users');
const reviewRoutes = require('../routes/reviewRoutes');
const playerRoutes = require('../routes/playerRoutes');
const modRoutes = require('../routes/modRoutes');
const adminRoutes = require('../routes/adminRoutes');
const auth = require('../middleware/auth');
const hashing = require('../utils/hashing');
const { pruneUnreviewedCharacters, CharacterLookupError } = require('../services/characters');
const proxyService = require('../services/proxy');

function buildTestApp() {
    const app = express();
    app.use(express.json());
    // Inject test auth context in place of Clerk's JWT middleware
    app.use((req, res, next) => {
        const userId = req.headers['x-test-user-id'] || null;
        const banned = req.headers['x-test-banned'] === 'true';
        req.auth = () => ({
            userId,
            sessionClaims: { banned },
            tokenType: 'session_token'
        });
        next();
    });

    app.use('/api/reviews', reviewRoutes);
    app.use('/api/players', playerRoutes);
    app.use('/api/mod', auth.requireRole('mod', 'admin'), modRoutes);
    app.use('/api/admin', auth.requireRole('admin'), adminRoutes);

    // Same centralized Express 5 error handler as server/index.js
    app.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        if (err?.expose && Number.isInteger(err.status) && err.status >= 400 && err.status < 600) {
            return res.status(err.status).json({ error: err.message });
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

test('GET /api/reviews/:characterId/mine recovers existing review for edit mode without leaking hashes', async (t) => {
    auth.clearAuthCaches();
    const userId = 'user_editor123';
    const charId = '8165427';
    const reviewId = '64b7f0c2a1b2c3d4e5f60718';

    t.mock.method(clerkClient.users, 'getUser', async () => ({ id: userId, banned: false }));

    let storedReview = {
        _id: reviewId,
        hash_user: hashing.characterUserHash(userId, charId),
        global_user_hash: hashing.globalUserHash(userId),
        character_id: charId,
        character_name: 'Shin Sakura',
        server: 'Faerie',
        rating: 5,
        comment: 'Great tank!',
        playAgain: true,
        recommend: true,
        contentType: 'Raid',
        date: new Date('2026-01-01T00:00:00.000Z'),
        upvotedBy: [],
        downvotedBy: []
    };

    t.mock.method(ReviewModel, 'findOne', (query) => ({
        lean: async () => {
            if (!storedReview) return null;
            const matcher = query.hash_user;
            const matches =
                typeof matcher === 'string'
                    ? matcher === storedReview.hash_user
                    : Array.isArray(matcher?.$in) && matcher.$in.includes(storedReview.hash_user);
            return matches ? storedReview : null;
        }
    }));

    await withServer(buildTestApp(), async (baseUrl) => {
        // Unauthenticated returns 401
        const unauthRes = await fetch(`${baseUrl}/api/reviews/${charId}/mine`);
        assert.equal(unauthRes.status, 401);

        // Authenticated returns the existing review with public fields only
        const foundRes = await fetch(`${baseUrl}/api/reviews/${charId}/mine`, {
            headers: { 'x-test-user-id': userId }
        });
        assert.equal(foundRes.status, 200);
        const foundBody = await foundRes.json();
        assert.equal(foundBody.review.id, reviewId);
        assert.equal(foundBody.review.rating, 5);
        assert.equal(foundBody.review.isOwner, true);
        assert.equal(foundBody.review.hash_user, undefined);
        assert.equal(foundBody.review.global_user_hash, undefined);

        // When no review exists for this character, returns { review: null }
        storedReview = null;
        const emptyRes = await fetch(`${baseUrl}/api/reviews/${charId}/mine`, {
            headers: { 'x-test-user-id': userId }
        });
        assert.equal(emptyRes.status, 200);
        assert.deepEqual(await emptyRes.json(), { review: null });
    });
});

test('POST /api/reviews enforces ban status, duplicate prevention, and valid creation', async (t) => {
    auth.clearAuthCaches();
    const userId = 'user_reviewer1';
    const bannedUserId = 'user_banned99';
    const charId = '8165427';

    t.mock.method(clerkClient.users, 'getUser', async (id) => ({
        id,
        banned: id === bannedUserId
    }));

    let existsResult = false;
    t.mock.method(ReviewModel, 'exists', async () => existsResult);
    t.mock.method(Character, 'findById', async () => ({
        _id: charId,
        name: 'Shin Sakura',
        server: 'Faerie',
        updatedAt: new Date()
    }));
    let createdDoc = null;
    t.mock.method(ReviewModel, 'create', async (doc) => {
        createdDoc = doc;
        return doc;
    });

    const payload = {
        characterId: charId,
        rating: 5,
        reviewText: 'Super friendly healer',
        playAgain: true,
        recommend: true,
        contentType: 'Dungeon'
    };

    await withServer(buildTestApp(), async (baseUrl) => {
        // Banned account is rejected with 403
        const bannedRes = await fetch(`${baseUrl}/api/reviews`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-test-user-id': bannedUserId },
            body: JSON.stringify(payload)
        });
        assert.equal(bannedRes.status, 403);

        // Valid creation succeeds with 201 and stores Lodestone character metadata
        const createRes = await fetch(`${baseUrl}/api/reviews`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-test-user-id': userId },
            body: JSON.stringify(payload)
        });
        assert.equal(createRes.status, 201);
        assert.equal(createdDoc.character_name, 'Shin Sakura');
        assert.equal(createdDoc.server, 'Faerie');

        // Duplicate review returns 409
        existsResult = true;
        const dupRes = await fetch(`${baseUrl}/api/reviews`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-test-user-id': userId },
            body: JSON.stringify(payload)
        });
        assert.equal(dupRes.status, 409);
    });
});

test('PATCH /api/reviews/:id/vote blocks self-voting and handles concurrent deletion', async (t) => {
    auth.clearAuthCaches();
    const ownerId = 'user_owner1';
    const voterId = 'user_voter2';
    const reviewId = '64b7f0c2a1b2c3d4e5f60719';
    const charId = '8165427';

    t.mock.method(clerkClient.users, 'getUser', async (id) => ({ id, banned: false }));
    t.mock.method(ReviewModel, 'findById', () => ({
        lean: async () => ({
            _id: reviewId,
            character_id: charId,
            hash_user: hashing.characterUserHash(ownerId, charId)
        })
    }));
    t.mock.method(ReviewModel, 'findByIdAndUpdate', async () => null);

    await withServer(buildTestApp(), async (baseUrl) => {
        // Owner cannot vote on their own review
        const selfVoteRes = await fetch(`${baseUrl}/api/reviews/${reviewId}/vote`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'x-test-user-id': ownerId },
            body: JSON.stringify({ voteType: 'up' })
        });
        assert.equal(selfVoteRes.status, 403);

        // Concurrent deletion (findByIdAndUpdate returns null) returns 404 instead of 500
        const deletedRes = await fetch(`${baseUrl}/api/reviews/${reviewId}/vote`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'x-test-user-id': voterId },
            body: JSON.stringify({ voteType: 'up' })
        });
        assert.equal(deletedRes.status, 404);
    });
});

test('GET /api/players/suggest and GET /api/players/:id return ranked suggestions and handle missing IDs', async (t) => {
    t.mock.method(Character, 'find', () => ({
        sort: () => ({
            limit: () => ({
                lean: async () => [
                    { _id: '100', name: 'Shin Sakuraba', server: 'Odin', portrait: '' },
                    { _id: '200', name: 'Shin Sakura', server: 'Faerie', portrait: 'https://img.test/a.jpg' }
                ]
            })
        })
    }));
    t.mock.method(ReviewModel, 'aggregate', async () => [{ characterId: '200', rating: 4.8, reviewCount: 3 }]);
    t.mock.method(Character, 'findById', async (id) => {
        if (id === '200') {
            return { _id: '200', name: 'Shin Sakura', server: 'Faerie', portrait: '', updatedAt: new Date() };
        }
        return null;
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        const suggestRes = await fetch(`${baseUrl}/api/players/suggest?q=shin+sakura`);
        assert.equal(suggestRes.status, 200);
        const suggestions = await suggestRes.json();
        assert.equal(suggestions.length, 2);
        assert.equal(suggestions[0].id, '200');
        assert.equal(suggestions[0].rating, 4.8);
        assert.equal(suggestions[1].id, '100');
        assert.equal(suggestions[1].rating, 0);

        const missingRes = await fetch(`${baseUrl}/api/players/9999999`);
        assert.equal(missingRes.status, 404);

        const knownRes = await fetch(`${baseUrl}/api/players/200`);
        assert.equal(knownRes.status, 200);
        const player = await knownRes.json();
        assert.equal(player.name, 'Shin Sakura');
    });
});

test('Mod/Admin routes enforce RBAC, hide emails from mods, cache role lookups, and invalidate on role change', async (t) => {
    auth.clearAuthCaches();
    const roles = {
        user_regular1: 'user',
        user_mod1: 'mod',
        user_admin1: 'admin',
        user_target1: 'user'
    };

    let getUserCalls = 0;
    t.mock.method(clerkClient.users, 'getUser', async (id) => {
        getUserCalls++;
        return {
            id,
            banned: false,
            publicMetadata: { role: roles[id] || 'user' },
            emailAddresses: [{ emailAddress: `${id}@example.com` }]
        };
    });
    t.mock.method(clerkClient.users, 'getUserList', async () => ({
        data: [
            {
                id: 'user_target1',
                username: 'TargetPlayer',
                banned: false,
                publicMetadata: { role: 'user' },
                emailAddresses: [{ emailAddress: 'private@example.com' }]
            }
        ],
        totalCount: 1
    }));
    t.mock.method(clerkClient.users, 'updateUserMetadata', async (id, meta) => {
        roles[id] = meta.publicMetadata.role;
    });
    t.mock.method(clerkClient.users, 'getCount', async () => 42);
    t.mock.method(StatsModel, 'findOne', () => ({ lean: async () => ({ totalLookups: 10, cacheHits: 5 }) }));
    t.mock.method(ReportModel, 'estimatedDocumentCount', async () => 2);
    t.mock.method(ReviewModel, 'estimatedDocumentCount', async () => 15);
    t.mock.method(proxyService, 'checkProxyHealth', async () => 'ONLINE');
    t.mock.method(UserModel, 'updateOne', async () => ({ acknowledged: true }));

    await withServer(buildTestApp(), async (baseUrl) => {
        // Regular user is denied mod endpoints
        const deniedRes = await fetch(`${baseUrl}/api/mod/users`, {
            headers: { 'x-test-user-id': 'user_regular1' }
        });
        assert.equal(deniedRes.status, 403);

        // Mod can list users, never receives email field, and 2nd request reuses 10s role cache
        getUserCalls = 0;
        const modUsersRes1 = await fetch(`${baseUrl}/api/mod/users`, {
            headers: { 'x-test-user-id': 'user_mod1' }
        });
        assert.equal(modUsersRes1.status, 200);
        const modUsersBody = await modUsersRes1.json();
        assert.equal(modUsersBody.users[0].email, undefined);

        const modUsersRes2 = await fetch(`${baseUrl}/api/mod/users`, {
            headers: { 'x-test-user-id': 'user_mod1' }
        });
        assert.equal(modUsersRes2.status, 200);
        assert.equal(getUserCalls, 1, 'requireRole should cache role lookup within 10s');

        // Mod is blocked from /api/admin/stats
        const modAdminRes = await fetch(`${baseUrl}/api/admin/stats`, {
            headers: { 'x-test-user-id': 'user_mod1' }
        });
        assert.equal(modAdminRes.status, 403);

        // Admin receives emails on /api/mod/users and can access /api/admin/stats
        const adminUsersRes = await fetch(`${baseUrl}/api/mod/users`, {
            headers: { 'x-test-user-id': 'user_admin1' }
        });
        assert.equal(adminUsersRes.status, 200);
        const adminUsersBody = await adminUsersRes.json();
        assert.equal(adminUsersBody.users[0].email, 'private@example.com');

        // Role change invalidates the target user's cached role immediately
        const roleChangeRes = await fetch(`${baseUrl}/api/mod/users/user_target1/change-role`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'x-test-user-id': 'user_admin1' },
            body: JSON.stringify({ role: 'mod' })
        });
        assert.equal(roleChangeRes.status, 200);
        assert.equal(roles.user_target1, 'mod');

        const promotedModRes = await fetch(`${baseUrl}/api/mod/users`, {
            headers: { 'x-test-user-id': 'user_target1' }
        });
        assert.equal(promotedModRes.status, 200);

        const statsRes = await fetch(`${baseUrl}/api/admin/stats`, {
            headers: { 'x-test-user-id': 'user_admin1' }
        });
        assert.equal(statsRes.status, 200);
        const stats = await statsRes.json();
        assert.equal(stats.totalUsers, 42);
        assert.equal(stats.totalReviews, 15);
    });
});

test('Express 5 error middleware hides unexpected errors (even with .status) and exposes CharacterLookupError', async (t) => {
    t.mock.method(Character, 'findById', async (id) => {
        if (id === '500') {
            const upstreamErr = new Error('sensitive upstream error');
            upstreamErr.status = 401;
            throw upstreamErr;
        }
        throw new CharacterLookupError('Character not found on the Lodestone.', 404);
    });

    await withServer(buildTestApp(), async (baseUrl) => {
        const internalErrRes = await fetch(`${baseUrl}/api/players/500`);
        assert.equal(internalErrRes.status, 500);
        assert.deepEqual(await internalErrRes.json(), { error: 'Internal server error.' });

        const exposedErrRes = await fetch(`${baseUrl}/api/players/404`);
        assert.equal(exposedErrRes.status, 404);
        assert.deepEqual(await exposedErrRes.json(), { error: 'Character not found on the Lodestone.' });
    });
});

test('pruneUnreviewedCharacters paginates past reviewed chars and re-checks cutoff on delete', async (t) => {
    const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    t.after(() => {
        if (origReadyState) {
            Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        } else {
            delete mongoose.connection.readyState;
        }
    });

    t.mock.method(Character, 'find', () => ({
        sort: () => ({
            limit: () => ({
                lean: async () => [{ _id: '1' }, { _id: '2' }, { _id: '3' }]
            })
        })
    }));
    t.mock.method(ReviewModel, 'distinct', async () => ['2']);

    let deletedFilter = null;
    t.mock.method(Character, 'deleteMany', async (filter) => {
        deletedFilter = filter;
        return { deletedCount: filter._id.$in.length };
    });

    const deletedCount = await pruneUnreviewedCharacters(60 * 24 * 60 * 60 * 1000);
    assert.equal(deletedCount, 2);
    assert.deepEqual(deletedFilter._id, { $in: ['1', '3'] });
    assert.ok(deletedFilter.updatedAt.$lt instanceof Date);
});
