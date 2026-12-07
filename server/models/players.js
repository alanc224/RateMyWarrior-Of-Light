const mongoose = require('mongoose');

const playerSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    name: { type: String, index: true },
    server: String,
    portrait: String
}, { timestamps: true });

playerSchema.index({ server: 1, name: 1 });
playerSchema.index({ updatedAt: 1 });

const Character = mongoose.model('Character', playerSchema);

module.exports = Character;
