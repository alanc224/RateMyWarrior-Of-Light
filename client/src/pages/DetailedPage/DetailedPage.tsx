import { useState, useRef, useMemo, useCallback } from 'react';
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
import { allWorlds } from '../../data/worlds';
import { isValidCharacterId, normalizeCharacter } from '../../utils/character';
import type { CharacterSummary } from '../../utils/character';
import {
  fetchCharacter,
  syncCharacter,
  fetchCharacterReviews,
  deleteReview,
  submitReport,
} from '../../services/api';
import type { ApiReview, PaginatedCharacterReviewsResponse } from '../../services/api';
import { useApiToken } from '../../hooks/useApiToken';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { logger } from '../../utils/logger';
import { queryKeys } from '../../queryClient';
import type { CharacterReviewStats, ReviewItem, ReviewVoteState } from '../../types/review';
import type { RatingPageState } from '../../types/navigation';

const REVIEWS_PAGE_SIZE = 10;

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

const formatDate = (iso: string | null | undefined): string =>
  iso
    ? new Date(iso).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    : 'N/A';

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
  const { isSignedIn, isLoaded, getApiToken, requireApiToken } = useApiToken();
  const currentPath = `${location.pathname}${location.search}`;

  // Router state is only trusted when it belongs to the character in the URL
  const [initialCharacter] = useState<CharacterSummary | null>(() => {
    if (!validId) return null;
    const fromState = normalizeCharacter(location.state);
    return fromState && fromState.id === id ? fromState : null;
  });

  const [reviewToDelete, setReviewToDelete] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [reviewToReport, setReviewToReport] = useState<string | null>(null);
  const [reportReason, setReportReason] = useState('');
  const [reportError, setReportError] = useState<string | null>(null);
  const [isReporting, setIsReporting] = useState(false);
  const [dismissedReviewsError, setDismissedReviewsError] = useState(false);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const characterQuery = useQuery<CharacterSummary | null>({
    queryKey: queryKeys.character(id),
    enabled: validId && (Boolean(initialCharacter) || isLoaded),
    initialData: initialCharacter ?? undefined,
    initialDataUpdatedAt: initialCharacter ? Date.now() : undefined,
    staleTime: 5 * 60 * 1000,
    queryFn: async ({ signal }) => {
      const stored = await fetchCharacter(id, signal);
      if (stored) return stored;
      if (isSignedIn) {
        const token = await getApiToken();
        if (token && !signal.aborted) {
          return syncCharacter(id, token, signal);
        }
      }
      return null;
    },
  });

  const reviewsQueryKey = queryKeys.reviews(id, Boolean(isSignedIn));
  const reviewsQuery = useInfiniteQuery<
    PaginatedCharacterReviewsResponse,
    Error,
    InfiniteData<PaginatedCharacterReviewsResponse>,
    ReturnType<typeof queryKeys.reviews>,
    string | null
  >({
    queryKey: reviewsQueryKey,
    enabled: validId && isLoaded,
    initialPageParam: null,
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
    queryFn: async ({ pageParam, signal }) => {
      const token = isSignedIn ? await getApiToken() : null;
      return fetchCharacterReviews(id, {
        token,
        cursor: pageParam,
        limit: REVIEWS_PAGE_SIZE,
        signal,
      });
    },
  });

  const character = characterQuery.data ?? null;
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

  const reviews = useMemo<ReviewItem[]>(() => {
    const pages = reviewsQuery.data?.pages ?? [];
    return pages.flatMap((page) => page.reviews.map(toReviewItem));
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
    (reviewId: string, vote: ReviewVoteState) => {
      queryClient.setQueryData<InfiniteData<PaginatedCharacterReviewsResponse>>(
        latestRef.current.reviewsQueryKey,
        (prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            pages: prev.pages.map((page) => ({
              ...page,
              reviews: page.reviews.map((r) => (r.id === reviewId ? { ...r, ...vote } : r)),
            })),
          };
        }
      );
    },
    [queryClient]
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
            onClick={() => {
              void characterQuery.refetch();
            }}
          >
            Retry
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
    const worldData = allWorlds.find((w) => w.name.toLowerCase() === cleanWorld.toLowerCase());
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

  const handleDeleteReview = async (reviewId: string) => {
    setIsDeleting(true);
    try {
      const token = await requireApiToken();
      await deleteReview(reviewId, token);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.reviews(character.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.userReviews() }),
        queryClient.invalidateQueries({ queryKey: ['search'] }),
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

  const reviewsErrorMessage =
    !dismissedReviewsError && reviewsQuery.isError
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
            onDismiss={() => setDismissedReviewsError(true)}
          />
        )}

        <div className="reviews-container">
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
                  setDismissedReviewsError(false);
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
