import type { PlayerInfo } from '../types/player';
import type { CharacterReviewStats } from '../types/review';
import type { UserRole } from '../hooks/useUserRole';
import { normalizeCharacter } from '../utils/character';
import type { CharacterSummary } from '../utils/character';
import { ApiError, apiRequest, apiRequestWithBody } from './http';

interface LodestoneSearchResult {
  ID: number | string;
  Name: string;
  World: string;
  Avatar?: string;
  updatedAt?: string;
}

export interface CharacterRating {
  characterId: string;
  rating: number;
  reviewCount: number;
}

export interface CharacterSuggestion {
  id: string;
  name: string;
  server: string;
  portrait: string;
  updatedAt?: string;
  rating?: number;
  reviewCount?: number;
}

export interface RecentPlayer {
  id: string;
  name: string;
  server: string;
  portrait: string;
  updatedAt?: string;
  rating: number;
  reviewCount: number;
  lastReviewedAt: string | null;
}

export interface ApiReview {
  id: string;
  character_id: string;
  character_name: string;
  server: string;
  rating: number;
  comment: string;
  date: string | null;
  editedAt?: string | null;
  playAgain: boolean;
  recommend: boolean;
  contentType?: string;
  isOwner: boolean;
  upvotes?: number;
  downvotes?: number;
  userVote?: 'up' | 'down' | null;
}

export interface ReviewPayload {
  characterId?: string;
  rating: number;
  reviewText: string;
  playAgain: boolean;
  recommend: boolean;
  contentType: string;
}

export interface ModReport {
  _id: string;
  reviewId: string;
  reason: string;
  characterName: string;
  server: string;
  // The review's current text when it still exists
  reviewContent: string;
  reviewOwnerUsername: string;
  reporterUsername: string;
  timestamp: string;
}

export interface ModReportsResponse {
  reports: ModReport[];
  totalCount: number;
}

export interface ModUserAccount {
  id: string;
  username: string;
  email?: string; // only returned to admins
  role: UserRole;
  status: 'active' | 'banned';
}

export interface PaginatedUsersResponse {
  users: ModUserAccount[];
  totalCount: number;
  limit: number;
  offset: number;
}

export interface AdminStats {
  totalUsers: number;
  characterLookups: number;
  totalReviews: number;
  apiGateStatus: 'ONLINE' | 'DEGRADED' | 'OFFLINE' | 'RATE_LIMITED' | 'BLOCKED';
  cacheHitRate: number;
  openReports: number;
  blockRemainingSeconds?: number;
  blockPauses?: number;
  lastBlockDurationSec?: number | null;
}

export type SearchSource = 'local' | 'lodestone';

export interface SearchCharactersResponse {
  results: PlayerInfo[];
  page: number;
  totalPages: number;
  paginated: boolean;
  source?: SearchSource;
  exactMatch?: boolean;
}

interface RawSearchPageResponse {
  results?: unknown;
  page?: unknown;
  totalPages?: unknown;
  paginated?: unknown;
  source?: unknown;
  exactMatch?: unknown;
}

// Server-side cap for the bulk ratings endpoint
const MAX_BULK_RATING_IDS = 1000;

export const SEARCH_BUSY_MESSAGE = 'Character search is busy right now. Please try again shortly.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLodestoneResult(value: unknown): value is LodestoneSearchResult {
  return (
    isRecord(value) &&
    (typeof value.ID === 'number' || typeof value.ID === 'string') &&
    typeof value.Name === 'string' &&
    typeof value.World === 'string'
  );
}

function mapLodestoneResult(char: LodestoneSearchResult): PlayerInfo {
  return {
    id: String(char.ID),
    characterName: char.Name,
    serverName: char.World,
    portrait: typeof char.Avatar === 'string' ? char.Avatar : undefined,
    ...(typeof char.updatedAt === 'string' && char.updatedAt ? { updatedAt: char.updatedAt } : {}),
  };
}

function toPositiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

/**
 * Search for characters by name (world is optional, page defaults to 1).
 * `source: 'local'` queries only MongoDB and caches (0 Lodestone requests);
 * `source: 'lodestone'` queries the Lodestone (using the 12h search cache when available).
 */
export async function searchCharacters(
  name: string,
  world: string,
  page = 1,
  signal?: AbortSignal,
  source?: SearchSource
): Promise<SearchCharactersResponse> {
  const params = new URLSearchParams({ name, world, page: String(page) });
  if (source) {
    params.set('source', source);
  }

  let data: unknown;
  try {
    data = await apiRequest(`/api/characters?${params.toString()}`, {
      signal,
      fallbackError: 'Failed to search characters. Please try again.',
    });
  } catch (error) {
    // The Lodestone proxy sheds load with 503 (busy) or 429 (rate limited); a Lodestone block
    // keeps the server's own explanation instead of the generic "busy" message
    if (
      error instanceof ApiError &&
      error.code !== 'LODESTONE_BLOCKED' &&
      (error.status === 503 || error.status === 429)
    ) {
      throw new ApiError(SEARCH_BUSY_MESSAGE, error.status);
    }
    throw error;
  }

  if (Array.isArray(data)) {
    return {
      results: data.filter(isLodestoneResult).map(mapLodestoneResult),
      page: 1,
      totalPages: 1,
      paginated: false,
    };
  }

  const raw: RawSearchPageResponse = isRecord(data) ? data : {};
  const rawResults = Array.isArray(raw.results) ? raw.results : [];
  const resolvedSource: SearchSource | undefined =
    raw.source === 'local' || raw.source === 'lodestone' ? raw.source : undefined;
  return {
    results: rawResults.filter(isLodestoneResult).map(mapLodestoneResult),
    page: toPositiveInt(raw.page, page),
    totalPages: toPositiveInt(raw.totalPages, 1),
    paginated: Boolean(raw.paginated),
    ...(resolvedSource ? { source: resolvedSource } : {}),
    ...(raw.exactMatch ? { exactMatch: true } : {}),
  };
}

function isSuggestion(value: unknown): value is CharacterSuggestion {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.server === 'string'
  );
}

// Fast DB-only autocomplete suggestions from characters already stored in MongoDB
export async function suggestCharacters(
  query: string,
  world: string,
  signal?: AbortSignal
): Promise<CharacterSuggestion[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  const params = new URLSearchParams({ q: trimmed });
  if (world.trim()) {
    params.set('world', world.trim());
  }

  const data = await apiRequest(`/api/players/suggest?${params.toString()}`, {
    signal,
    fallbackError: 'Failed to load suggestions.',
  });
  if (!Array.isArray(data)) return [];
  return data
    .filter(isSuggestion)
    .map((s) => ({ ...s, portrait: typeof s.portrait === 'string' ? s.portrait : '' }));
}

// Fast DB-only recently reviewed characters for the homepage (zero Lodestone calls)
export async function fetchRecentPlayers(signal?: AbortSignal): Promise<RecentPlayer[]> {
  const data = await apiRequest('/api/players/recent', {
    signal,
    fallbackError: 'Failed to load recently reviewed players.',
  });
  if (!Array.isArray(data)) return [];
  return data.filter(isSuggestion).map((item) => {
    const rec = item as unknown as Record<string, unknown>;
    return {
      id: item.id,
      name: item.name,
      server: item.server,
      portrait: typeof item.portrait === 'string' ? item.portrait : '',
      ...(typeof rec.updatedAt === 'string' && rec.updatedAt ? { updatedAt: rec.updatedAt } : {}),
      rating: typeof rec.rating === 'number' && Number.isFinite(rec.rating) ? rec.rating : 0,
      reviewCount:
        typeof rec.reviewCount === 'number' && Number.isFinite(rec.reviewCount)
          ? rec.reviewCount
          : 0,
      lastReviewedAt: typeof rec.lastReviewedAt === 'string' ? rec.lastReviewedAt : null,
    };
  });
}

function isCharacterRating(value: unknown): value is CharacterRating {
  return (
    isRecord(value) &&
    (typeof value.characterId === 'string' || typeof value.characterId === 'number') &&
    typeof value.rating === 'number' &&
    typeof value.reviewCount === 'number'
  );
}

// Average rating and review count for each character ID (IDs without reviews are omitted).
// Callers send one search page (≤ 50 IDs); the list is capped at the server's 1000-ID limit.
export async function fetchBulkRatings(
  ids: string[],
  signal?: AbortSignal
): Promise<CharacterRating[]> {
  if (ids.length === 0) return [];

  const data = await apiRequest('/api/players/ratings/bulk', {
    method: 'POST',
    body: { ids: ids.slice(0, MAX_BULK_RATING_IDS) },
    signal,
    fallbackError: 'Failed to load ratings.',
  });
  if (!Array.isArray(data)) return [];
  return data.filter(isCharacterRating).map((r) => ({ ...r, characterId: String(r.characterId) }));
}

// Returns the stored character, or null when it isn't stored (404) or the ID is invalid (400)
export async function fetchCharacter(
  id: string,
  signal?: AbortSignal
): Promise<CharacterSummary | null> {
  let data: unknown;
  try {
    data = await apiRequest(`/api/players/${encodeURIComponent(id)}`, {
      signal,
      fallbackError: 'Could not load character.',
    });
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 400)) {
      return null;
    }
    throw error;
  }

  if (data === null) return null;
  const character = normalizeCharacter(data, id);
  if (!character) {
    throw new Error('Received invalid character data. Please try again.');
  }
  return character;
}

// Explicit "Search by ID" lookup: checks MongoDB first (0 Lodestone calls) and falls back to Lodestone.
// Returns null when the character does not exist (404).
export async function lookupCharacterById(
  id: string,
  signal?: AbortSignal
): Promise<CharacterSummary | null> {
  let data: unknown;
  try {
    data = await apiRequest(`/api/players/lookup/${encodeURIComponent(id)}`, {
      signal,
      fallbackError: 'Could not look up this character right now. Please try again later.',
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return null;
    }
    throw error;
  }

  if (data === null) return null;
  const character = normalizeCharacter(data, id);
  if (!character) {
    throw new Error('Received invalid character data. Please try again.');
  }
  return character;
}

// Stores a character for a signed-in user; details are fetched from the Lodestone by the server
export async function syncCharacter(
  id: string,
  token: string,
  signal?: AbortSignal
): Promise<CharacterSummary> {
  const data = await apiRequestWithBody('/api/players/sync', {
    method: 'POST',
    body: { id },
    token,
    signal,
    fallbackError: 'Failed to sync character.',
  });
  const character = normalizeCharacter(data, id);
  if (!character) {
    throw new Error('Received invalid character data. Please try again.');
  }
  return character;
}

export interface RefreshCharacterResponse {
  character: CharacterSummary;
  refreshed: boolean;
  retryAfterSeconds: number;
}

// On-demand refresh of a stored character from the Lodestone (per-character cooldown enforced server-side)
export async function refreshCharacter(
  id: string,
  signal?: AbortSignal
): Promise<RefreshCharacterResponse> {
  const data = await apiRequestWithBody(`/api/players/${encodeURIComponent(id)}/refresh`, {
    method: 'POST',
    signal,
    fallbackError: 'Could not update this character right now. Please try again later.',
  });
  if (!isRecord(data)) {
    throw new Error('Received invalid character data. Please try again.');
  }
  const character = normalizeCharacter(data.character, id);
  if (!character) {
    throw new Error('Received invalid character data. Please try again.');
  }
  const retryAfterSeconds =
    typeof data.retryAfterSeconds === 'number' && Number.isFinite(data.retryAfterSeconds)
      ? Math.max(0, Math.ceil(data.retryAfterSeconds))
      : 0;
  return {
    character,
    refreshed: Boolean(data.refreshed),
    retryAfterSeconds,
  };
}

function isApiReview(value: unknown): value is ApiReview {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.rating === 'number' &&
    typeof value.comment === 'string'
  );
}

export interface PaginatedCharacterReviewsResponse {
  reviews: ApiReview[];
  nextCursor: string | null;
  hasMore: boolean;
  stats?: CharacterReviewStats;
  hasOwnReview?: boolean;
}

export interface PaginatedUserReviewsResponse {
  reviews: ApiReview[];
  totalCount?: number;
  nextCursor: string | null;
  hasMore: boolean;
}

function parseReviewStats(value: unknown): CharacterReviewStats | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.totalReviews !== 'number' ||
    typeof value.roundedAverage !== 'number' ||
    !Array.isArray(value.dynamicRatings) ||
    typeof value.playAgainPercent !== 'number' ||
    typeof value.recommendPercent !== 'number'
  ) {
    return undefined;
  }
  return {
    totalReviews: value.totalReviews,
    roundedAverage: value.roundedAverage,
    dynamicRatings: value.dynamicRatings.map((n) => (typeof n === 'number' ? n : 0)),
    playAgainPercent: value.playAgainPercent,
    recommendPercent: value.recommendPercent,
  };
}

export async function fetchCharacterReviews(
  characterId: string,
  options: {
    token?: string | null;
    cursor?: string | null;
    limit?: number;
    signal?: AbortSignal;
  } = {}
): Promise<PaginatedCharacterReviewsResponse> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.cursor) params.set('cursor', options.cursor);
  const qs = params.toString();

  const data = await apiRequest(
    `/api/reviews/${encodeURIComponent(characterId)}/reviews${qs ? `?${qs}` : ''}`,
    {
      token: options.token,
      signal: options.signal,
      fallbackError: 'Failed to fetch reviews.',
    }
  );
  if (!isRecord(data)) {
    return { reviews: [], nextCursor: null, hasMore: false };
  }
  const reviews = Array.isArray(data.reviews) ? data.reviews.filter(isApiReview) : [];
  return {
    reviews,
    nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
    hasMore: data.hasMore === true,
    stats: parseReviewStats(data.stats),
    hasOwnReview: typeof data.hasOwnReview === 'boolean' ? data.hasOwnReview : undefined,
  };
}

export async function fetchMyCharacterReview(
  characterId: string,
  token: string,
  signal?: AbortSignal
): Promise<ApiReview | null> {
  const data = await apiRequest<{ review?: unknown }>(
    `/api/reviews/${encodeURIComponent(characterId)}/mine`,
    {
      token,
      signal,
      fallbackError: 'Failed to check your existing review.',
    }
  );
  return isApiReview(data?.review) ? data.review : null;
}

export async function fetchUserReviews(
  token: string,
  options: { cursor?: string | null; limit?: number; signal?: AbortSignal } = {}
): Promise<PaginatedUserReviewsResponse> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.cursor) params.set('cursor', options.cursor);
  const qs = params.toString();

  const data = await apiRequest(`/api/reviews/user${qs ? `?${qs}` : ''}`, {
    token,
    signal: options.signal,
    fallbackError: 'Failed to load your reviews.',
  });
  // Tolerate legacy bare-array responses while servers roll over
  if (Array.isArray(data)) {
    const reviews = data.filter(isApiReview);
    return { reviews, totalCount: reviews.length, nextCursor: null, hasMore: false };
  }
  if (!isRecord(data)) {
    return { reviews: [], totalCount: 0, nextCursor: null, hasMore: false };
  }
  const reviews = Array.isArray(data.reviews) ? data.reviews.filter(isApiReview) : [];
  return {
    reviews,
    totalCount: typeof data.totalCount === 'number' ? data.totalCount : undefined,
    nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
    hasMore: data.hasMore === true,
  };
}

export async function createReview(payload: ReviewPayload, token: string): Promise<void> {
  await apiRequest('/api/reviews', {
    method: 'POST',
    body: payload,
    token,
    fallbackError: 'Failed to submit review.',
  });
}

export async function updateReview(
  reviewId: string,
  payload: ReviewPayload,
  token: string
): Promise<void> {
  await apiRequest(`/api/reviews/${encodeURIComponent(reviewId)}`, {
    method: 'PUT',
    body: payload,
    token,
    fallbackError: 'Failed to update review.',
  });
}

export async function deleteReview(reviewId: string, token: string): Promise<void> {
  await apiRequest(`/api/reviews/${encodeURIComponent(reviewId)}`, {
    method: 'DELETE',
    token,
    fallbackError: 'Failed to delete the review.',
  });
}

export interface VoteResult {
  upvotes: number;
  downvotes: number;
  userVote: 'up' | 'down' | null;
}

// Returns the server's vote tallies, or null when the response didn't include them
export async function voteOnReview(
  reviewId: string,
  voteType: 'up' | 'down' | null,
  token: string
): Promise<VoteResult | null> {
  const data = await apiRequest(`/api/reviews/${encodeURIComponent(reviewId)}/vote`, {
    method: 'PATCH',
    body: { voteType },
    token,
    fallbackError: 'Failed to record your vote.',
  });
  if (
    isRecord(data) &&
    typeof data.upvotes === 'number' &&
    typeof data.downvotes === 'number' &&
    (data.userVote === 'up' || data.userVote === 'down' || data.userVote === null)
  ) {
    return { upvotes: data.upvotes, downvotes: data.downvotes, userVote: data.userVote };
  }
  return null;
}

export async function submitReport(reviewId: string, reason: string, token: string): Promise<void> {
  await apiRequest('/api/reports', {
    method: 'POST',
    body: { reviewId, reason },
    token,
    fallbackError: 'Failed to submit report.',
  });
}

function isModReport(value: unknown): value is ModReport {
  return isRecord(value) && typeof value._id === 'string' && typeof value.reviewId === 'string';
}

export async function fetchModReports(
  token: string,
  signal?: AbortSignal
): Promise<ModReportsResponse> {
  const data = await apiRequest('/api/mod/reports', {
    token,
    signal,
    fallbackError: 'Failed to load reports.',
  });

  // Tolerate the legacy bare-array response while servers roll over
  const rawReports = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.reports)
      ? data.reports
      : [];
  const reports = rawReports.filter(isModReport);
  const totalCount =
    isRecord(data) && typeof data.totalCount === 'number' && data.totalCount >= reports.length
      ? data.totalCount
      : reports.length;
  return { reports, totalCount };
}

// "keep" dismisses and "delete" removes the review; both resolve every report for that review
export async function processModReport(
  reportId: string,
  action: 'keep' | 'delete',
  token: string
): Promise<void> {
  await apiRequest(`/api/mod/reports/${encodeURIComponent(reportId)}`, {
    method: 'POST',
    body: { action },
    token,
    fallbackError: 'Failed to process report.',
  });
}

function isModUser(value: unknown): value is ModUserAccount {
  return isRecord(value) && typeof value.id === 'string' && typeof value.username === 'string';
}

export async function fetchModUsers(
  token: string,
  options: { query?: string; limit?: number; offset?: number } = {},
  signal?: AbortSignal
): Promise<PaginatedUsersResponse> {
  const params = new URLSearchParams();
  if (options.query) params.set('query', options.query);
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.offset !== undefined) params.set('offset', String(options.offset));
  const qs = params.toString();

  const data = await apiRequestWithBody(`/api/mod/users${qs ? `?${qs}` : ''}`, {
    token,
    signal,
    fallbackError: 'Failed to fetch users.',
  });
  if (!isRecord(data) || !Array.isArray(data.users)) {
    throw new Error('Received an invalid user list from the server.');
  }

  const users = data.users.filter(isModUser);
  return {
    users,
    totalCount: typeof data.totalCount === 'number' ? data.totalCount : users.length,
    limit: typeof data.limit === 'number' ? data.limit : (options.limit ?? users.length),
    offset: typeof data.offset === 'number' ? data.offset : (options.offset ?? 0),
  };
}

// Sets the desired ban state (idempotent) and returns the resulting account status
export async function setUserBanned(
  userId: string,
  banned: boolean,
  token: string
): Promise<{ status: 'active' | 'banned' }> {
  const data = await apiRequest(`/api/mod/users/${encodeURIComponent(userId)}/toggle-ban`, {
    method: 'PATCH',
    body: { banned },
    token,
    fallbackError: 'Failed to change account status.',
  });
  const status =
    isRecord(data) && (data.status === 'active' || data.status === 'banned')
      ? data.status
      : banned
        ? 'banned'
        : 'active';
  return { status };
}

export async function changeUserRole(
  userId: string,
  role: 'user' | 'mod',
  token: string
): Promise<void> {
  await apiRequest(`/api/mod/users/${encodeURIComponent(userId)}/change-role`, {
    method: 'PATCH',
    body: { role },
    token,
    fallbackError: 'Failed to change role.',
  });
}

export async function deleteModUser(userId: string, token: string): Promise<void> {
  await apiRequest(`/api/mod/users/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
    token,
    fallbackError: 'Failed to delete user.',
  });
}

const VALID_API_GATE_STATUSES: ReadonlySet<string> = new Set([
  'ONLINE',
  'DEGRADED',
  'OFFLINE',
  'RATE_LIMITED',
  'BLOCKED',
]);

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export async function fetchAdminStats(token: string, signal?: AbortSignal): Promise<AdminStats> {
  const data = await apiRequestWithBody('/api/admin/stats', {
    token,
    signal,
    fallbackError: 'Failed to load statistics.',
  });
  if (
    !isRecord(data) ||
    !isFiniteNonNegativeNumber(data.totalUsers) ||
    !isFiniteNonNegativeNumber(data.characterLookups) ||
    !isFiniteNonNegativeNumber(data.totalReviews) ||
    !isFiniteNonNegativeNumber(data.cacheHitRate) ||
    !isFiniteNonNegativeNumber(data.openReports) ||
    typeof data.apiGateStatus !== 'string' ||
    !VALID_API_GATE_STATUSES.has(data.apiGateStatus)
  ) {
    throw new Error('Received invalid statistics from the server.');
  }
  return {
    totalUsers: data.totalUsers,
    characterLookups: data.characterLookups,
    totalReviews: data.totalReviews,
    apiGateStatus: data.apiGateStatus as AdminStats['apiGateStatus'],
    cacheHitRate: data.cacheHitRate,
    openReports: data.openReports,
    ...(isFiniteNonNegativeNumber(data.blockRemainingSeconds)
      ? { blockRemainingSeconds: data.blockRemainingSeconds }
      : {}),
    ...(isFiniteNonNegativeNumber(data.blockPauses) ? { blockPauses: data.blockPauses } : {}),
    ...(data.lastBlockDurationSec === null || isFiniteNonNegativeNumber(data.lastBlockDurationSec)
      ? { lastBlockDurationSec: data.lastBlockDurationSec }
      : {}),
  };
}
