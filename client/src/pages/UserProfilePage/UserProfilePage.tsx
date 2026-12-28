import { useState, useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useUser, useClerk } from '@clerk/clerk-react';
import { useInfiniteQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { fetchUserReviews, deleteReview } from '../../services/api';
import type { ApiReview, PaginatedUserReviewsResponse } from '../../services/api';
import { useApiToken } from '../../hooks/useApiToken';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { formatDate } from '../../utils/date';
import { logger } from '../../utils/logger';
import { queryKeys } from '../../queryClient';
import type { RatingPageState } from '../../types/navigation';
import FeedbackBanner from '../../components/FeedbackBanner/FeedbackBanner';
import Modal from '../../components/Modal/Modal';
import './UserProfilePage.css';

const USER_REVIEWS_PAGE_SIZE = 20;

export default function UserProfilePage() {
  useDocumentTitle('My Profile');

  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useUser();
  const { userId, getApiToken, requireApiToken } = useApiToken();
  const { openUserProfile } = useClerk();

  const [reviewToDelete, setReviewToDelete] = useState<ApiReview | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [dismissedErrorAt, setDismissedErrorAt] = useState<number | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const reviewsQuery = useInfiniteQuery<
    PaginatedUserReviewsResponse,
    Error,
    InfiniteData<PaginatedUserReviewsResponse>,
    ReturnType<typeof queryKeys.userReviews>,
    string | null
  >({
    queryKey: queryKeys.userReviews(userId ?? ''),
    enabled: Boolean(userId),
    initialPageParam: null,
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
    queryFn: async ({ pageParam, signal }) => {
      const token = await getApiToken();
      if (!token) {
        throw new Error('Your session expired. Please sign in again.');
      }
      return fetchUserReviews(token, {
        cursor: pageParam,
        limit: USER_REVIEWS_PAGE_SIZE,
        signal,
      });
    },
  });

  const reviews = useMemo(
    () => (reviewsQuery.data?.pages ?? []).flatMap((p) => p.reviews),
    [reviewsQuery.data]
  );
  const totalCount = reviewsQuery.data?.pages[0]?.totalCount ?? reviews.length;
  const loading = reviewsQuery.isPending;
  const isQueryErrorDismissed =
    dismissedErrorAt !== null && dismissedErrorAt === reviewsQuery.errorUpdatedAt;
  const error =
    !isQueryErrorDismissed && reviewsQuery.isError
      ? reviewsQuery.error instanceof Error
        ? reviewsQuery.error.message
        : 'Failed to load your reviews.'
      : null;

  const handleEditReview = (review: ApiReview) => {
    const state: RatingPageState = {
      character: {
        id: review.character_id,
        name: review.character_name,
        server: review.server,
        portrait: '',
      },
      editReviewData: {
        id: review.id,
        rating: review.rating,
        comment: review.comment,
        date: formatDate(review.date),
        editedAt: review.editedAt ? formatDate(review.editedAt) : null,
        playAgain: Boolean(review.playAgain),
        recommend: Boolean(review.recommend),
        contentType: review.contentType || 'Other',
        isOwner: true,
        upvotes: review.upvotes || 0,
        downvotes: review.downvotes || 0,
        userVote: review.userVote || null,
      },
    };
    navigate(`/rating/${encodeURIComponent(review.character_id)}`, { state });
  };

  const confirmDeleteReview = async (review: ApiReview) => {
    if (isDeleting) return;
    setIsDeleting(true);
    try {
      const token = await requireApiToken();
      await deleteReview(review.id, token);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['userReviews'] }),
        queryClient.invalidateQueries({ queryKey: ['reviews', review.character_id] }),
        queryClient.invalidateQueries({ queryKey: ['bulkRatings'] }),
        queryClient.invalidateQueries({ queryKey: ['adminStats'] }),
      ]);
      setFeedbackBanner({ type: 'success', text: 'Your review has been deleted.' });
    } catch (err) {
      logger.error('Failed to delete review:', err);
      setFeedbackBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not delete your review at this time.',
      });
    } finally {
      setIsDeleting(false);
      setReviewToDelete(null);
    }
  };

  return (
    <div className="page-content">
      <h1>My Profile</h1>

      <div className="profile-details-block">
        <h2 className="profile-username">{user?.username || 'Warrior of Light'}</h2>
        <p className="muted-text profile-email">{user?.primaryEmailAddress?.emailAddress}</p>

        <button
          type="button"
          className="btn-mod profile-manage-btn"
          onClick={() => openUserProfile()}
        >
          <span aria-hidden="true">⚙️</span> Manage Account
        </button>
      </div>

      <div>
        <h2 className="activity-heading">
          My Posted Reviews
          {loading || (reviewsQuery.isError && reviews.length === 0) ? '' : ` (${totalCount})`}
        </h2>

        {feedbackBanner && (
          <FeedbackBanner
            type={feedbackBanner.type}
            text={feedbackBanner.text}
            onDismiss={() => setFeedbackBanner(null)}
          />
        )}

        {error && (
          <FeedbackBanner
            type="error"
            text={error}
            onDismiss={() => setDismissedErrorAt(reviewsQuery.errorUpdatedAt)}
          />
        )}

        {loading ? (
          <p className="muted-text" role="status">
            Loading Reviews...
          </p>
        ) : reviews.length === 0 && reviewsQuery.isError ? (
          <div className="profile-retry">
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
        ) : reviews.length === 0 ? (
          <p className="muted-text empty-state-text">You haven't left a review.</p>
        ) : (
          <>
            <div className="user-reviews-grid">
              {reviews.map((review) => (
                <div key={review.id} className="user-review-card">
                  <div className="review-card-header">
                    <div>
                      <h3>
                        {review.character_id ? (
                          <Link
                            to={`/detailpage/${encodeURIComponent(review.character_id)}`}
                            state={{
                              id: review.character_id,
                              name: review.character_name,
                              server: review.server,
                            }}
                            className="review-character-link"
                          >
                            {review.character_name}
                          </Link>
                        ) : (
                          review.character_name
                        )}
                      </h3>
                      <span className="review-world-tag">{review.server}</span>
                    </div>
                    <span
                      className={`rating-indicator-badge ${review.recommend ? 'like' : 'dislike'}`}
                    >
                      <span aria-hidden="true">{review.recommend ? '👍 ' : '👎 '}</span>
                      {review.recommend ? 'LIKE' : 'DISLIKE'} ({review.rating}/5)
                    </span>
                  </div>
                  <p className="review-card-body">"{review.comment}"</p>
                  <div className="review-card-footer">
                    <span className="review-card-dates">
                      Posted on: {formatDate(review.date)}
                      {review.editedAt && (
                        <span className="review-card-edited">
                          {' '}
                          (edited {formatDate(review.editedAt)})
                        </span>
                      )}
                    </span>
                    <div className="review-card-actions">
                      {review.character_id && (
                        <button
                          type="button"
                          className="btn-mod role-toggle"
                          onClick={() => handleEditReview(review)}
                        >
                          Edit
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-mod delete"
                        onClick={() => setReviewToDelete(review)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {reviewsQuery.hasNextPage && (
              <div className="profile-load-more">
                <button
                  type="button"
                  className="primary-btn"
                  disabled={reviewsQuery.isFetchingNextPage}
                  onClick={() => {
                    setDismissedErrorAt(null);
                    void reviewsQuery.fetchNextPage();
                  }}
                >
                  {reviewsQuery.isFetchingNextPage ? 'Loading More...' : 'Load More Reviews'}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {reviewToDelete && (
        <Modal
          titleId="profile-delete-review-title"
          title="Delete Review"
          onClose={() => setReviewToDelete(null)}
          closeDisabled={isDeleting}
        >
          <p>
            Permanently delete your review for <strong>{reviewToDelete.character_name}</strong>?
          </p>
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
              onClick={() => confirmDeleteReview(reviewToDelete)}
            >
              {isDeleting ? 'Deleting...' : 'Yes, Delete'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
