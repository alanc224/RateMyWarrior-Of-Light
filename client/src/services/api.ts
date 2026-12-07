import type { PlayerInfo } from '../types/player';
import type { UserRole } from '../hooks/useUserRole';
import { ApiError, apiRequest, isAbortError } from './http';

interface LodestoneSearchResult {
  ID: number;
  Name: string;
  World: string;
  Avatar: string;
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
  rating?: number;
  reviewCount?: number;
}

export interface ApiReview {
  id: string;
  character_id: string;
  character_name: string;
  server: string;
  rating: number;
  comment: string;
  date: string | null;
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
  characterName: string;
  server: string;
  reason: string;
  reviewId: string;
  reviewContent: string;
  reporterUsername: string;
  reviewOwnerUsername: string;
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
  apiGateStatus: 'ONLINE' | 'DEGRADED' | 'OFFLINE' | 'RATE_LIMITED';
  cacheHitRate: number;
  openReports: number;
}

export interface SearchCharactersResponse {
  results: PlayerInfo[];
  page: number;
  totalPages: number;
  paginated: boolean;
}

interface RawSearchPageResponse {
  results?: LodestoneSearchResult[];
  page?: number;
  totalPages?: number;
  paginated?: boolean;
}

const BULK_RATINGS_CHUNK_SIZE = 1000;

function mapLodestoneResult(char: LodestoneSearchResult): PlayerInfo {
  return {
    id: String(char.ID),
    characterName: char.Name,
    serverName: char.World,
    portrait: char.Avatar,
  };
}

/**
 * Search for characters by name (world is optional, page defaults to 1).
 * The backend scrapes one Lodestone page (up to 50 characters) per request.
 */
export async function searchCharacters(
  name: string,
  world: string,
  page = 1,
  signal?: AbortSignal
): Promise<SearchCharactersResponse> {
  const params = new URLSearchParams({ name, world, page: String(page) });
  try {
    const data = await apiRequest<RawSearchPageResponse | LodestoneSearchResult[] | null>(
      `/api/characters?${params.toString()}`,
      {
        signal,
        fallbackError: 'Failed to search characters. Please try again.',
      }
    );

    if (Array.isArray(data)) {
      return {
        results: data.map(mapLodestoneResult),
        page: 1,
        totalPages: 1,
        paginated: false,
      };
    }

    const rawResults = Array.isArray(data?.results) ? data.results : [];
    return {
      results: rawResults.map(mapLodestoneResult),
      page: data?.page ?? page,
      totalPages: Math.max(1, data?.totalPages ?? 1),
      paginated: Boolean(data?.paginated),
    };
  } catch (error) {
    if (isAbortError(error)) throw error;
    console.error('Error searching characters:', error);
    throw error instanceof Error
      ? error
      : new Error('Failed to search characters. Please try again.');
  }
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

  const data = await apiRequest<CharacterSuggestion[]>(
    `/api/players/suggest?${params.toString()}`,
    {
      signal,
      fallbackError: 'Failed to load suggestions.',
    }
  );
  return Array.isArray(data) ? data : [];
}

// Average rating and review count for each character ID (IDs without reviews are omitted)
export async function fetchBulkRatings(
  ids: string[],
  signal?: AbortSignal
): Promise<CharacterRating[]> {
  if (ids.length === 0) return [];

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += BULK_RATINGS_CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + BULK_RATINGS_CHUNK_SIZE));
  }

  const responses = await Promise.all(
    chunks.map((chunk) =>
      apiRequest<CharacterRating[]>('/api/players/ratings/bulk', {
        method: 'POST',
        body: { ids: chunk },
        signal,
        fallbackError: 'Failed to load ratings.',
      })
    )
  );
  return responses.flat();
}

export async function fetchCharacter(id: string, signal?: AbortSignal): Promise<unknown | null> {
  try {
    return await apiRequest<unknown>(`/api/players/${encodeURIComponent(id)}`, {
      signal,
      fallbackError: 'Could not load character.',
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

// Stores a character for a signed-in user; details are fetched from the Lodestone by the server
export function syncCharacter(id: string, token: string, signal?: AbortSignal): Promise<unknown> {
  return apiRequest<unknown>('/api/players/sync', {
    method: 'POST',
    body: { id },
    token,
    signal,
    fallbackError: 'Failed to sync character.',
  });
}

export async function fetchCharacterReviews(
  characterId: string,
  token?: string | null,
  signal?: AbortSignal
): Promise<ApiReview[]> {
  const data = await apiRequest<{ reviews?: ApiReview[] }>(
    `/api/reviews/${encodeURIComponent(characterId)}/reviews`,
    {
      token,
      signal,
      fallbackError: 'Failed to fetch reviews.',
    }
  );
  return Array.isArray(data?.reviews) ? data.reviews : [];
}

export async function fetchMyCharacterReview(
  characterId: string,
  token: string,
  signal?: AbortSignal
): Promise<ApiReview | null> {
  const data = await apiRequest<{ review?: ApiReview | null }>(
    `/api/reviews/${encodeURIComponent(characterId)}/mine`,
    {
      token,
      signal,
      fallbackError: 'Failed to check your existing review.',
    }
  );
  return data?.review ?? null;
}

export async function fetchUserReviews(token: string, signal?: AbortSignal): Promise<ApiReview[]> {
  const data = await apiRequest<ApiReview[]>('/api/reviews/user', {
    token,
    signal,
    fallbackError: 'Failed to load your reviews.',
  });
  return Array.isArray(data) ? data : [];
}

export function createReview(payload: ReviewPayload, token: string): Promise<void> {
  return apiRequest('/api/reviews', {
    method: 'POST',
    body: payload,
    token,
    fallbackError: 'Failed to submit review.',
  });
}

export function updateReview(
  reviewId: string,
  payload: ReviewPayload,
  token: string
): Promise<void> {
  return apiRequest(`/api/reviews/${encodeURIComponent(reviewId)}`, {
    method: 'PUT',
    body: payload,
    token,
    fallbackError: 'Failed to update review.',
  });
}

export function deleteReview(reviewId: string, token: string): Promise<void> {
  return apiRequest(`/api/reviews/${encodeURIComponent(reviewId)}`, {
    method: 'DELETE',
    token,
    fallbackError: 'Failed to delete the review.',
  });
}

export function voteOnReview(
  reviewId: string,
  voteType: 'up' | 'down' | null,
  token: string
): Promise<{ upvotes: number; downvotes: number; userVote: 'up' | 'down' | null }> {
  return apiRequest(`/api/reviews/${encodeURIComponent(reviewId)}/vote`, {
    method: 'PATCH',
    body: { voteType },
    token,
    fallbackError: 'Failed to record your vote.',
  });
}

export function submitReport(reviewId: string, reason: string, token: string): Promise<void> {
  return apiRequest('/api/reports', {
    method: 'POST',
    body: { reviewId, reason },
    token,
    fallbackError: 'Failed to submit report.',
  });
}

export async function fetchModReports(token: string, signal?: AbortSignal): Promise<ModReport[]> {
  const data = await apiRequest<ModReport[]>('/api/mod/reports', {
    token,
    signal,
    fallbackError: 'Failed to load reports.',
  });
  return Array.isArray(data) ? data : [];
}

export function processModReport(
  reportId: string,
  action: 'keep' | 'delete',
  token: string
): Promise<void> {
  return apiRequest(`/api/mod/reports/${encodeURIComponent(reportId)}`, {
    method: 'POST',
    body: { action },
    token,
    fallbackError: 'Failed to process report.',
  });
}

export function fetchModUsers(
  token: string,
  options: { query?: string; limit?: number; offset?: number } = {},
  signal?: AbortSignal
): Promise<PaginatedUsersResponse> {
  const params = new URLSearchParams();
  if (options.query) params.set('query', options.query);
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.offset !== undefined) params.set('offset', String(options.offset));
  const qs = params.toString();

  return apiRequest<PaginatedUsersResponse>(`/api/mod/users${qs ? `?${qs}` : ''}`, {
    token,
    signal,
    fallbackError: 'Failed to fetch users.',
  });
}

export function toggleUserBan(
  userId: string,
  token: string
): Promise<{ status: 'active' | 'banned' }> {
  return apiRequest(`/api/mod/users/${encodeURIComponent(userId)}/toggle-ban`, {
    method: 'PATCH',
    token,
    fallbackError: 'Failed to change account status.',
  });
}

export function changeUserRole(userId: string, role: 'user' | 'mod', token: string): Promise<void> {
  return apiRequest(`/api/mod/users/${encodeURIComponent(userId)}/change-role`, {
    method: 'PATCH',
    body: { role },
    token,
    fallbackError: 'Failed to change role.',
  });
}

export function deleteModUser(userId: string, token: string): Promise<void> {
  return apiRequest(`/api/mod/users/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
    token,
    fallbackError: 'Failed to delete user.',
  });
}

export function fetchAdminStats(token: string, signal?: AbortSignal): Promise<AdminStats> {
  return apiRequest<AdminStats>('/api/admin/stats', {
    token,
    signal,
    fallbackError: 'Failed to load statistics.',
  });
}
