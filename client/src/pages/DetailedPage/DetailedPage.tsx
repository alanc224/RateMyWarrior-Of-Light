import { useState, useRef, useMemo, useCallback, useEffect } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { useClerk } from '@clerk/clerk-react';
import {
  useQuery,
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import './DetailedPage.css';
import Review from '../../components/Review/Review';
import Modal from '../../components/Modal/Modal';
import FeedbackBanner from '../../components/FeedbackBanner/FeedbackBanner';
import CharacterSummaryCard from './CharacterSummaryCard';
import ReportReviewModal from './ReportReviewModal';
import { findWorldByName } from '../../data/worlds';
import { isValidCharacterId, normalizeCharacter } from '../../utils/character';
import type { CharacterSummary } from '../../utils/character';
import { formatDate } from '../../utils/date';
import {
  fetchCharacter,
  syncCharacter,
  refreshCharacter,
  fetchCharacterReviews,
  deleteReview,
  submitReport,
} from '../../services/api';
import type { ApiReview } from '../../services/api';
import { useApiToken } from '../../hooks/useApiToken';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { logger } from '../../utils/logger';
import { queryKeys } from '../../queryClient';
import type { CharacterReviewStats, ReviewItem, ReviewVoteState } from '../../types/review';
import type { RatingPageState } from '../../types/navigation';

const REVIEWS_PAGE_SIZE = 10;
// Matches the server's per-character manual refresh cooldown (30 minutes)
const MANUAL_REFRESH_COOLDOWN_MS = 30 * 60 * 1000;

const REGION_CODES: Record<string, string> = {
  'North America': 'na',
  Europe: 'eu',
  Japan: 'jp',
  Oceania: 'oc',
};

const EMPTY_STATS: CharacterReviewStats = {
  totalReviews: 0,
  roundedAverage: 0,
  dynamicRatings: [0, 0, 0, 0, 0],
  playAgainPercent: 0,
  recommendPercent: 0,
};

interface CachedCharacterReviewsPage {
  reviews: ReviewItem[];
  nextCursor: string | null;
  hasMore: boolean;
  stats?: CharacterReviewStats;
  hasOwnReview?: boolean;
}

const toReviewItem = (r: ApiReview): ReviewItem => ({
  id: r.id,
  rating: r.rating,
  comment: r.comment,
  date: formatDate(r.date),
  editedAt: r.editedAt ? formatDate(r.editedAt) : null,
  playAgain: Boolean(r.playAgain),
  recommend: Boolean(r.recommend),
  contentType: r.contentType || 'Other',
  isOwner: Boolean(r.isOwner),
  upvotes: r.upvotes || 0,
  downvotes: r.downvotes || 0,
  userVote: r.userVote || null,
});

// Route entry: keyed by id so all per-character state resets without a stale frame
export default function DetailedPageRoute() {
  const { id = '' } = useParams<{ id?: string }>();
  return <CharacterDetailPage key={id} id={id} />;
}

function CharacterDetailPage({ id }: { id: string }) {
  const validId = isValidCharacterId(id);
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { openSignIn } = useClerk();
  const { userId, isSignedIn, isLoaded, getApiToken, requireApiToken } = useApiToken();
  const currentPath = `${location.pathname}${location.search}`;

  // Router state is only trusted when it belongs to the character in the URL
  const [initialCharacter] = useState<CharacterSummary | null>(() => {
    if (!validId) return null;
    const fromState = normalizeCharacter(location.state);
    return fromState && fromState.id === id ? fromState : null;
  });
  const [initialDataUpdatedAt] = useState(() => (initialCharacter?.portrait ? Date.now() : 0));

  const [reviewToDelete, setReviewToDelete] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [reviewToReport, setReviewToReport] = useState<string | null>(null);
  const [reportReason, setReportReason] = useState('');
  const [reportError, setReportError] = useState<string | null>(null);
  const [isReporting, setIsReporting] = useState(false);
  const [dismissedErrorAt, setDismissedErrorAt] = useState<number | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshCooldownUntil, setRefreshCooldownUntil] = useState<number>(0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [feedbackBanner, setFeedbackBanner] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  const characterQuery = useQuery<CharacterSummary | null>({
    queryKey: queryKeys.character(id),
    enabled: validId && (Boolean(initialCharacter) || isLoaded),
    initialData: initialCharacter ?? undefined,
    initialDataUpdatedAt: initialCharacter ? initialDataUpdatedAt : undefined,
    staleTime: (query) => (query.state.data ? 5 * 60 * 1000 : 0),
    queryFn: async ({ signal }) => {
      const stored = await fetchCharacter(id, signal);
      if (stored) return stored;
      if (isSignedIn) {
        const token = await getApiToken();
        if (signal.aborted) return null;
        if (!token) {
          throw new Error('Your session expired. Please sign in again.');
        }
        return syncCharacter(id, token, signal);
      }
      return null;
    },
  });

  // Immediately sync/load a missing character once the user signs in after seeing "Sign in to add"
  const {
    data: characterData,
    isFetching: isCharacterFetching,
    refetch: refetchCharacter,
  } = characterQuery;
  const syncedOnSignInRef = useRef(false);
  useEffect(() => {
    if (!isSignedIn) {
      syncedOnSignInRef.current = false;
      return;
    }
    if (validId && characterData === null && !isCharacterFetching && !syncedOnSignInRef.current) {
      syncedOnSignInRef.current = true;
      void refetchCharacter();
    }
  }, [validId, isSignedIn, characterData, isCharacterFetching, refetchCharacter]);

  const reviewsQueryKey = queryKeys.reviews(id, userId);
  const reviewsQuery = useInfiniteQuery<
    CachedCharacterReviewsPage,
    Error,
    InfiniteData<CachedCharacterReviewsPage>,
    ReturnType<typeof queryKeys.reviews>,
    string | null
  >({
    queryKey: reviewsQueryKey,
    enabled: validId && isLoaded,
    initialPageParam: null,
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
    queryFn: async ({ pageParam, signal }) => {
      let token: string | null = null;
      if (isSignedIn) {
        token = await getApiToken();
        if (!token) {
          throw new Error('Your session expired. Please sign in again.');
        }
      }
      const data = await fetchCharacterReviews(id, {
        token,
        cursor: pageParam,
        limit: REVIEWS_PAGE_SIZE,
        signal,
      });
      return {
        ...data,
        reviews: data.reviews.map(toReviewItem),
      };
    },
  });

  const character = characterQuery.data ?? null;
  const updatedAtCooldownUntil = useMemo(() => {
    if (!character?.updatedAt) return 0;
    const parsed = new Date(character.updatedAt).getTime();
    return Number.isNaN(parsed) ? 0 : parsed + MANUAL_REFRESH_COOLDOWN_MS;
  }, [character?.updatedAt]);
  const effectiveCooldownUntil = Math.max(refreshCooldownUntil, updatedAtCooldownUntil);
  const refreshCooldownRemainingMs = Math.max(0, effectiveCooldownUntil - nowMs);
  const refreshCooldownMinutes =
    refreshCooldownRemainingMs > 0 ? Math.ceil(refreshCooldownRemainingMs / 60000) : null;

  const hasRefreshCooldown = refreshCooldownRemainingMs > 0;
  useEffect(() => {
    if (!hasRefreshCooldown) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [hasRefreshCooldown]);

  const loading = validId && !initialCharacter && (!isLoaded || characterQuery.isPending);
  const loadError = characterQuery.isError
    ? characterQuery.error instanceof Error
      ? characterQuery.error.message
      : 'Failed to load character. Please try again.'
    : null;

  useDocumentTitle(
    character?.name ??
      (loading ? 'Loading character' : loadError ? 'Character unavailable' : 'Character not found')
  );

  // Pages already store stable ReviewItem references, so voting on one review preserves
  // object identity for every other review and keeps React.memo(Review) effective
  const reviews = useMemo<ReviewItem[]>(() => {
    const pages = reviewsQuery.data?.pages ?? [];
    return pages.flatMap((page) => page.reviews);
  }, [reviewsQuery.data]);

  const firstPage = reviewsQuery.data?.pages[0];
  const stats = firstPage?.stats ?? EMPTY_STATS;
  const ownReview = useMemo(() => reviews.find((r) => r.isOwner) ?? null, [reviews]);
  const hasOwnReview = firstPage?.hasOwnReview ?? Boolean(ownReview);

  // Latest values for stable callbacks passed to memoized <Review> rows
  const latestRef = useRef({ character, reviews, reviewsQueryKey });
  latestRef.current = { character, reviews, reviewsQueryKey };

  const handleEditReview = useCallback(
    (reviewId: string) => {
      const { character: current, reviews: list } = latestRef.current;
      const review = list.find((r) => r.id === reviewId);
      if (!current || !review) return;
      const state: RatingPageState = { character: current, editReviewData: review };
      navigate(`/rating/${encodeURIComponent(current.id)}`, { state });
    },
    [navigate]
  );

  const handleRequestReport = useCallback(
    (reviewId: string) => {
      if (!isSignedIn) {
        openSignIn({ forceRedirectUrl: currentPath });
        return;
      }
      setReportReason('');
      setReportError(null);
      setReviewToReport(reviewId);
    },
    [isSignedIn, openSignIn, currentPath]
  );

  const handleVoteChange = useCallback(
    (reviewId: string, vote: ReviewVoteState, voteUserId?: string | null) => {
      const targetKey =
        voteUserId !== undefined
          ? queryKeys.reviews(id, voteUserId)
          : latestRef.current.reviewsQueryKey;
      queryClient.setQueryData<InfiniteData<CachedCharacterReviewsPage>>(targetKey, (prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          pages: prev.pages.map((page) => {
            if (!page.reviews.some((r) => r.id === reviewId)) return page;
            return {
              ...page,
              reviews: page.reviews.map((r) => (r.id === reviewId ? { ...r, ...vote } : r)),
            };
          }),
        };
      });
    },
    [id, queryClient]
  );

  if (loading) {
    return (
      <main className="route-loading">
        <p role="status">Loading character...</p>
      </main>
    );
  }

  if (loadError) {
    return (
      <main className="route-loading">
        <div role="alert" className="detail-error-state">
          <p>{loadError}</p>
          <button
            type="button"
            className="primary-btn"
            disabled={characterQuery.isFetching}
            onClick={() => {
              void characterQuery.refetch();
            }}
          >
            {characterQuery.isFetching ? 'Retrying...' : 'Retry'}
          </button>
        </div>
      </main>
    );
  }

  if (!character) {
    const canSignInToAdd = validId && isLoaded && !isSignedIn;
    return (
      <main className="route-loading">
        <div className="detail-error-state">
          <p role="status">Character not found.</p>
          {canSignInToAdd && (
            <>
              <p>Characters are added the first time a signed-in player visits them.</p>
              <button
                type="button"
                className="primary-btn"
                onClick={() => openSignIn({ forceRedirectUrl: currentPath })}
              >
                Sign in to add this character
              </button>
            </>
          )}
        </div>
      </main>
    );
  }

  const openTomestone = () => {
    const slug = character.name.trim().toLowerCase().replace(/\s+/g, '-');
    window.open(
      `https://tomestone.gg/character/${encodeURIComponent(character.id)}/${encodeURIComponent(slug)}`,
      '_blank',
      'noopener,noreferrer'
    );
  };

  const openFFLogs = () => {
    const cleanWorld = character.server.split(' ')[0].trim();
    const worldData = findWorldByName(cleanWorld);
    if (!worldData) {
      setFeedbackBanner({
        type: 'error',
        text: `Could not open FFLogs: unrecognized world "${cleanWorld}".`,
      });
      return;
    }

    const regionCode = REGION_CODES[worldData.region];
    const url = `https://www.fflogs.com/character/${regionCode}/${encodeURIComponent(worldData.name.toLowerCase())}/${encodeURIComponent(character.name.trim())}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const openLodestone = () => {
    window.open(
      `https://na.finalfantasyxiv.com/lodestone/character/${encodeURIComponent(character.id)}`,
      '_blank',
      'noopener,noreferrer'
    );
  };

  const handleRefreshCharacter = async () => {
    if (isRefreshing || refreshCooldownMinutes) return;
    setIsRefreshing(true);
    try {
      const res = await refreshCharacter(character.id);
      const changed =
        res.character.name !== character.name || res.character.server !== character.server;
      queryClient.setQueryData(queryKeys.character(character.id), res.character);
      if (res.retryAfterSeconds > 0) {
        const now = Date.now();
        setNowMs(now);
        setRefreshCooldownUntil(now + res.retryAfterSeconds * 1000);
      }
      if (res.refreshed && changed) {
        void queryClient.invalidateQueries({ queryKey: ['search'] });
      }
      if (res.refreshed) {
        setFeedbackBanner({
          type: 'success',
          text: 'Character details updated from the Lodestone.',
        });
      } else {
        const mins = Math.max(1, Math.ceil(res.retryAfterSeconds / 60));
        setFeedbackBanner({
          type: 'info',
          text: `Character was updated recently. Try again in about ${mins} min.`,
        });
      }
    } catch (err) {
      logger.error('Character refresh error:', err);
      setFeedbackBanner({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Could not update this character right now. Please try again later.',
      });
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleDeleteReview = async (reviewId: string) => {
    setIsDeleting(true);
    try {
      const token = await requireApiToken();
      await deleteReview(reviewId, token);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['reviews', character.id] }),
        queryClient.invalidateQueries({ queryKey: ['userReviews'] }),
        queryClient.invalidateQueries({ queryKey: ['bulkRatings'] }),
        queryClient.invalidateQueries({ queryKey: ['adminStats'] }),
      ]);
      setFeedbackBanner({ type: 'success', text: 'Your review has been deleted.' });
    } catch (error) {
      logger.error('Delete Error:', error);
      setFeedbackBanner({
        type: 'error',
        text: error instanceof Error ? error.message : 'Could not delete your review at this time.',
      });
    } finally {
      setIsDeleting(false);
      setReviewToDelete(null);
    }
  };

  const closeReportModal = () => {
    setReviewToReport(null);
    setReportReason('');
    setReportError(null);
  };

  // The modal stays open (keeping the chosen reason) until the report succeeds
  const handleReportReview = async () => {
    if (!reviewToReport || !reportReason || isReporting) return;

    setIsReporting(true);
    setReportError(null);
    try {
      const token = await requireApiToken();
      await submitReport(reviewToReport, reportReason, token);
      closeReportModal();
      setFeedbackBanner({ type: 'success', text: 'Report submitted for review.' });
    } catch (err) {
      logger.error('Report failure:', err);
      setReportError(err instanceof Error ? err.message : 'Failed to submit report.');
    } finally {
      setIsReporting(false);
    }
  };

  const goToRating = () => {
    // If ownReview is on a later page, RatingPage loads it via GET /api/reviews/:id/mine
    const state: RatingPageState = ownReview
      ? { character, editReviewData: ownReview }
      : { character };
    navigate(`/rating/${encodeURIComponent(character.id)}`, { state });
  };

  const isReviewsErrorDismissed =
    dismissedErrorAt !== null && dismissedErrorAt === reviewsQuery.errorUpdatedAt;
  const reviewsErrorMessage =
    !isReviewsErrorDismissed && reviewsQuery.isError
      ? reviewsQuery.error instanceof Error
        ? reviewsQuery.error.message
        : 'Could not load reviews right now.'
      : null;

  return (
    <>
      <main className="detail-page">
        <CharacterSummaryCard
          character={character}
          stats={stats}
          reviewsLoading={reviewsQuery.isPending}
          hasOwnReview={hasOwnReview}
          onRate={goToRating}
          onOpenFFLogs={openFFLogs}
          onOpenTomestone={openTomestone}
          onOpenLodestone={openLodestone}
          onRefresh={handleRefreshCharacter}
          isRefreshing={isRefreshing}
          refreshCooldownMinutes={refreshCooldownMinutes}
        />

        <hr />

        {feedbackBanner && (
          <FeedbackBanner
            type={feedbackBanner.type}
            text={feedbackBanner.text}
            onDismiss={() => setFeedbackBanner(null)}
          />
        )}

        {reviewsErrorMessage && (
          <FeedbackBanner
            type="error"
            text={reviewsErrorMessage}
            onDismiss={() => setDismissedErrorAt(reviewsQuery.errorUpdatedAt)}
          />
        )}

        <div className="reviews-container">
          {reviewsQuery.isError && reviews.length === 0 && (
            <div className="load-more-ratings-btn">
              <button
                type="button"
                className="primary-btn"
                disabled={reviewsQuery.isFetching}
                onClick={() => {
                  setDismissedErrorAt(null);
                  void reviewsQuery.refetch();
                }}
              >
                {reviewsQuery.isFetching ? 'Retrying...' : 'Retry'}
              </button>
            </div>
          )}

          {reviews.map((review) => (
            <Review
              key={review.id}
              review={review}
              onDelete={setReviewToDelete}
              onReport={handleRequestReport}
              onEdit={handleEditReview}
              onVoteChange={handleVoteChange}
            />
          ))}
          {reviewsQuery.hasNextPage && (
            <div className="load-more-ratings-btn">
              <button
                type="button"
                className="primary-btn"
                disabled={reviewsQuery.isFetchingNextPage}
                onClick={() => {
                  setDismissedErrorAt(null);
                  void reviewsQuery.fetchNextPage();
                }}
              >
                {reviewsQuery.isFetchingNextPage ? 'Loading More...' : 'Load More Ratings'}
              </button>
            </div>
          )}
        </div>
      </main>

      {reviewToDelete && (
        <Modal
          titleId="delete-modal-title"
          title="Confirm Deletion"
          onClose={() => setReviewToDelete(null)}
          closeDisabled={isDeleting}
        >
          <p>Are you sure you want to permanently delete your review?</p>
          <div className="modal-actions">
            <button
              type="button"
              className="modal-btn modal-btn--cancel"
              disabled={isDeleting}
              onClick={() => setReviewToDelete(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="modal-btn modal-btn--danger"
              disabled={isDeleting}
              onClick={() => handleDeleteReview(reviewToDelete)}
            >
              {isDeleting ? 'Deleting...' : 'Yes, Delete'}
            </button>
          </div>
        </Modal>
      )}

      {reviewToReport && (
        <ReportReviewModal
          reason={reportReason}
          isSubmitting={isReporting}
          error={reportError}
          onReasonChange={(reason) => {
            setReportReason(reason);
            setReportError(null);
          }}
          onCancel={closeReportModal}
          onSubmit={handleReportReview}
        />
      )}
    </>
  );
}
