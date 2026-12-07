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

const CHARACTER_ID_RE = /^\d{1,12}$/;
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const CLERK_USER_ID_RE = /^user_[A-Za-z0-9]+$/;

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

    const parsedRating = Number(rating);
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
    isValidCharacterId,
    isValidObjectId,
    isValidClerkUserId,
    parseReviewFields
};
