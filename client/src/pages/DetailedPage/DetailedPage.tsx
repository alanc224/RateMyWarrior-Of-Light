import { useState, useEffect, useRef, useMemo } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import './DetailedPage.css';
import Review from '../../components/Review/Review';
import Modal from '../../components/Modal/Modal';
import FeedbackBanner from '../../components/FeedbackBanner/FeedbackBanner';
import CharacterSummaryCard from './CharacterSummaryCard';
import type { CharacterReviewStats } from './CharacterSummaryCard';
import ReportReviewModal from './ReportReviewModal';
import { allWorlds } from '../../data/worlds';
import { normalizeCharacter } from '../../utils/character';
import type { CharacterSummary } from '../../utils/character';
import {
  fetchCharacter,
  syncCharacter,
  fetchCharacterReviews,
  deleteReview,
  submitReport,
} from '../../services/api';
import type { ApiReview } from '../../services/api';
import { isAbortError } from '../../services/http';
import { useApiToken } from '../../hooks/useApiToken';

export interface ReviewItem {
  id: string;
  rating: number;
  comment: string;
  date: string;
  playAgain: boolean;
  recommend: boolean;
  contentType: string;
  isOwner: boolean;
  upvotes: number;
  downvotes: number;
  userVote: 'up' | 'down' | null;
}

const REGION_CODES: Record<string, string> = {
  'North America': 'na',
  Europe: 'eu',
  Japan: 'jp',
  Oceania: 'oc',
};

const toReviewItem = (r: ApiReview): ReviewItem => ({
  id: r.id,
  rating: r.rating,
  comment: r.comment,
  date: r.date
    ? new Date(r.date).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    : 'N/A',
  playAgain: r.playAgain,
  recommend: r.recommend,
  contentType: r.contentType || 'Other',
  isOwner: r.isOwner,
  upvotes: r.upvotes || 0,
  downvotes: r.downvotes || 0,
  userVote: r.userVote || null,
});

const DetailedPage = () => {
  const { id } = useParams<{ id?: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const { isSignedIn, isLoaded, getApiToken, requireApiToken } = useApiToken();

  // Router state is only trusted when it belongs to the character in the URL
  const stateCharacter = normalizeCharacter(location.state);
  const initialCharacter = stateCharacter && stateCharacter.id === id ? stateCharacter : null;

  const [character, setCharacter] = useState<CharacterSummary | null>(initialCharacter);
  const [loading, setLoading] = useState(!initialCharacter);
  const loadedCharacterIdRef = useRef<string | null>(initialCharacter?.id ?? null);
  const [reviews, setReviews] = useState<ReviewItem[]>([]);
  const [visibleCount, setVisibleCount] = useState(3);
  const [reviewToDelete, setReviewToDelete] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [reviewToReport, setReviewToReport] = useState<string | null>(null);
  const [reportReason, setReportReason] = useState('');
  const [isReporting, setIsReporting] = useState(false);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Reset per-character state immediately when navigating to a different character
  useEffect(() => {
    setVisibleCount(3);
    setReviews([]);
  }, [id]);

  // Load the character whenever the URL's id changes (or sync once auth loads after a 404)
  useEffect(() => {
    const fromState = normalizeCharacter(location.state);
    if (fromState && fromState.id === id) {
      loadedCharacterIdRef.current = fromState.id;
      setCharacter(fromState);
      setLoading(false);
      return;
    }

    if (id && loadedCharacterIdRef.current === id) {
      return;
    }

    const controller = new AbortController();
    const loadCharacter = async () => {
      if (!id) {
        loadedCharacterIdRef.current = null;
        setCharacter(null);
        setLoading(false);
        return;
      }
      loadedCharacterIdRef.current = null;
      setCharacter(null);
      setLoading(true);
      let awaitingAuthForSync = false;

      try {
        const stored = await fetchCharacter(id, controller.signal);
        if (stored) {
          const normalized = normalizeCharacter(stored, id);
          if (!controller.signal.aborted) {
            loadedCharacterIdRef.current = normalized?.id ?? null;
            setCharacter(normalized);
          }
          return;
        }

        if (!isLoaded) {
          awaitingAuthForSync = true;
          return;
        }

        if (isSignedIn) {
          const token = await getApiToken();
          if (token && !controller.signal.aborted) {
            const synced = await syncCharacter(id, token, controller.signal);
            const normalized = normalizeCharacter(synced, id);
            if (!controller.signal.aborted) {
              loadedCharacterIdRef.current = normalized?.id ?? null;
              setCharacter(normalized);
            }
          }
        }
      } catch (error) {
        if (!isAbortError(error) && !controller.signal.aborted) {
          console.error('Error fetching character:', error);
        }
      } finally {
        if (!controller.signal.aborted && !awaitingAuthForSync) {
          setLoading(false);
        }
      }
    };

    loadCharacter();
    return () => {
      controller.abort();
    };
  }, [id, location.state, isLoaded, isSignedIn, getApiToken]);

  useEffect(() => {
    const controller = new AbortController();

    const loadReviews = async () => {
      if (!id || !isLoaded) return;

      try {
        const token = isSignedIn ? await getApiToken() : null;
        if (controller.signal.aborted) return;

        const apiReviews = await fetchCharacterReviews(id, token, controller.signal);
        if (!controller.signal.aborted) {
          setReviews(apiReviews.map(toReviewItem));
        }
      } catch (error) {
        if (!isAbortError(error) && !controller.signal.aborted) {
          console.error('Error fetching reviews:', error);
        }
      }
    };

    loadReviews();
    return () => {
      controller.abort();
    };
  }, [id, isSignedIn, isLoaded, getApiToken]);

  const stats = useMemo<CharacterReviewStats>(() => {
    const totalReviews = reviews.length;
    const dynamicRatings = [0, 0, 0, 0, 0];
    let totalScore = 0;
    let playAgainCount = 0;
    let recommendCount = 0;

    for (const r of reviews) {
      if (r.rating >= 1 && r.rating <= 5) {
        dynamicRatings[5 - r.rating]++;
        totalScore += r.rating;
      }
      if (r.playAgain) playAgainCount++;
      if (r.recommend) recommendCount++;
    }

    const averageRating = totalReviews > 0 ? totalScore / totalReviews : 0;
    return {
      totalReviews,
      roundedAverage: Math.round(averageRating * 10) / 10,
      dynamicRatings,
      playAgainPercent: totalReviews > 0 ? Math.round((playAgainCount / totalReviews) * 100) : 0,
      recommendPercent: totalReviews > 0 ? Math.round((recommendCount / totalReviews) * 100) : 0,
    };
  }, [reviews]);

  if (loading) {
    return (
      <main className="route-loading" role="status">
        Loading character...
      </main>
    );
  }

  if (!character) {
    return (
      <main className="route-loading" role="status">
        Character not found.
      </main>
    );
  }

  const visibleReviews = reviews.slice(0, visibleCount);
  const hasMore = visibleCount < reviews.length;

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
      setReviews((prev) => prev.filter((r) => r.id !== reviewId));
      setFeedbackBanner({ type: 'success', text: 'Your review has been deleted.' });
    } catch (error) {
      console.error('Delete Error:', error);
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
  };

  const handleReportReview = async () => {
    if (!reviewToReport || !reportReason || isReporting) return;

    setIsReporting(true);
    try {
      const token = await getApiToken();
      if (!token) {
        setFeedbackBanner({ type: 'error', text: 'Please sign in to report a review.' });
        return;
      }
      await submitReport(reviewToReport, reportReason, token);
      setFeedbackBanner({ type: 'success', text: 'Report submitted for review.' });
    } catch (err) {
      console.error('Report failure:', err);
      setFeedbackBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to submit report.',
      });
    } finally {
      setIsReporting(false);
      closeReportModal();
    }
  };

  return (
    <>
      <main className="detail-page">
        <CharacterSummaryCard
          character={character}
          stats={stats}
          onRate={() =>
            navigate(`/rating/${encodeURIComponent(character.id)}`, { state: character })
          }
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

        <div className="reviews-container">
          {visibleReviews.map((review) => (
            <Review
              key={review.id}
              reviewId={review.id}
              rating={review.rating}
              comment={review.comment}
              date={review.date}
              playAgain={review.playAgain}
              recommend={review.recommend}
              contentType={review.contentType}
              isOwner={review.isOwner}
              initialUpvotes={review.upvotes}
              initialDownvotes={review.downvotes}
              initialUserVote={review.userVote}
              onDelete={() => setReviewToDelete(review.id)}
              onReport={() => setReviewToReport(review.id)}
              onEdit={() =>
                navigate(`/rating/${encodeURIComponent(character.id)}`, {
                  state: { character, editReviewData: review },
                })
              }
            />
          ))}
          {hasMore && (
            <div className="load-more-ratings-btn">
              <button
                type="button"
                className="primary-btn"
                onClick={() => setVisibleCount((prev) => prev + 3)}
              >
                Load More Ratings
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
          onReasonChange={setReportReason}
          onCancel={closeReportModal}
          onSubmit={handleReportReview}
        />
      )}
    </>
  );
};

export default DetailedPage;
