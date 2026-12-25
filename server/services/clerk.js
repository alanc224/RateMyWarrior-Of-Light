const { clerkClient } = require('@clerk/express');

const CLERK_PAGE_SIZE = 500;

// Consistent display username for both Clerk SDK users (firstName) and webhook payloads (first_name).
// Never falls back to an email address so moderators are never shown private emails.
function usernameFor(user) {
    const id = String(user?.id || '');
    const candidates = [user?.username, user?.firstName, user?.first_name];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim();
        }
    }
    return `warrior_${id.substring(5, 10)}`;
}

async function listClerkUsers({ limit = 50, offset = 0, query = '' } = {}) {
    const params = {
        limit,
        offset,
        orderBy: '-created_at'
    };
    const trimmedQuery = String(query || '').trim();
    if (trimmedQuery) {
        params.query = trimmedQuery;
    }

    const page = await clerkClient.users.getUserList(params);
    return {
        users: page.data,
        totalCount: typeof page.totalCount === 'number' ? page.totalCount : page.data.length
    };
}

async function listAllClerkUsers() {
    const users = [];
    for (let offset = 0; ; offset += CLERK_PAGE_SIZE) {
        const page = await clerkClient.users.getUserList({
            limit: CLERK_PAGE_SIZE,
            offset,
            orderBy: '-created_at'
        });
        users.push(...page.data);
        if (page.data.length < CLERK_PAGE_SIZE) break;
    }
    return users;
}

module.exports = {
    usernameFor,
    listClerkUsers,
    listAllClerkUsers
};
