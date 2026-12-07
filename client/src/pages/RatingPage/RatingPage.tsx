import { useState, useEffect } from 'react';
import { useNavigate, useLocation, useParams } from 'react-router-dom';
import { useClerk } from '@clerk/clerk-react';
import RatingScale from '../../components/RatingComponents/RatingScale/RatingScale';
import RatingYesNo from '../../components/RatingComponents/RatingYesNo/RatingYesNo';
import './RatingPage.css';
import { normalizeCharacter } from '../../utils/character';
import type { CharacterSummary } from '../../utils/character';
import type { ReviewItem } from '../DetailedPage/DetailedPage';
import { CONTENT_TYPES, MAX_REVIEW_LENGTH } from '../../constants/reviews';
import {
  fetchCharacter,
  fetchMyCharacterReview,
  createReview,
  updateReview,
} from '../../services/api';
import type { ApiReview } from '../../services/api';
import { ApiError, isAbortError } from '../../services/http';
import { useApiToken } from '../../hooks/useApiToken';

type EditableReview = Pick<ReviewItem, 'id' | 'rating' | 'comment' | 'playAgain' | 'recommend'> & {
  contentType?: string;
};

interface RatingPageState {
  character?: unknown;
  editReviewData?: ReviewItem;
}

const RatingPage = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { isSignedIn, isLoaded, getApiToken, requireApiToken } = useApiToken();
  const { openSignIn } = useClerk();

  const routerState = (location.state ?? {}) as RatingPageState;
  const passedEditReview = routerState.editReviewData ?? null;

  const [editReview, setEditReview] = useState<EditableReview | null>(passedEditReview);
  const isEditing = !!editReview;

  const [character, setCharacter] = useState<CharacterSummary | null>(() => {
    const passed = normalizeCharacter(routerState.character ?? location.state);
    return passed && passed.id === id ? passed : null;
  });

  const [rating, setRating] = useState(passedEditReview ? passedEditReview.rating : 0);
  const [playAgain, setPlayAgain] = useState<'' | 'yes' | 'no'>(
    passedEditReview ? (passedEditReview.playAgain ? 'yes' : 'no') : ''
  );
  const [recommend, setRecommend] = useState<'' | 'yes' | 'no'>(
    passedEditReview ? (passedEditReview.recommend ? 'yes' : 'no') : ''
  );
  const [review, setReview] = useState(passedEditReview ? passedEditReview.comment : '');
  const [contentType, setContentType] = useState(
    passedEditReview ? passedEditReview.contentType : CONTENT_TYPES[0]
  );
  const [pageLoading, setPageLoading] = useState(!character);
  const [checkingExistingReview, setCheckingExistingReview] = useState(!passedEditReview);
  const [submitLoading, setSubmitLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyReviewToForm = (nextEdit: EditableReview | null) => {
    setEditReview(nextEdit);
    setRating(nextEdit ? nextEdit.rating : 0);
    setPlayAgain(nextEdit ? (nextEdit.playAgain ? 'yes' : 'no') : '');
    setRecommend(nextEdit ? (nextEdit.recommend ? 'yes' : 'no') : '');
    setReview(nextEdit ? nextEdit.comment : '');
    setContentType(nextEdit?.contentType || CONTENT_TYPES[0]);
  };

  useEffect(() => {
    const state = (location.state ?? {}) as RatingPageState;
    const nextEdit = state.editReviewData ?? null;
    applyReviewToForm(nextEdit);
    setError(null);

    const passed = normalizeCharacter(state.character ?? location.state);
    if (passed && passed.id === id) {
      setCharacter(passed);
      setPageLoading(false);
      return;
    }

    const controller = new AbortController();
    const loadCharacter = async () => {
      if (!id) {
        setCharacter(null);
        setError('No valid character ID found in the URL path.');
        setPageLoading(false);
        return;
      }
      try {
        setCharacter(null);
        setPageLoading(true);
        const data = await fetchCharacter(id, controller.signal);
        const loaded = normalizeCharacter(data, id);
        if (!loaded) {
          throw new Error('Could not look up character data for this URL.');
        }
        if (!controller.signal.aborted) {
          setCharacter(loaded);
        }
      } catch (err) {
        if (!isAbortError(err) && !controller.signal.aborted) {
          console.error('Error loading character:', err);
          setError(err instanceof Error ? err.message : 'Failed to load character information.');
        }
      } finally {
        if (!controller.signal.aborted) {
          setPageLoading(false);
        }
      }
    };

    loadCharacter();
    return () => {
      controller.abort();
    };
  }, [id, location.state]);

  // Recover edit mode after a browser refresh (or direct URL visit) using a DB-only lookup
  useEffect(() => {
    const state = (location.state ?? {}) as RatingPageState;
    if (state.editReviewData || !id) {
      setCheckingExistingReview(false);
      return;
    }
    if (!isLoaded) {
      setCheckingExistingReview(true);
      return;
    }
    if (!isSignedIn) {
      setCheckingExistingReview(false);
      return;
    }

    const controller = new AbortController();
    setCheckingExistingReview(true);

    const loadExistingReview = async () => {
      try {
        const token = await getApiToken();
        if (!token || controller.signal.aborted) return;
        const existing: ApiReview | null = await fetchMyCharacterReview(
          id,
          token,
          controller.signal
        );
        if (existing && !controller.signal.aborted) {
          applyReviewToForm(existing);
        }
      } catch (err) {
        if (!isAbortError(err)) {
          console.error('Error checking existing review:', err);
        }
      } finally {
        if (!controller.signal.aborted) {
          setCheckingExistingReview(false);
        }
      }
    };

    loadExistingReview();
    return () => {
      controller.abort();
    };
  }, [id, location.state, isLoaded, isSignedIn, getApiToken]);

  const handleSubmitReview = async () => {
    if (!isSignedIn) {
      setError('You must be logged in to submit a rating.');
      openSignIn();
      return;
    }

    if (!character) {
      setError('Cannot submit review: Character identity details are missing.');
      return;
    }

    if (!rating || !review.trim()) {
      setError('Please provide both a rating and a review.');
      return;
    }

    if (!playAgain || !recommend) {
      setError('Please answer both "Play Again" and "Recommend" questions.');
      return;
    }

    setSubmitLoading(true);
    setError(null);

    // Character name and world are looked up by the server, so only the ID is sent
    const reviewData = {
      characterId: character.id,
      rating: Number(rating),
      reviewText: review.trim(),
      playAgain: playAgain === 'yes',
      recommend: recommend === 'yes',
      contentType,
    };

    try {
      const token = await requireApiToken();
      if (isEditing && editReview) {
        await updateReview(editReview.id, reviewData, token);
      } else {
        await createReview(reviewData, token);
      }
      navigate(`/detailpage/${encodeURIComponent(character.id)}`, { state: character });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setError('You already left a review for this player.');
        return;
      }
      setError(
        err instanceof Error ? err.message : 'Failed to submit the review. Please try again later.'
      );
    } finally {
      setSubmitLoading(false);
    }
  };

  if (pageLoading || checkingExistingReview) {
    return (
      <main className="rating-page-container">
        <p className="rating-page-status" role="status">
          Loading character...
        </p>
      </main>
    );
  }

  return (
    <main className="rating-page-container">
      <h1 className="rating-name">
        {isEditing
          ? `Editing Review for ${character?.name}`
          : character?.name || 'Unknown Character'}
      </h1>
      <p className="rating-add-rating">
        Player in the {character?.server || 'Unknown Server'} server
      </p>
      <div className="rating-elements">
        <RatingScale value={rating} onChange={(newValue) => setRating(newValue ?? 0)} />
        <RatingYesNo
          question="Would you play with this player again?"
          value={playAgain}
          onChange={setPlayAgain}
        />
        <RatingYesNo
          question="Would you recommend others to play with this player?"
          value={recommend}
          onChange={setRecommend}
        />

        <div className="rating-component">
          <div className="rating-question">
            <label htmlFor="rating-content-type" className="rating-subtitle">
              Content Type
            </label>
          </div>
          <div className="rating-dropdown-container">
            <select
              id="rating-content-type"
              value={contentType}
              onChange={(e) => setContentType(e.target.value)}
              className="rating-select"
            >
              {CONTENT_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="rating-component">
          <div className="rating-question">
            <label htmlFor="rating-review-textarea" className="rating-subtitle">
              Write a Review
            </label>
          </div>
          <div className="rating-text-review-container">
            <textarea
              id="rating-review-textarea"
              className="rating-text-review"
              value={review}
              onChange={(e) => setReview(e.target.value)}
              maxLength={MAX_REVIEW_LENGTH}
              placeholder="What do you want to let other players know about this player?"
            />
            <div
              className={`rating-char-count ${review.length >= MAX_REVIEW_LENGTH ? 'rating-char-count--limit' : ''}`}
            >
              {review.length} / {MAX_REVIEW_LENGTH}
            </div>
          </div>
        </div>

        {error && (
          <div className="error-message" role="alert">
            {error}
          </div>
        )}

        <div className="rating-component">
          <button
            type="button"
            className="rating-submit-btn"
            onClick={handleSubmitReview}
            disabled={submitLoading || !character}
          >
            {submitLoading ? 'Saving Changes...' : isEditing ? 'Update Review' : 'Submit Rating'}
          </button>
        </div>
      </div>
    </main>
  );
};

export default RatingPage;
