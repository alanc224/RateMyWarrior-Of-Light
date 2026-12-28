import { QueryClient } from '@tanstack/react-query';
import { ApiError } from './services/http';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60 * 1000,
      gcTime: 5 * 60 * 1000,
      refetchOnWindowFocus: false,
      retry(failureCount, error) {
        // Never retry client errors (4xx) or rate-limit/busy responses
        if (
          error instanceof ApiError &&
          (error.status < 500 || error.status === 503 || error.status === 429)
        ) {
          return false;
        }
        return failureCount < 1;
      },
    },
  },
});

export const queryKeys = {
  search: (world: string, query: string, page: number, source: 'local' | 'lodestone' = 'local') =>
    ['search', source, world.toLowerCase(), query.toLowerCase(), page] as const,
  bulkRatings: (ids: string[]) => ['bulkRatings', ids.join(',')] as const,
  recentPlayers: () => ['recentPlayers'] as const,
  character: (id: string) => ['character', id] as const,
  reviews: (characterId: string, userId?: string | null) =>
    ['reviews', characterId, userId ?? 'anon'] as const,
  userReviews: (userId: string) => ['userReviews', userId] as const,
  adminStats: (userId: string) => ['adminStats', userId] as const,
};
