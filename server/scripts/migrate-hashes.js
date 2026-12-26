/**
 * Upgrades legacy v1 (SHA-256) review and vote hashes to v2 (domain-separated HMAC-SHA256),
 * rotates v2 -> v2 hashes when SALT_V2_PREV is configured, and backfills/rotates the
 * `uservotes` lookup collection so `SKIP_LEGACY_VOTE_SCAN=true` is safe afterwards.
 *
 * Legacy v1 -> v2 upgrade:
 *   SALT_V1=<old_v1_salt> SALT=<current_salt> npm run migrate:hashes -- --dry-run
 *   SALT_V1=<old_v1_salt> SALT=<current_salt> npm run migrate:hashes
 *
 * v2 -> v2 SALT rotation:
 *   SALT_V2_PREV=<old_v2_salt> SALT=<new_v2_salt> npm run migrate:hashes -- --dry-run
 *   SALT_V2_PREV=<old_v2_salt> SALT=<new_v2_salt> npm run migrate:hashes
 *
 * After every review, vote, and UserVote entry is on the current key (0 unresolved),
 * remove SALT_V2_PREV / SALT_V1 and set ALLOW_LEGACY_HASHES=false. Safe to run more than once.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const {
    CURRENT_HASH_VERSION,
    hasPrevSaltV2,
    globalUserHash,
    characterUserHash,
    voteHash,
    prevGlobalUserHash,
    prevVoteHash,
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
        console.log('CLERK_SECRET_KEY not set: using only the local users collection to resolve hashes.');
    }
    return [...ids];
}

function migrateVoteList(votes, reviewId, oldVoteMap, currentVoteMap, rotatingV2) {
    const next = new Set();
    const resolvedVoters = [];
    let migrated = 0;
    let unresolved = 0;

    for (const h of Array.isArray(votes) ? votes : []) {
        const oldOwner = oldVoteMap.get(h);
        if (oldOwner) {
            next.add(voteHash(oldOwner, reviewId));
            resolvedVoters.push(oldOwner);
            migrated++;
            continue;
        }
        const currentOwner = currentVoteMap.get(h);
        if (currentOwner) {
            next.add(h);
            resolvedVoters.push(currentOwner);
            continue;
        }
        if (isV2Hash(h) && !rotatingV2) {
            next.add(h);
            continue;
        }
        next.add(h);
        unresolved++;
    }

    return { votes: [...next], resolvedVoters, migrated, unresolved };
}

async function main() {
    if (!process.env.MONGO_URI || (!process.env.SALT && !process.env.SALT_V2)) {
        throw new Error('MONGO_URI and SALT (or SALT_V2) must be set');
    }

    await mongoose.connect(process.env.MONGO_URI);
    const rotatingV2 = hasPrevSaltV2();
    const userIds = await collectKnownUserIds();

    const oldGlobalToUser = new Map();
    const currentGlobalSet = new Set();
    for (const id of userIds) {
        currentGlobalSet.add(globalUserHash(id));
        if (process.env.SALT_V1 || process.env.SALT) {
            oldGlobalToUser.set(legacyGlobalUserHash(id), id);
        }
        if (rotatingV2) {
            const prev = prevGlobalUserHash(id);
            if (prev) oldGlobalToUser.set(prev, id);
        }
    }

    const reviews = mongoose.connection.collection('reviews');
    const userVotes = mongoose.connection.collection('uservotes');

    const reviewQuery = rotatingV2
        ? {}
        : {
              $or: [
                  { hashVersion: { $ne: CURRENT_HASH_VERSION } },
                  { hash_user: { $not: /^v2:/ } },
                  { global_user_hash: { $not: /^v2:/ } },
                  { upvotedBy: { $elemMatch: { $not: /^v2:/ } } },
                  { downvotedBy: { $elemMatch: { $not: /^v2:/ } } }
              ]
          };

    const cursor = reviews.find(reviewQuery);

    let upgradedReviews = 0;
    let unresolvedReviews = 0;
    let upgradedVotes = 0;
    let unresolvedVotes = 0;
    let syncedUserVotes = 0;

    for await (const review of cursor) {
        const setFields = {};
        let changed = false;

        const oldAuthorId = oldGlobalToUser.get(review.global_user_hash);
        const needsReviewUpgrade =
            !isV2Hash(review.hash_user) ||
            !isV2Hash(review.global_user_hash) ||
            review.hashVersion !== CURRENT_HASH_VERSION ||
            Boolean(oldAuthorId);

        if (needsReviewUpgrade) {
            if (oldAuthorId) {
                setFields.hash_user = characterUserHash(oldAuthorId, review.character_id);
                setFields.global_user_hash = globalUserHash(oldAuthorId);
                setFields.hashVersion = CURRENT_HASH_VERSION;
                upgradedReviews++;
                changed = true;
            } else if (
                isV2Hash(review.hash_user) &&
                isV2Hash(review.global_user_hash) &&
                (!rotatingV2 || currentGlobalSet.has(review.global_user_hash))
            ) {
                if (review.hashVersion !== CURRENT_HASH_VERSION) {
                    setFields.hashVersion = CURRENT_HASH_VERSION;
                    changed = true;
                }
            } else {
                unresolvedReviews++;
            }
        }

        const hasVotes =
            (Array.isArray(review.upvotedBy) && review.upvotedBy.length > 0) ||
            (Array.isArray(review.downvotedBy) && review.downvotedBy.length > 0);
        const hasLegacyVotes =
            (Array.isArray(review.upvotedBy) && review.upvotedBy.some((v) => !isV2Hash(v))) ||
            (Array.isArray(review.downvotedBy) && review.downvotedBy.some((v) => !isV2Hash(v)));

        if (hasVotes && (hasLegacyVotes || rotatingV2)) {
            const oldVoteMap = new Map();
            const currentVoteMap = new Map();
            for (const id of userIds) {
                currentVoteMap.set(voteHash(id, review._id), id);
                if (process.env.SALT_V1 || process.env.SALT) {
                    oldVoteMap.set(legacyVoteHash(id, review._id), id);
                }
                if (rotatingV2) {
                    const prev = prevVoteHash(id, review._id);
                    if (prev) oldVoteMap.set(prev, id);
                }
            }
            const up = migrateVoteList(review.upvotedBy, review._id, oldVoteMap, currentVoteMap, rotatingV2);
            const down = migrateVoteList(review.downvotedBy, review._id, oldVoteMap, currentVoteMap, rotatingV2);
            upgradedVotes += up.migrated + down.migrated;
            unresolvedVotes += up.unresolved + down.unresolved;

            if (up.migrated > 0 || down.migrated > 0) {
                setFields.upvotedBy = up.votes;
                setFields.downvotedBy = down.votes;
                setFields.voteCount = up.votes.length + down.votes.length;
                changed = true;
            }

            // Ensure every resolved voter has an up-to-date UserVote index entry for O(K) deletion
            const votersToSync = [...new Set([...up.resolvedVoters, ...down.resolvedVoters])];
            for (const voterId of votersToSync) {
                const voterHash = globalUserHash(voterId);
                syncedUserVotes++;
                if (!DRY_RUN) {
                    await userVotes.updateOne(
                        { voterHash, reviewId: review._id },
                        { $setOnInsert: { voterHash, reviewId: review._id } },
                        { upsert: true }
                    );
                }
            }
        }

        if (changed && !DRY_RUN) {
            await reviews.updateOne({ _id: review._id }, { $set: setFields });
        }
    }

    // Rotate any remaining old voterHash documents in `uservotes` to the current globalUserHash
    let rotatedUserVotes = 0;
    const oldVoterHashes = [...oldGlobalToUser.keys()];
    if (oldVoterHashes.length > 0) {
        const uvCursor = userVotes.find({ voterHash: { $in: oldVoterHashes } });
        for await (const uv of uvCursor) {
            const clerkId = oldGlobalToUser.get(uv.voterHash);
            if (!clerkId) continue;
            const nextVoterHash = globalUserHash(clerkId);
            rotatedUserVotes++;
            if (!DRY_RUN) {
                await userVotes.updateOne(
                    { voterHash: nextVoterHash, reviewId: uv.reviewId },
                    { $setOnInsert: { voterHash: nextVoterHash, reviewId: uv.reviewId } },
                    { upsert: true }
                );
                await userVotes.deleteOne({ _id: uv._id });
            }
        }
    }

    const prefix = DRY_RUN ? '[dry run] Would upgrade' : 'Upgraded';
    console.log(
        `${prefix} ${upgradedReviews} review(s), ${upgradedVotes} vote(s), synced ${syncedUserVotes} UserVote entry(ies), rotated ${rotatedUserVotes} old UserVote doc(s). ` +
            `Unresolved (deleted/unknown users): ${unresolvedReviews} review(s), ${unresolvedVotes} vote(s).`
    );

    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('Hash migration failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
