import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import type { PlayerInfo } from '../../types/player';
import ResultCard from '../../components/ResultCard';
import Pagination from '../../components/Pagination/Pagination';
import { searchCharacters, fetchBulkRatings } from '../../services/api';
import type { CharacterRating } from '../../services/api';
import { isAbortError } from '../../services/http';
import { sortPlayersByRating } from '../../utils/character';
import './ResultsPage.css';

const LEGACY_RESULTS_PER_PAGE = 10;

interface CachedPage {
  results: PlayerInfo[];
  totalPages: number;
  paginated: boolean;
}

function ResultsPage() {
  const { world, query } = useParams<{
    world?: string;
    query?: string;
  }>();

  const searchKey = `${world || ''}|${query || ''}`;
  const [results, setResults] = useState<PlayerInfo[]>([]);
  const [pageState, setPageState] = useState({ key: searchKey, page: 1 });
  const currentPage = pageState.key === searchKey ? pageState.page : 1;
  const [serverTotalPages, setServerTotalPages] = useState(1);
  const [isServerPaginated, setIsServerPaginated] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const pageCacheRef = useRef<Map<string, CachedPage>>(new Map());
  const navigate = useNavigate();

  // Clear cached pages whenever search terms change
  useEffect(() => {
    pageCacheRef.current.clear();
  }, [searchKey]);

  useEffect(() => {
    const controller = new AbortController();
    const requestPage = isServerPaginated ? currentPage : 1;
    const cacheKey = `${searchKey}|${requestPage}`;

    async function fetchData() {
      if (!query) {
        setLoading(false);
        return;
      }

      const cached = pageCacheRef.current.get(cacheKey);
      if (cached) {
        setResults(cached.results);
        setServerTotalPages(cached.totalPages);
        setIsServerPaginated(cached.paginated);
        setError(null);
        setLoading(false);
        return;
      }

      setLoading(true);
      setError(null);

      try {
        const searchResp = await searchCharacters(
          query,
          world || '',
          requestPage,
          controller.signal
        );
        if (controller.signal.aborted) return;

        if (searchResp.results.length === 0) {
          const emptyPage: CachedPage = {
            results: [],
            totalPages: searchResp.totalPages,
            paginated: searchResp.paginated,
          };
          pageCacheRef.current.set(cacheKey, emptyPage);
          setResults([]);
          setServerTotalPages(searchResp.totalPages);
          setIsServerPaginated(searchResp.paginated);
          return;
        }

        let ratingsData: CharacterRating[] = [];
        try {
          ratingsData = await fetchBulkRatings(
            searchResp.results.map((d) => d.id),
            controller.signal
          );
        } catch (ratingsError) {
          if (isAbortError(ratingsError) || controller.signal.aborted) return;
          console.warn('Ratings lookup failed. Showing results without ratings.', ratingsError);
        }
        if (controller.signal.aborted) return;

        const ratingsById = new Map(ratingsData.map((r) => [String(r.characterId), r]));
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

        pageCacheRef.current.set(cacheKey, {
          results: enriched,
          totalPages: searchResp.totalPages,
          paginated: searchResp.paginated,
        });
        setResults(enriched);
        setServerTotalPages(searchResp.totalPages);
        setIsServerPaginated(searchResp.paginated);
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return;
        console.error('Error fetching characters:', err);
        setError(
          err instanceof Error ? err.message : 'Failed to load characters. Please try again.'
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    fetchData();
    return () => {
      controller.abort();
    };
  }, [world, query, searchKey, currentPage, isServerPaginated]);

  const handleCardClick = useCallback(
    (player: PlayerInfo) => {
      navigate(`/detailpage/${encodeURIComponent(player.id)}`, { state: player });
    },
    [navigate]
  );

  function goToPage(page: number) {
    setPageState({ key: searchKey, page });
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
  }

  // Server pagination returns up to 50 results per Lodestone page; legacy proxies return all results at once
  const totalPages = isServerPaginated
    ? serverTotalPages
    : Math.max(1, Math.ceil(results.length / LEGACY_RESULTS_PER_PAGE));
  const startIndex = (currentPage - 1) * LEGACY_RESULTS_PER_PAGE;
  const endIndex = startIndex + LEGACY_RESULTS_PER_PAGE;
  const displayedResults = isServerPaginated ? results : results.slice(startIndex, endIndex);

  if (loading) {
    return (
      <div className="results-page__loading" role="status">
        <div className="results-page__spinner"></div>
        <p className="results-page__loading-message">Searching Lodestone...</p>
        <p className="results-page__loading-tip">May take a while if the server is booting up.</p>
      </div>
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
            <button type="button" onClick={() => window.location.reload()}>
              Retry
            </button>
          </div>
        )}

        {!error && displayedResults.length > 0 && (
          <div className="results-page__grid">
            {displayedResults.map((player) => (
              <ResultCard key={player.id} player={player} onClick={handleCardClick} />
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
