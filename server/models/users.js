const mongoose = require('mongoose');

// Intentionally does NOT store globalUserHash so a read-only database dump cannot
// link reviews back to user accounts without the server's SALT secret.
const UserSchema = new mongoose.Schema(
    {
        clerkId: {
            type: String,
            required: true,
            unique: true
        },
        username: {
            type: String,
            required: true,
            trim: true
        },
        banned: {
            type: Boolean,
            default: false
        }
    },
    {
        timestamps: true
    }
);

module.exports = mongoose.model('User', UserSchema);
