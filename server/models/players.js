const mongoose = require('mongoose');

// Derives lowercase B-tree index fields from display name ("First Last") and world ("Faerie (Aether)").
function characterIndexFields(name, server) {
    const parts = String(name || '')
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
    const cleanServer =
        String(server || '')
            .trim()
            .toLowerCase()
            .split(/\s+/)[0] || '';
    return {
        firstLower: parts[0] || '',
        lastLower: parts[1] || '',
        serverLower: cleanServer
    };
}

const playerSchema = new mongoose.Schema(
    {
        _id: { type: String, required: true },
        name: { type: String, index: true },
        server: String,
        portrait: String,
        // Pre-lowercased fields for O(log N) anchored prefix autocomplete queries
        firstLower: String,
        lastLower: String,
        serverLower: String
    },
    { timestamps: true }
);

playerSchema.index({ server: 1, name: 1 });
playerSchema.index({ firstLower: 1, lastLower: 1 });
playerSchema.index({ serverLower: 1, firstLower: 1, lastLower: 1 });
playerSchema.index({ updatedAt: 1 });

const Character = mongoose.model('Character', playerSchema);
Character.characterIndexFields = characterIndexFields;

module.exports = Character;
