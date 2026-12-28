const CONTENT_TYPES = ['Dungeon', 'Trial', 'Raid', 'Other'];
const REPORT_REASONS = [
    'Offensive Language',
    'Spam or Advertising',
    'Off Topic',
    'Harassment',
    'Inaccurate Information',
    'Other'
];
const MAX_COMMENT_LENGTH = 350;
const MAX_BULK_IDS = 1000;

const CHARACTER_ID_RE = /^[1-9]\d{0,11}$/;
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const CLERK_USER_ID_RE = /^user_[A-Za-z0-9]+$/;
// FFXIV character names across all regions (NA, EU, JP, OC) use ASCII letters, apostrophes, and hyphens,
// 2-15 characters per word with at least one ASCII letter (rejects 1-letter noise and pure punctuation like "---").
const SEARCH_NAME_WORD_RE = /^(?=.*[A-Za-z])[A-Za-z'-]{2,15}$/;

// Canonical FFXIV worlds grouped by Data Center across NA, EU, JP, and Oceania
const WORLDS_BY_DATA_CENTER = {
    // North America
    Aether: ['Adamantoise', 'Cactuar', 'Faerie', 'Gilgamesh', 'Jenova', 'Midgardsormr', 'Sargatanas', 'Siren'],
    Primal: ['Behemoth', 'Excalibur', 'Exodus', 'Famfrit', 'Hyperion', 'Lamia', 'Leviathan', 'Ultros'],
    Crystal: ['Balmung', 'Brynhildr', 'Coeurl', 'Diabolos', 'Goblin', 'Malboro', 'Mateus', 'Zalera'],
    Dynamis: ['Cuchulainn', 'Golem', 'Halicarnassus', 'Kraken', 'Maduin', 'Marilith', 'Rafflesia', 'Seraph'],
    // Europe
    Chaos: ['Cerberus', 'Louisoix', 'Moogle', 'Omega', 'Phantom', 'Ragnarok', 'Sagittarius', 'Spriggan'],
    Light: ['Alpha', 'Lich', 'Odin', 'Phoenix', 'Raiden', 'Shiva', 'Twintania', 'Zodiark'],
    // Japan
    Elemental: ['Aegis', 'Atomos', 'Carbuncle', 'Garuda', 'Gungnir', 'Kujata', 'Tonberry', 'Typhon'],
    Gaia: ['Alexander', 'Bahamut', 'Durandal', 'Fenrir', 'Ifrit', 'Ridill', 'Tiamat', 'Ultima'],
    Mana: ['Anima', 'Asura', 'Chocobo', 'Hades', 'Ixion', 'Masamune', 'Pandaemonium', 'Titan'],
    Meteor: ['Belias', 'Mandragora', 'Ramuh', 'Shinryu', 'Unicorn', 'Valefor', 'Yojimbo', 'Zeromus'],
    // Oceania
    Materia: ['Bismarck', 'Ravana', 'Sephirot', 'Sophia', 'Zurvan']
};

const VALID_DATA_CENTERS = Object.keys(WORLDS_BY_DATA_CENTER);
const VALID_WORLDS = Object.values(WORLDS_BY_DATA_CENTER).flat();

const WORLD_LOOKUP = new Map(VALID_WORLDS.map((w) => [w.toLowerCase(), w]));
const DC_LOOKUP = new Map(VALID_DATA_CENTERS.map((dc) => [dc.toLowerCase(), dc]));
// Lowercase data center name -> array of lowercase world names (for indexed Mongo queries)
const DATA_CENTER_WORLDS = new Map(
    Object.entries(WORLDS_BY_DATA_CENTER).map(([dc, worlds]) => [dc.toLowerCase(), worlds.map((w) => w.toLowerCase())])
);

// Returns canonical world name (or `_dc_<DataCenter>`), '' when omitted, or null when invalid
function normalizeValidWorld(raw) {
    if (raw === undefined || raw === null) return '';
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return '';

    const lower = trimmed.toLowerCase();
    if (lower.startsWith('_dc_')) {
        const dc = DC_LOOKUP.get(lower.slice(4));
        return dc ? `_dc_${dc}` : null;
    }
    return WORLD_LOOKUP.get(lower) || null;
}

// Validates FFXIV character search queries (1 or 2 ASCII name words, up to 15 chars each)
function isValidSearchName(raw) {
    if (typeof raw !== 'string') return false;
    const cleaned = raw.replace(/"/g, ' ').trim();
    if (!cleaned || cleaned.length > 40) return false;
    const parts = cleaned.split(/\s+/).filter(Boolean);
    if (parts.length === 0 || parts.length > 2) return false;
    return parts.every((part) => SEARCH_NAME_WORD_RE.test(part));
}

const isValidCharacterId = (id) =>
    (typeof id === 'string' || typeof id === 'number') && CHARACTER_ID_RE.test(String(id).trim());

const isValidObjectId = (id) => typeof id === 'string' && OBJECT_ID_RE.test(id);

const isValidClerkUserId = (id) => typeof id === 'string' && CLERK_USER_ID_RE.test(id);

/**
 * Validates the user-editable fields of a review (shared by create and edit).
 * Returns { value } on success or { error } with a user-facing message.
 */
function parseReviewFields(body) {
    const { rating, reviewText, playAgain, recommend, contentType } = body || {};

    const parsedRating =
        (typeof rating === 'number' || typeof rating === 'string') && String(rating).trim() !== ''
            ? Number(rating)
            : NaN;
    if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
        return { error: 'Rating must be a whole number between 1 and 5.' };
    }

    if (typeof reviewText !== 'string' || !reviewText.trim()) {
        return { error: 'Review text is required.' };
    }
    const comment = reviewText.trim();
    if (comment.length > MAX_COMMENT_LENGTH) {
        return { error: `Review text must be ${MAX_COMMENT_LENGTH} characters or fewer.` };
    }

    if (typeof playAgain !== 'boolean' || typeof recommend !== 'boolean') {
        return { error: '"Play again" and "Recommend" answers are required.' };
    }

    if (!CONTENT_TYPES.includes(contentType)) {
        return { error: `Content type must be one of: ${CONTENT_TYPES.join(', ')}.` };
    }

    return { value: { rating: parsedRating, comment, playAgain, recommend, contentType } };
}

module.exports = {
    CONTENT_TYPES,
    REPORT_REASONS,
    MAX_COMMENT_LENGTH,
    MAX_BULK_IDS,
    VALID_WORLDS,
    VALID_DATA_CENTERS,
    DATA_CENTER_WORLDS,
    normalizeValidWorld,
    isValidSearchName,
    isValidCharacterId,
    isValidObjectId,
    isValidClerkUserId,
    parseReviewFields
};
