/**
 * Upgrades legacy v1 (SHA-256) review and vote hashes to v2 (domain-separated HMAC-SHA256)
 * without orphaning existing reviews or votes.
 *
 * Also supports SALT rotation:
 *   SALT_V1=<old_salt> SALT=<new_salt> npm run migrate:hashes -- --dry-run
 *   SALT_V1=<old_salt> SALT=<new_salt> npm run migrate:hashes
 *
 * After every review and vote is on v2 (0 remaining), you can set ALLOW_LEGACY_HASHES=false
 * and remove SALT_V1. Safe to run more than once.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const {
    CURRENT_HASH_VERSION,
    globalUserHash,
    characterUserHash,
    voteHash,
    legacyGlobalUserHash,
    legacyVoteHash,
    isV2Hash
} = require('../utils/hashing');
const { listAllClerkUsers } = require('../services/clerk');

const DRY_RUN = process.argv.includes('--dry-run');

async function collectKnownUserIds() {
    const ids = new Set();
    const localCursor = mongoose.connection.collection('users').find({}, { projection: { clerkId: 1 } });
    for await (const u of localCursor) {
        if (typeof u.clerkId === 'string' && u.clerkId) ids.add(u.clerkId);
    }
    if (process.env.CLERK_SECRET_KEY) {
        const clerkUsers = await listAllClerkUsers();
        for (const u of clerkUsers) {
            if (u.id) ids.add(u.id);
        }
    } else {
        console.log('CLERK_SECRET_KEY not set: using only the local users collection to resolve legacy hashes.');
    }
    return [...ids];
}

function migrateVoteList(votes, reviewId, legacyVoteMap) {
    const next = new Set();
    let migrated = 0;
    let unresolved = 0;

    for (const h of Array.isArray(votes) ? votes : []) {
        if (isV2Hash(h)) {
            next.add(h);
            continue;
        }
        const clerkId = legacyVoteMap.get(h);
        if (clerkId) {
            next.add(voteHash(clerkId, reviewId));
            migrated++;
        } else {
            next.add(h);
            unresolved++;
        }
    }

    return { votes: [...next], migrated, unresolved };
}

async function main() {
    if (!process.env.MONGO_URI || (!process.env.SALT && !process.env.SALT_V2)) {
        throw new Error('MONGO_URI and SALT (or SALT_V2) must be set');
    }

    await mongoose.connect(process.env.MONGO_URI);
    const userIds = await collectKnownUserIds();
    const legacyGlobalToUser = new Map();
    for (const id of userIds) {
        legacyGlobalToUser.set(legacyGlobalUserHash(id), id);
    }

    const reviews = mongoose.connection.collection('reviews');
    const cursor = reviews.find({
        $or: [
            { hashVersion: { $ne: CURRENT_HASH_VERSION } },
            { hash_user: { $not: /^v2:/ } },
            { upvotedBy: { $elemMatch: { $not: /^v2:/ } } },
            { downvotedBy: { $elemMatch: { $not: /^v2:/ } } }
        ]
    });

    let upgradedReviews = 0;
    let unresolvedReviews = 0;
    let upgradedVotes = 0;
    let unresolvedVotes = 0;

    for await (const review of cursor) {
        const setFields = {};
        let changed = false;

        if (!isV2Hash(review.hash_user) || review.hashVersion !== CURRENT_HASH_VERSION) {
            const clerkId = legacyGlobalToUser.get(review.global_user_hash);
            if (clerkId) {
                setFields.hash_user = characterUserHash(clerkId, review.character_id);
                setFields.global_user_hash = globalUserHash(clerkId);
                setFields.hashVersion = CURRENT_HASH_VERSION;
                upgradedReviews++;
                changed = true;
            } else if (isV2Hash(review.hash_user) && isV2Hash(review.global_user_hash)) {
                setFields.hashVersion = CURRENT_HASH_VERSION;
                changed = true;
            } else {
                unresolvedReviews++;
            }
        }

        const hasLegacyVotes =
            (Array.isArray(review.upvotedBy) && review.upvotedBy.some((v) => !isV2Hash(v))) ||
            (Array.isArray(review.downvotedBy) && review.downvotedBy.some((v) => !isV2Hash(v)));

        if (hasLegacyVotes) {
            const legacyVoteMap = new Map();
            for (const id of userIds) {
                legacyVoteMap.set(legacyVoteHash(id, review._id), id);
            }
            const up = migrateVoteList(review.upvotedBy, review._id, legacyVoteMap);
            const down = migrateVoteList(review.downvotedBy, review._id, legacyVoteMap);
            upgradedVotes += up.migrated + down.migrated;
            unresolvedVotes += up.unresolved + down.unresolved;

            if (up.migrated > 0 || down.migrated > 0) {
                setFields.upvotedBy = up.votes;
                setFields.downvotedBy = down.votes;
                setFields.voteCount = up.votes.length + down.votes.length;
                changed = true;
            }
        }

        if (changed && !DRY_RUN) {
            await reviews.updateOne({ _id: review._id }, { $set: setFields });
        }
    }

    const prefix = DRY_RUN ? '[dry run] Would upgrade' : 'Upgraded';
    console.log(
        `${prefix} ${upgradedReviews} review(s) and ${upgradedVotes} vote(s). ` +
            `Unresolved (deleted/unknown users): ${unresolvedReviews} review(s), ${unresolvedVotes} vote(s).`
    );

    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('Hash migration failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
