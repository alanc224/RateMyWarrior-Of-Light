const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.SALT = process.env.SALT || 'unit-test-salt';

const validation = require('../utils/validation');
const hashing = require('../utils/hashing');
const auth = require('../middleware/auth');
const rateLimits = require('../middleware/rateLimits');
const searchCache = require('../services/searchCache');
const { usernameFor } = require('../services/clerk');
const express = require('express');

test('parseReviewFields accepts valid reviews and rejects invalid payloads', () => {
    const valid = {
        rating: 4,
        reviewText: ' Great healer ',
        playAgain: true,
        recommend: false,
        contentType: 'Raid'
    };
    assert.deepEqual(validation.parseReviewFields(valid).value, {
        rating: 4,
        comment: 'Great healer',
        playAgain: true,
        recommend: false,
        contentType: 'Raid'
    });

    const invalidPayloads = [
        { ...valid, rating: 99 },
        { ...valid, rating: 0 },
        { ...valid, rating: 4.5 },
        { ...valid, rating: 'abc' },
        { ...valid, rating: true },
        { ...valid, rating: [5] },
        { ...valid, rating: '' },
        { ...valid, reviewText: 'x'.repeat(351) },
        { ...valid, reviewText: '   ' },
        { ...valid, playAgain: 'yes' },
        { ...valid, contentType: 'PvP' },
        {}
    ];
    for (const bad of invalidPayloads) {
        assert.ok(validation.parseReviewFields(bad).error);
    }
});

test('ID validators reject injection objects and malformed strings', () => {
    assert.ok(validation.isValidCharacterId('31688528'));
    assert.ok(validation.isValidCharacterId(31688528));
    assert.ok(!validation.isValidCharacterId('0'));
    assert.ok(!validation.isValidCharacterId('08165427'));
    assert.ok(!validation.isValidCharacterId({ $ne: null }));
    assert.ok(!validation.isValidCharacterId('12a'));
    assert.ok(!validation.isValidCharacterId(''));

    assert.ok(validation.isValidObjectId('64b7f0c2a1b2c3d4e5f60718'));
    assert.ok(!validation.isValidObjectId('nope'));
    assert.ok(!validation.isValidObjectId({}));

    assert.ok(validation.isValidClerkUserId('user_2abcXYZ'));
    assert.ok(!validation.isValidClerkUserId('admin'));
});

test('hashing produces unlinkable per-review vote hashes and trimmed character hashes', () => {
    assert.notEqual(hashing.voteHash('user_a', 'r1'), hashing.voteHash('user_a', 'r2'));
    assert.notEqual(hashing.voteHash('user_a', 'r1'), hashing.voteHash('user_b', 'r1'));
    assert.equal(hashing.characterUserHash('user_a', ' 123 '), hashing.characterUserHash('user_a', '123'));
});

test('ban cache tracks and clears banned user IDs', () => {
    assert.equal(auth.isRecentlyBanned('user_test123'), false);
    auth.markUserBanned('user_test123');
    assert.equal(auth.isRecentlyBanned('user_test123'), true);
    auth.markUserUnbanned('user_test123');
    assert.equal(auth.isRecentlyBanned('user_test123'), false);
});

test('rate limit key ignores spoofed CF-Connecting-IP header', () => {
    const reqA = { ip: '203.0.113.10', headers: { 'cf-connecting-ip': '198.51.100.1' } };
    const reqB = { ip: '203.0.113.10', headers: { 'cf-connecting-ip': '198.51.100.2' } };
    assert.equal(rateLimits.clientIpKey(reqA), rateLimits.clientIpKey(reqB));
    assert.equal(rateLimits.clientIpKey(reqA), '203.0.113.10');
});

test('parseTrustProxy handles boolean false and numeric values safely in Express 5', () => {
    const { parseTrustProxy } = require('../index');
    assert.equal(parseTrustProxy(undefined), 1);
    assert.equal(parseTrustProxy('   '), 1);
    assert.equal(parseTrustProxy('FALSE'), false);
    assert.equal(parseTrustProxy('TRUE'), true);
    assert.equal(parseTrustProxy('2'), 2);
    assert.equal(parseTrustProxy('0'), 0);

    const testApp = express();
    assert.doesNotThrow(() => testApp.set('trust proxy', parseTrustProxy('false')));
});

test('searchCache evicts oldest entries, respects TTL, and isolates cache keys', () => {
    searchCache.clearSearchCache();
    const k1 = searchCache.makeSearchCacheKey('a-b', 'c', 1);
    const k2 = searchCache.makeSearchCacheKey('a', 'b-c', 1);
    const k3 = searchCache.makeSearchCacheKey('a-b', 'c', 2);
    assert.notEqual(k1, k2);
    assert.notEqual(k1, k3);

    searchCache.setCachedSearch('k1', [1], 60_000, 2);
    searchCache.setCachedSearch('k2', [2], 60_000, 2);
    searchCache.setCachedSearch('k3', [3], 60_000, 2);
    assert.equal(searchCache.getCachedSearch('k1'), null);
    assert.deepEqual(searchCache.getCachedSearch('k2'), [2]);
    assert.deepEqual(searchCache.getCachedSearch('k3'), [3]);

    searchCache.setCachedSearch('expired', [9], -1, 10);
    assert.equal(searchCache.getCachedSearch('expired'), null);
    searchCache.clearSearchCache();
});

test('usernameFor never falls back to an email address', () => {
    assert.equal(usernameFor({ id: 'user_abcde12345', username: 'wol' }), 'wol');
    assert.equal(usernameFor({ id: 'user_abcde12345', firstName: 'Cloud' }), 'Cloud');
    assert.equal(usernameFor({ id: 'user_abcde12345', first_name: 'Tifa' }), 'Tifa');
    assert.equal(
        usernameFor({ id: 'user_abcde12345', primaryEmailAddress: { emailAddress: 'secret@example.com' } }),
        'warrior_abcde'
    );
});

test('Express app serves /health and returns JSON 400 for malformed JSON payloads', async () => {
    const { app } = require('../index');
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
        const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
        assert.equal(healthRes.status, 200);
        assert.equal(await healthRes.text(), 'OK');
        assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');

        const badJsonRes = await fetch(`http://127.0.0.1:${port}/api/players/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{invalid-json'
        });
        assert.equal(badJsonRes.status, 400);
        const body = await badJsonRes.json();
        assert.equal(body.error, 'Invalid JSON request body.');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test('player suggestion query enforces positional name rules and escapes regex injection', () => {
    const playerRoutes = require('../routes/playerRoutes');

    const oneWord = playerRoutes.buildSuggestionQuery('Shin', 'Faerie');
    assert.ok(oneWord.filter.name.test('Shin Sakura'));
    assert.ok(oneWord.filter.name.test('Kenshin Sakura'));
    assert.ok(!oneWord.filter.name.test('Sakura Shin'));
    assert.ok(oneWord.filter.server.test('Faerie (Aether)'));
    assert.ok(oneWord.filter.server.test('Faerie'));
    assert.ok(!oneWord.filter.server.test('Cactuar (Aether)'));

    const twoWords = playerRoutes.buildSuggestionQuery('Shin Sakura', '');
    assert.ok(twoWords.filter.name.test('Shin Sakura'));
    assert.ok(twoWords.filter.name.test('Shin Sakuraba'));
    assert.ok(!twoWords.filter.name.test('Kenshin Sakura'));
    assert.ok(!twoWords.filter.name.test('Sakura Shin'));

    // Regex metacharacters are safely escaped and 1-char quote bypass is rejected
    const injected = playerRoutes.buildSuggestionQuery('.*(a+)+$', '');
    assert.ok(!injected.filter.name.test('Shin Sakura'));
    assert.equal(playerRoutes.buildSuggestionQuery('"a"', ''), null);
    assert.equal(playerRoutes.buildSuggestionQuery('One Two Three', ''), null);

    // Players with reviews are ranked ahead of unreviewed players, ordered by rating desc
    const ranked = playerRoutes.sortSuggestions(
        [
            { _id: '1', name: 'Shin Sakura', server: 'Twintania' },
            { _id: '2', name: 'Shin Sakura', server: 'Faerie' },
            { _id: '3', name: 'Shin Sakuraba', server: 'Odin' }
        ],
        ['shin', 'sakura'],
        new Map([
            ['2', { rating: 4.5, reviewCount: 2 }],
            ['3', { rating: 5.0, reviewCount: 1 }]
        ])
    );
    assert.deepEqual(
        ranked.map((c) => c._id),
        ['3', '2', '1']
    );
});

test('all server routes, middleware, and services load without errors', () => {
    for (const mod of [
        '../routes/characterRoutes',
        '../routes/reviewRoutes',
        '../routes/playerRoutes',
        '../routes/reportRoutes',
        '../routes/modRoutes',
        '../routes/adminRoutes',
        '../routes/clerkWebhook',
        '../middleware/auth',
        '../middleware/rateLimits',
        '../services/characters',
        '../services/clerk',
        '../services/proxy',
        '../services/reviews',
        '../services/searchCache'
    ]) {
        assert.ok(require(mod));
    }
});
