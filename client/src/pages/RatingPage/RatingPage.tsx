import { useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation, useParams } from 'react-router-dom';
import { useClerk } from '@clerk/clerk-react';
import { useQueryClient } from '@tanstack/react-query';
import RatingScale from '../../components/RatingComponents/RatingScale/RatingScale';
import RatingYesNo from '../../components/RatingComponents/RatingYesNo/RatingYesNo';
import FeedbackBanner from '../../components/FeedbackBanner/FeedbackBanner';
import './RatingPage.css';
import { isValidCharacterId, normalizeCharacter } from '../../utils/character';
import type { CharacterSummary } from '../../utils/character';
import type { ReviewItem } from '../../types/review';
import { readRatingPageState } from '../../types/navigation';
import { CONTENT_TYPES, MAX_REVIEW_LENGTH } from '../../constants/reviews';
import {
  fetchCharacter,
  fetchMyCharacterReview,
  createReview,
  updateReview,
} from '../../services/api';
import { ApiError, isAbortError } from '../../services/http';
import { useApiToken } from '../../hooks/useApiToken';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { logger } from '../../utils/logger';
import { queryKeys } from '../../queryClient';

type EditableReview = Pick<ReviewItem, 'id' | 'rating' | 'comment' | 'playAgain' | 'recommend'> & {
  contentType?: string;
};

const SIGN_IN_REQUIRED_MESSAGE = 'You must be logged in to submit a rating.';

const RatingPage = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { isSignedIn, isLoaded, getApiToken, requireApiToken } = useApiToken();
  const { openSignIn } = useClerk();

  const validId = isValidCharacterId(id);
  const routerState = readRatingPageState(location.state);
  const initialPassed = validId
    ? normalizeCharacter(routerState.character ?? location.state)
    : null;
  const hasInitialMatchingPassed = Boolean(initialPassed && initialPassed.id === id);
  const passedEditReview = hasInitialMatchingPassed ? (routerState.editReviewData ?? null) : null;

  const [editReview, setEditReview] = useState<EditableReview | null>(passedEditReview);
  const isEditing = !!editReview;

  const [character, setCharacter] = useState<CharacterSummary | null>(() => {
    if (!validId) return null;
    if (hasInitialMatchingPassed && initialPassed) return initialPassed;
    return queryClient.getQueryData<CharacterSummary | null>(queryKeys.character(id)) ?? null;
  });

  const [rating, setRating] = useState(passedEditReview ? passedEditReview.rating : 0);
  const [playAgain, setPlayAgain] = useState<'' | 'yes' | 'no'>(
    passedEditReview ? (passedEditReview.playAgain ? 'yes' : 'no') : ''
  );
  const [recommend, setRecommend] = useState<'' | 'yes' | 'no'>(
    passedEditReview ? (passedEditReview.recommend ? 'yes' : 'no') : ''
  );
  const [review, setReview] = useState(passedEditReview ? passedEditReview.comment : '');
  const [contentType, setContentType] = useState<string>(
    passedEditReview?.contentType || CONTENT_TYPES[0]
  );
  const [pageLoading, setPageLoading] = useState(validId && !character);
  const [checkingExistingReview, setCheckingExistingReview] = useState(
    validId && !passedEditReview
  );
  const [submitLoading, setSubmitLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Non-blocking notices (switched to edit mode, couldn't check for an existing review, ...)
  const [notice, setNotice] = useState<string | null>(null);
  const hasTypedRef = useRef(false);

  useDocumentTitle(
    character ? (isEditing ? `Edit review – ${character.name}` : `Rate ${character.name}`) : 'Rate'
  );

  const applyReviewToForm = (nextEdit: EditableReview | null) => {
    setEditReview(nextEdit);
    setRating(nextEdit ? nextEdit.rating : 0);
    setPlayAgain(nextEdit ? (nextEdit.playAgain ? 'yes' : 'no') : '');
    setRecommend(nextEdit ? (nextEdit.recommend ? 'yes' : 'no') : '');
    setReview(nextEdit ? nextEdit.comment : '');
    setContentType(nextEdit?.contentType || CONTENT_TYPES[0]);
  };

  // Switches to update mode for an existing review; typed input is kept, otherwise the form is filled
  const switchToExistingReview = (existing: EditableReview) => {
    if (hasTypedRef.current) {
      setEditReview(existing);
    } else {
      applyReviewToForm(existing);
    }
  };

  useEffect(() => {
    hasTypedRef.current = false;
    setError(null);
    setNotice(null);

    if (!validId) {
      applyReviewToForm(null);
      setCharacter(null);
      setError('No valid character ID found in the URL path.');
      setPageLoading(false);
      return;
    }

    const state = readRatingPageState(location.state);
    const passed = normalizeCharacter(state.character ?? location.state);
    const hasMatchingPassed = Boolean(passed && passed.id === id);
    const nextEdit = hasMatchingPassed ? (state.editReviewData ?? null) : null;
    applyReviewToForm(nextEdit);

    if (hasMatchingPassed && passed) {
      setCharacter(passed);
      setPageLoading(false);
      return;
    }

    const cached =
      queryClient.getQueryData<CharacterSummary | null>(queryKeys.character(id)) ?? null;
    if (cached && cached.id === id) {
      setCharacter(cached);
      setPageLoading(false);
      return;
    }

    const controller = new AbortController();
    const loadCharacter = async () => {
      try {
        setCharacter(null);
        setPageLoading(true);
        const loaded = await fetchCharacter(id, controller.signal);
        if (!loaded) {
          throw new Error('Could not look up character data for this URL.');
        }
        if (!controller.signal.aborted) {
          queryClient.setQueryData(queryKeys.character(id), loaded);
          setCharacter(loaded);
        }
      } catch (err) {
        if (!isAbortError(err) && !controller.signal.aborted) {
          logger.error('Error loading character:', err);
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
  }, [id, validId, location.state, queryClient]);

  // Recover edit mode after a browser refresh (or direct URL visit) using a DB-only lookup
  useEffect(() => {
    if (!validId) {
      setCheckingExistingReview(false);
      return;
    }
    const state = readRatingPageState(location.state);
    const passed = normalizeCharacter(state.character ?? location.state);
    const hasMatchingPassed = Boolean(passed && passed.id === id);
    if (hasMatchingPassed && state.editReviewData) {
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
    // Don't hide the form with a loading spinner if the user already started typing before signing in
    if (!hasTypedRef.current) {
      setCheckingExistingReview(true);
    }

    const loadExistingReview = async () => {
      try {
        const token = await getApiToken();
        if (!token || controller.signal.aborted) return;
        const existing = await fetchMyCharacterReview(id, token, controller.signal);
        if (controller.signal.aborted) return;
        if (existing) {
          switchToExistingReview(existing);
          setError(null);
        } else {
          setError((prev) => (prev === SIGN_IN_REQUIRED_MESSAGE ? null : prev));
        }
      } catch (err) {
        if (!isAbortError(err) && !controller.signal.aborted) {
          logger.error('Error checking existing review:', err);
          setNotice(
            "We couldn't check whether you've already reviewed this player. You can still submit; if you have, we'll let you know."
          );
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
    // switchToExistingReview only touches state setters and refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, validId, location.state, isLoaded, isSignedIn, getApiToken]);

  // A 409 means a review already exists: load it and switch to update mode
  const recoverFromDuplicate = async (characterId: string, token: string) => {
    try {
      const existing = await fetchMyCharacterReview(characterId, token);
      if (existing) {
        switchToExistingReview(existing);
        setError(null);
        setNotice(
          'You already reviewed this player, so we switched to editing your existing review. Submit again to update it.'
        );
        return;
      }
    } catch (lookupErr) {
      logger.warn('Could not load existing review after 409:', lookupErr);
    }
    setError(
      'You already left a review for this player. Open the character page to edit your review.'
    );
  };

  const handleSubmitReview = async () => {
    if (!isSignedIn) {
      setError(SIGN_IN_REQUIRED_MESSAGE);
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

    let token: string | null = null;
    try {
      token = await requireApiToken();
      if (isEditing && editReview) {
        await updateReview(editReview.id, reviewData, token);
      } else {
        await createReview(reviewData, token);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['reviews', character.id] }),
        queryClient.invalidateQueries({ queryKey: ['userReviews'] }),
        queryClient.invalidateQueries({ queryKey: ['bulkRatings'] }),
        queryClient.invalidateQueries({ queryKey: ['recentPlayers'] }),
        queryClient.invalidateQueries({ queryKey: ['adminStats'] }),
      ]);
      // Replace so Back from the character page doesn't return to a stale form
      navigate(`/detailpage/${encodeURIComponent(character.id)}`, {
        replace: true,
        state: character,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && token) {
        await recoverFromDuplicate(character.id, token);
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

  if (!character) {
    return (
      <main className="rating-page-container">
        <div className="error-message" role="alert">
          {error || 'Character not found.'}
        </div>
      </main>
    );
  }

  return (
    <main className="rating-page-container">
      <h1 className="rating-name">
        {isEditing ? `Editing Review for ${character.name}` : character.name}
      </h1>
      <p className="rating-add-rating">Player in the {character.server} server</p>
      {notice && <FeedbackBanner type="info" text={notice} onDismiss={() => setNotice(null)} />}
      <div className="rating-elements">
        <RatingScale
          value={rating}
          onChange={(newValue) => {
            hasTypedRef.current = true;
            setRating(newValue ?? 0);
          }}
        />
        <RatingYesNo
          question="Would you play with this player again?"
          value={playAgain}
          onChange={(val) => {
            hasTypedRef.current = true;
            setPlayAgain(val);
          }}
        />
        <RatingYesNo
          question="Would you recommend others to play with this player?"
          value={recommend}
          onChange={(val) => {
            hasTypedRef.current = true;
            setRecommend(val);
          }}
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
              onChange={(e) => {
                hasTypedRef.current = true;
                setContentType(e.target.value);
              }}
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
              onChange={(e) => {
                hasTypedRef.current = true;
                setReview(e.target.value);
              }}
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
            className="primary-btn rating-submit-btn"
            onClick={handleSubmitReview}
            disabled={submitLoading}
          >
            {submitLoading ? 'Saving Changes...' : isEditing ? 'Update Review' : 'Submit Rating'}
          </button>
        </div>
      </div>
    </main>
  );
};

export default RatingPage;
