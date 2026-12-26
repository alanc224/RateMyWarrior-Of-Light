// Normalizes email aliases for well-known providers so terminated users cannot
// bypass BlockedEmail checks via Gmail dot-tricks, googlemail.com, or +tags.

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
const PLUS_TAG_DOMAINS = new Set([
    'outlook.com',
    'hotmail.com',
    'live.com',
    'msn.com',
    'icloud.com',
    'me.com',
    'mac.com',
    'proton.me',
    'protonmail.com',
    'pm.me',
    'fastmail.com',
    'fastmail.fm'
]);

function normalizeEmail(raw) {
    if (typeof raw !== 'string') return '';
    const cleaned = raw.trim().toLowerCase();
    const at = cleaned.lastIndexOf('@');
    if (at <= 0 || at === cleaned.length - 1) return cleaned;

    let local = cleaned.slice(0, at);
    let domain = cleaned.slice(at + 1);

    if (GMAIL_DOMAINS.has(domain)) {
        domain = 'gmail.com';
        const plus = local.indexOf('+');
        if (plus !== -1) local = local.slice(0, plus);
        local = local.replace(/\./g, '');
    } else if (PLUS_TAG_DOMAINS.has(domain)) {
        const plus = local.indexOf('+');
        if (plus !== -1) local = local.slice(0, plus);
    }

    if (!local) return cleaned;
    return `${local}@${domain}`;
}

// Returns both the normalized form and the raw lowercased form so pre-existing
// unnormalized BlockedEmail records continue to match during lookups.
function emailLookupCandidates(raw) {
    if (typeof raw !== 'string') return [];
    const lower = raw.trim().toLowerCase();
    if (!lower) return [];
    const norm = normalizeEmail(lower);
    return norm && norm !== lower ? [norm, lower] : [lower];
}

module.exports = { normalizeEmail, emailLookupCandidates };
