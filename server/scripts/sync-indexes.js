/**
 * Syncs all Mongoose schema indexes explicitly in production (where `autoIndex` is disabled).
 *
 * Usage:
 *   npm run db:sync-indexes
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');

const models = [
    require('../models/players'),
    require('../models/reviews'),
    require('../models/report'),
    require('../models/users'),
    require('../models/blockedEmail'),
    require('../models/stats'),
    require('../models/rateLimitHit'),
    require('../models/searchCache'),
    require('../models/userVote')
];

async function main() {
    if (!process.env.MONGO_URI) {
        throw new Error('MONGO_URI must be set');
    }
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
    for (const Model of models) {
        const dropped = await Model.syncIndexes();
        console.log(`Synced indexes for ${Model.modelName} (dropped: ${dropped.length})`);
    }
    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('Index sync failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
