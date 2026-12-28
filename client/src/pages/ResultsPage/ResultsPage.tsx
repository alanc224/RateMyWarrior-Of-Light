import { useEffect, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { PlayerInfo } from '../../types/player';
import ResultCard from '../../components/ResultCard';
import Pagination from '../../components/Pagination/Pagination';
import { searchCharacters, fetchBulkRatings } from '../../services/api';
import type { CharacterRating, SearchSource } from '../../services/api';
import { ApiError, isAbortError } from '../../services/http';
import { sortPlayersByRating } from '../../utils/character';
import { clampPage, parsePageParam } from '../../utils/pagination';
import { logger } from '../../utils/logger';
import { delay } from '../../utils/delay';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { queryKeys } from '../../queryClient';
import './ResultsPage.css';

const LEGACY_RESULTS_PER_PAGE = 10;
// Short pause on the loading screen before a search is sent, so rapid back-to-back searches
// don't burst the Lodestone. Leaving or changing the search during the pause sends nothing.
const SEARCH_DELAY_MS = 1500;

interface SearchPageData {
  results: PlayerInfo[];
  totalPages: number;
  paginated: boolean;
  source?: SearchSource;
  exactMatch?: boolean;
}

function ResultsPage() {
  const { world = '', query = '' } = useParams<{
    world?: string;
    query?: string;
  }>();
  const [searchParams, setSearchParams] = useSearchParams();
  // Keyed to the current (world, query) so switching searches resets back to instant local-first mode
  const currentSearchKey = `${world.toLowerCase()}|${query.toLowerCase()}`;
  const [lodestoneRequestedKey, setLodestoneRequestedKey] = useState<string | null>(null);
  const userRequestedLodestone = lodestoneRequestedKey === currentSearchKey;

  const rawPageParam = searchParams.get('page');
  const requestedPage = parsePageParam(rawPageParam);

  useDocumentTitle(query ? `Search results for "${query}"` : 'Search results');

  const hasRequiredParams = Boolean(query.trim() && world.trim());

  // Stage 1: instant local-first search against MongoDB + 12h search cache (0ms delay, 0 Lodestone hits)
  const localQuery = useQuery<SearchPageData>({
    queryKey: queryKeys.search(world, query, requestedPage, 'local'),
    enabled: hasRequiredParams && !userRequestedLodestone,
    staleTime: 5 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
    queryFn: async ({ signal }) => {
      const searchResp = await searchCharacters(query, world, requestedPage, signal, 'local');
      return {
        results: searchResp.results,
        totalPages: searchResp.totalPages,
        paginated: searchResp.paginated,
        source: searchResp.source,
        exactMatch: searchResp.exactMatch,
      };
    },
  });

  // Automatically fall back to the Lodestone only when local DB + cache returned 0 matches on page 1
  const autoFallbackToLodestone =
    localQuery.isSuccess &&
    localQuery.data.source === 'local' &&
    requestedPage === 1 &&
    localQuery.data.results.length === 0;
  const shouldFetchLodestone =
    hasRequiredParams && (userRequestedLodestone || autoFallbackToLodestone);

  // Stage 2: Lodestone search (kept behind the 1.5s anti-burst delay and 30m browser staleTime)
  const lodestoneQuery = useQuery<SearchPageData>({
    queryKey: queryKeys.search(world, query, requestedPage, 'lodestone'),
    enabled: shouldFetchLodestone,
    staleTime: 30 * 60 * 1000,
    gcTime: 30 * 60 * 1000,
    queryFn: async ({ signal }) => {
      await delay(SEARCH_DELAY_MS, signal);
      const searchResp = await searchCharacters(query, world, requestedPage, signal, 'lodestone');
      return {
        results: searchResp.results,
        totalPages: searchResp.totalPages,
        paginated: searchResp.paginated,
        source: 'lodestone',
      };
    },
  });

  // Prefer Lodestone data once loaded; fall back to local data so stored results stay visible even if Lodestone errors
  const activeData = lodestoneQuery.data ?? localQuery.data;
  const rawResults = activeData?.results;
  const resultIds = useMemo(() => (rawResults ?? []).map((r) => r.id), [rawResults]);

  // Ratings are fetched separately from MongoDB so review mutations only refresh ratings (0 Lodestone calls)
  const ratingsQuery = useQuery<CharacterRating[]>({
    queryKey: queryKeys.bulkRatings(resultIds),
    enabled: resultIds.length > 0,
    staleTime: 60 * 1000,
    queryFn: async ({ signal }) => {
      try {
        return await fetchBulkRatings(resultIds, signal);
      } catch (ratingsError) {
        if (isAbortError(ratingsError) || signal.aborted) throw ratingsError;
        logger.warn('Ratings lookup failed. Showing results without ratings.', ratingsError);
        return [];
      }
    },
  });

  const results = useMemo<PlayerInfo[]>(() => {
    if (!rawResults || rawResults.length === 0) return [];
    const ratingsById = new Map((ratingsQuery.data ?? []).map((r) => [r.characterId, r]));
    return sortPlayersByRating(
      rawResults.map((char) => {
        const ratingInfo = ratingsById.get(char.id);
        return {
          ...char,
          rating: ratingInfo?.rating || 0,
          reviewCount: ratingInfo?.reviewCount || 0,
        };
      })
    );
  }, [rawResults, ratingsQuery.data]);

  const hasLocalResults = Boolean(localQuery.data && localQuery.data.results.length > 0);
  // Full-screen spinner only when we have nothing to show yet (never hide stored results while checking Lodestone)
  const loading =
    hasRequiredParams &&
    !hasLocalResults &&
    ((!userRequestedLodestone && localQuery.isPending) ||
      (shouldFetchLodestone && lodestoneQuery.isPending));

  const activeErrorObj = shouldFetchLodestone
    ? lodestoneQuery.error
    : localQuery.isError
      ? localQuery.error
      : null;
  const isLodestoneBlocked =
    activeErrorObj instanceof ApiError && activeErrorObj.code === 'LODESTONE_BLOCKED';
  const error = activeErrorObj
    ? activeErrorObj instanceof Error
      ? activeErrorObj.message
      : 'Failed to load characters. Please try again.'
    : null;

  // Only show the local-database notice when we actually have stored results and Lodestone isn't blocked
  const isShowingLocalOnly =
    hasLocalResults &&
    activeData?.source === 'local' &&
    !lodestoneQuery.isSuccess &&
    !isLodestoneBlocked;
  const isFetchingLodestoneMore = userRequestedLodestone && lodestoneQuery.isFetching;

  const isServerPaginated = activeData?.paginated ?? true;
  const serverTotalPages = activeData?.totalPages ?? 1;

  // Server pagination returns up to 50 results per Lodestone page; legacy proxies return all results at once
  const totalPages = isServerPaginated
    ? serverTotalPages
    : Math.max(1, Math.ceil(results.length / LEGACY_RESULTS_PER_PAGE));
  const hasLoadedTotals = Boolean(activeData) && !isFetchingLodestoneMore;
  const currentPage = hasLoadedTotals ? clampPage(requestedPage, totalPages) : requestedPage;

  // Keep the URL canonical: drop invalid/out-of-range page params (and clamp to totalPages once known)
  useEffect(() => {
    const canonical = currentPage <= 1 ? null : String(currentPage);
    if (rawPageParam === canonical) return;
    if (!hasLoadedTotals && rawPageParam === String(requestedPage)) return;
    const nextParams = new URLSearchParams(searchParams);
    if (canonical === null) nextParams.delete('page');
    else nextParams.set('page', canonical);
    setSearchParams(nextParams, { replace: true });
  }, [currentPage, requestedPage, rawPageParam, hasLoadedTotals, searchParams, setSearchParams]);

  function goToPage(page: number) {
    const nextParams = new URLSearchParams(searchParams);
    const target = clampPage(page, totalPages);
    if (target <= 1) {
      nextParams.delete('page');
    } else {
      nextParams.set('page', String(target));
    }
    setSearchParams(nextParams);
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
  }

  function handleSearchLodestone() {
    if (requestedPage !== 1) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('page');
      setSearchParams(nextParams, { replace: true });
    }
    setLodestoneRequestedKey(currentSearchKey);
  }

  const startIndex = (currentPage - 1) * LEGACY_RESULTS_PER_PAGE;
  const endIndex = startIndex + LEGACY_RESULTS_PER_PAGE;
  const displayedResults = isServerPaginated ? results : results.slice(startIndex, endIndex);

  if (!world.trim()) {
    return (
      <main className="results-page">
        <div className="results-page__container">
          <div className="results-page__no-results">
            <p className="results-page__no-results-title">World required</p>
            <p className="results-page__no-results-subtitle">
              Please select a world in the search bar to search for a player.
            </p>
          </div>
        </div>
      </main>
    );
  }

  if (loading) {
    return (
      <main className="results-page__loading">
        <div className="results-page__spinner" aria-hidden="true"></div>
        <p className="results-page__loading-message" role="status" aria-live="polite">
          {shouldFetchLodestone ? 'Searching the Lodestone…' : 'Loading search results…'}
        </p>
      </main>
    );
  }

  const retryFetching = shouldFetchLodestone ? lodestoneQuery.isFetching : localQuery.isFetching;

  return (
    <main className="results-page">
      <div className="results-page__container">
        <div className="results-page__header">
          <h1 className="results-page__title">
            Player: "{query}"{world && <span className="results-page__world"> on {world}</span>}
          </h1>
          <p className="results-page__count">
            {isServerPaginated ? (
              <>
                Showing {displayedResults.length} Player{displayedResults.length !== 1 ? 's' : ''}
                {totalPages > 1 && (
                  <span>
                    {' '}
                    (Page {currentPage} of {totalPages})
                  </span>
                )}
              </>
            ) : (
              <>
                Found {results.length} Player{results.length !== 1 ? 's' : ''}
                {results.length > LEGACY_RESULTS_PER_PAGE && (
                  <span>
                    {' '}
                    (Showing {startIndex + 1}-{Math.min(endIndex, results.length)})
                  </span>
                )}
              </>
            )}
          </p>
        </div>

        {isShowingLocalOnly && (
          <div className="results-page__source-banner" role="status" aria-live="polite">
            <span className="results-page__source-text">
              {isFetchingLodestoneMore
                ? 'Searching the Lodestone for more players…'
                : activeData?.exactMatch
                  ? 'Found this player in our database. Renamed or transferred recently?'
                  : "Showing players already in our database. Don't see who you're looking for?"}
            </span>
            {!isLodestoneBlocked && (
              <button
                type="button"
                className="results-page__lodestone-btn"
                disabled={isFetchingLodestoneMore}
                onClick={handleSearchLodestone}
              >
                {isFetchingLodestoneMore ? 'Searching…' : 'Search the Lodestone'}
              </button>
            )}
          </div>
        )}

        {error && (
          <div className="results-page__error" role="alert">
            <p>{error}</p>
            {!isLodestoneBlocked && (
              <button
                type="button"
                disabled={retryFetching}
                onClick={() => {
                  void (shouldFetchLodestone ? lodestoneQuery.refetch() : localQuery.refetch());
                }}
              >
                {retryFetching ? 'Retrying...' : 'Retry'}
              </button>
            )}
          </div>
        )}

        {displayedResults.length > 0 && (
          <div className="results-page__grid">
            {displayedResults.map((player) => (
              <ResultCard key={player.id} player={player} />
            ))}
          </div>
        )}

        {!error && displayedResults.length === 0 && (
          <div className="results-page__no-results">
            <p className="results-page__no-results-title">
              {totalPages > 1
                ? `No matching players on page ${currentPage} of ${totalPages}.`
                : 'No players found.'}
            </p>
            <p className="results-page__no-results-subtitle">
              {totalPages > 1
                ? 'Other Lodestone pages may still contain matching characters.'
                : `No players found matching "${query}"${world ? ` on ${world}` : ''}`}
            </p>
          </div>
        )}

        {displayedResults.length > 0 && totalPages > 1 && (
          <Pagination currentPage={currentPage} totalPages={totalPages} onPageChange={goToPage} />
        )}
      </div>
    </main>
  );
}

export default ResultsPage;
