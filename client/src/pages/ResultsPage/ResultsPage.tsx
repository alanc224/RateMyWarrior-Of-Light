import { useEffect } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { PlayerInfo } from '../../types/player';
import ResultCard from '../../components/ResultCard';
import Pagination from '../../components/Pagination/Pagination';
import { searchCharacters, fetchBulkRatings } from '../../services/api';
import type { CharacterRating } from '../../services/api';
import { isAbortError } from '../../services/http';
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
}

function ResultsPage() {
  const { world = '', query = '' } = useParams<{
    world?: string;
    query?: string;
  }>();
  const [searchParams, setSearchParams] = useSearchParams();

  const rawPageParam = searchParams.get('page');
  const requestedPage = parsePageParam(rawPageParam);

  useDocumentTitle(query ? `Search results for "${query}"` : 'Search results');

  const searchQuery = useQuery<SearchPageData>({
    queryKey: queryKeys.search(world, query, requestedPage),
    enabled: Boolean(query.trim()),
    staleTime: 2 * 60 * 1000,
    queryFn: async ({ signal }) => {
      await delay(SEARCH_DELAY_MS, signal);
      const searchResp = await searchCharacters(query, world, requestedPage, signal);
      if (searchResp.results.length === 0) {
        return {
          results: [],
          totalPages: searchResp.totalPages,
          paginated: searchResp.paginated,
        };
      }

      let ratingsData: CharacterRating[] = [];
      try {
        ratingsData = await fetchBulkRatings(
          searchResp.results.map((d) => d.id),
          signal
        );
      } catch (ratingsError) {
        if (isAbortError(ratingsError) || signal.aborted) throw ratingsError;
        logger.warn('Ratings lookup failed. Showing results without ratings.', ratingsError);
      }

      const ratingsById = new Map(ratingsData.map((r) => [r.characterId, r]));
      const enriched = sortPlayersByRating(
        searchResp.results.map((char) => {
          const ratingInfo = ratingsById.get(char.id);
          return {
            ...char,
            rating: ratingInfo?.rating || 0,
            reviewCount: ratingInfo?.reviewCount || 0,
          };
        })
      );

      return {
        results: enriched,
        totalPages: searchResp.totalPages,
        paginated: searchResp.paginated,
      };
    },
  });

  const loading = Boolean(query.trim()) && searchQuery.isPending;
  const error = searchQuery.isError
    ? searchQuery.error instanceof Error
      ? searchQuery.error.message
      : 'Failed to load characters. Please try again.'
    : null;

  const results = searchQuery.data?.results ?? [];
  const isServerPaginated = searchQuery.data?.paginated ?? true;
  const serverTotalPages = searchQuery.data?.totalPages ?? 1;

  // Server pagination returns up to 50 results per Lodestone page; legacy proxies return all results at once
  const totalPages = isServerPaginated
    ? serverTotalPages
    : Math.max(1, Math.ceil(results.length / LEGACY_RESULTS_PER_PAGE));
  const hasLoadedTotals = searchQuery.isSuccess;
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

  const startIndex = (currentPage - 1) * LEGACY_RESULTS_PER_PAGE;
  const endIndex = startIndex + LEGACY_RESULTS_PER_PAGE;
  const displayedResults = isServerPaginated ? results : results.slice(startIndex, endIndex);

  if (loading) {
    return (
      <main className="results-page__loading">
        <div className="results-page__spinner" aria-hidden="true"></div>
        <p className="results-page__loading-message" role="status" aria-live="polite">
          Loading search results…
        </p>
      </main>
    );
  }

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

        {error && (
          <div className="results-page__error" role="alert">
            <p>{error}</p>
            <button
              type="button"
              disabled={searchQuery.isFetching}
              onClick={() => {
                void searchQuery.refetch();
              }}
            >
              {searchQuery.isFetching ? 'Retrying...' : 'Retry'}
            </button>
          </div>
        )}

        {!error && displayedResults.length > 0 && (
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

        {!error && totalPages > 1 && (
          <Pagination currentPage={currentPage} totalPages={totalPages} onPageChange={goToPage} />
        )}
      </div>
    </main>
  );
}

export default ResultsPage;
