/**
 * Backfills lowercase autocomplete index fields (`firstLower`, `lastLower`, `serverLower`)
 * on existing Character documents so `/api/players/suggest` uses O(log N) B-tree index scans.
 *
 * Usage:
 *   npm run migrate:character-index -- --dry-run
 *   npm run migrate:character-index
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const Character = require('../models/players');

const DRY_RUN = process.argv.includes('--dry-run');
const BATCH_SIZE = 500;

async function main() {
    if (!process.env.MONGO_URI) {
        throw new Error('MONGO_URI must be set');
    }
    await mongoose.connect(process.env.MONGO_URI);

    const filter = {
        $or: [
            { firstLower: { $exists: false } },
            { lastLower: { $exists: false } },
            { serverLower: { $exists: false } }
        ]
    };

    const cursor = Character.find(filter, '_id name server').lean().batchSize(BATCH_SIZE).cursor();
    let ops = [];
    let updated = 0;

    for await (const doc of cursor) {
        const fields = Character.characterIndexFields(doc.name, doc.server);
        ops.push({
            updateOne: {
                filter: { _id: doc._id },
                update: { $set: fields }
            }
        });
        updated++;
        if (ops.length >= BATCH_SIZE) {
            if (!DRY_RUN) await Character.bulkWrite(ops, { ordered: false, timestamps: false });
            ops = [];
        }
    }
    if (ops.length > 0 && !DRY_RUN) {
        await Character.bulkWrite(ops, { ordered: false, timestamps: false });
    }

    console.log(`${DRY_RUN ? '[dry run] Would backfill' : 'Backfilled'} ${updated} character(s).`);
    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('Character index backfill failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
