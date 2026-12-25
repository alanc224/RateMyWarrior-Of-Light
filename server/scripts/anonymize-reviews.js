/**
 * One-off migration: removes plain-text user IDs and de-anonymizing user hashes from existing data.
 *
 *  - Copies every Clerk account into the local `users` collection (needs CLERK_SECRET_KEY)
 *    and strips `globalUserHash` so the database alone cannot link reviews to accounts.
 *  - Deletes the `user_id` field from every review and backfills `voteCount`.
 *  - Replaces raw Clerk user IDs in `upvotedBy` / `downvotedBy` with per-review vote hashes.
 *    With CLERK_SECRET_KEY set, votes from accounts that no longer exist are dropped instead.
 *  - Removes the persisted `reviewOwnerUsername` from reports (now resolved in memory for moderators).
 *
 * Usage (from the server folder, with the production .env values):
 *   npm run migrate:anonymize -- --dry-run   # report what would change
 *   npm run migrate:anonymize                # apply the changes
 *
 * Safe to run more than once: already-migrated documents are skipped.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const { voteHash } = require('../utils/hashing');
const { listAllClerkUsers, usernameFor } = require('../services/clerk');

const DRY_RUN = process.argv.includes('--dry-run');
const isRawClerkId = (value) => typeof value === 'string' && value.startsWith('user_');

async function backfillUsers(clerkUsers) {
    const users = mongoose.connection.collection('users');
    for (const u of clerkUsers) {
        if (DRY_RUN) continue;
        const now = new Date();
        await users.updateOne(
            { clerkId: u.id },
            {
                $set: {
                    username: usernameFor(u),
                    banned: Boolean(u.banned),
                    updatedAt: now
                },
                $unset: { globalUserHash: '' },
                $setOnInsert: { clerkId: u.id, createdAt: now }
            },
            { upsert: true }
        );
    }
    console.log(
        `${DRY_RUN ? '[dry run] Would sync' : 'Synced'} ${clerkUsers.length} Clerk user(s) into the users collection.`
    );
}

async function stripUserGlobalHashes() {
    const users = mongoose.connection.collection('users');
    const count = await users.countDocuments({ globalUserHash: { $exists: true } });
    if (!DRY_RUN && count > 0) {
        await users.updateMany({ globalUserHash: { $exists: true } }, { $unset: { globalUserHash: '' } });
        try {
            await users.dropIndex('globalUserHash_1');
        } catch {
            // Index may already be absent
        }
    }
    console.log(`${DRY_RUN ? '[dry run] Would strip' : 'Stripped'} globalUserHash from ${count} user(s).`);
}

async function migrateReviews(existingUserIds) {
    const reviews = mongoose.connection.collection('reviews');
    let droppedVotes = 0;

    // Hashes raw IDs; drops votes from deleted accounts when the list of live accounts is known
    const migrateVotes = (votes, reviewId) => {
        const result = new Set();
        for (const vote of Array.isArray(votes) ? votes : []) {
            if (!isRawClerkId(vote)) {
                result.add(vote);
            } else if (existingUserIds && !existingUserIds.has(vote)) {
                droppedVotes++;
            } else {
                result.add(voteHash(vote, reviewId));
            }
        }
        return [...result];
    };

    const cursor = reviews.find({
        $or: [
            { user_id: { $exists: true } },
            { upvotedBy: { $regex: '^user_' } },
            { downvotedBy: { $regex: '^user_' } },
            { voteCount: { $exists: false } }
        ]
    });

    let changed = 0;
    for await (const review of cursor) {
        const upvotedBy = migrateVotes(review.upvotedBy, review._id);
        const downvotedBy = migrateVotes(review.downvotedBy, review._id);
        const update = {
            $set: {
                upvotedBy,
                downvotedBy,
                voteCount: upvotedBy.length + downvotedBy.length
            },
            $unset: { user_id: '' }
        };
        if (!DRY_RUN) {
            await reviews.updateOne({ _id: review._id }, update);
        }
        changed++;
    }

    const verb = DRY_RUN ? '[dry run] Would update' : 'Updated';
    console.log(
        `${verb} ${changed} review(s); ${droppedVotes} vote(s) from deleted accounts ${DRY_RUN ? 'would be' : 'were'} removed.`
    );
}

async function stripReportAuthorUsernames() {
    const reports = mongoose.connection.collection('reports');
    const filter = { reviewOwnerUsername: { $exists: true } };
    const count = await reports.countDocuments(filter);
    if (!DRY_RUN && count > 0) {
        await reports.updateMany(filter, { $unset: { reviewOwnerUsername: '' } });
    }
    console.log(`${DRY_RUN ? '[dry run] Would strip' : 'Stripped'} reviewOwnerUsername from ${count} report(s).`);
}

async function main() {
    if (!process.env.MONGO_URI || !process.env.SALT) {
        throw new Error('MONGO_URI and SALT must be set');
    }
    await mongoose.connect(process.env.MONGO_URI);

    let existingUserIds = null;
    if (process.env.CLERK_SECRET_KEY) {
        const clerkUsers = await listAllClerkUsers();
        existingUserIds = new Set(clerkUsers.map((u) => u.id));
        await backfillUsers(clerkUsers);
    } else {
        console.log('CLERK_SECRET_KEY not set: skipped the users backfill and kept votes from deleted accounts.');
    }

    await stripUserGlobalHashes();
    await migrateReviews(existingUserIds);
    await stripReportAuthorUsernames();
    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('Migration failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
