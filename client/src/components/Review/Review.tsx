import { useEffect, useState } from 'react';
import './Review.css';
import { voteOnReview } from '../../services/api';
import { useApiToken } from '../../hooks/useApiToken';

interface ReviewProps {
  reviewId: string;
  rating: number;
  comment: string;
  date: string;
  playAgain: boolean;
  recommend: boolean;
  contentType: string;
  isOwner: boolean;
  onDelete: () => void;
  onEdit: () => void;
  onReport: () => void;
  initialUpvotes?: number;
  initialDownvotes?: number;
  initialUserVote?: 'up' | 'down' | null;
}

function getScoreClass(score: number): string {
  if (score <= 2) return 'review-score--low';
  if (score === 3) return 'review-score--mid';
  return 'review-score--high';
}

const Review = ({
  reviewId,
  rating,
  comment,
  date,
  playAgain,
  recommend,
  contentType,
  isOwner,
  onDelete,
  onEdit,
  onReport,
  initialUpvotes = 0,
  initialDownvotes = 0,
  initialUserVote = null,
}: ReviewProps) => {
  const { isSignedIn, requireApiToken } = useApiToken();
  const [userVote, setUserVote] = useState<'up' | 'down' | null>(initialUserVote);
  const [upvotes, setUpvotes] = useState(initialUpvotes);
  const [downvotes, setDownvotes] = useState(initialDownvotes);
  const [isVoting, setIsVoting] = useState(false);
  const [voteFeedback, setVoteFeedback] = useState<string | null>(null);

  useEffect(() => {
    setUserVote(initialUserVote);
    setUpvotes(initialUpvotes);
    setDownvotes(initialDownvotes);
  }, [initialUserVote, initialUpvotes, initialDownvotes]);

  const handleVote = async (type: 'up' | 'down') => {
    if (!isSignedIn) {
      setVoteFeedback('Please sign in to vote on reviews.');
      return;
    }

    if (isOwner) {
      setVoteFeedback('You cannot vote on your own review.');
      return;
    }

    if (isVoting) return;
    setVoteFeedback(null);

    const previous = { userVote, upvotes, downvotes };
    const newVote: 'up' | 'down' | null = userVote === type ? null : type;

    // Optimistic update, rolled back if the server rejects the vote
    let nextUp = upvotes;
    let nextDown = downvotes;
    if (userVote === 'up') nextUp--;
    if (userVote === 'down') nextDown--;
    if (newVote === 'up') nextUp++;
    if (newVote === 'down') nextDown++;
    setUserVote(newVote);
    setUpvotes(nextUp);
    setDownvotes(nextDown);
    setIsVoting(true);

    try {
      const token = await requireApiToken();
      const data = await voteOnReview(reviewId, newVote, token);
      if (data) {
        setUpvotes(data.upvotes);
        setDownvotes(data.downvotes);
      }
    } catch (error) {
      console.error('Voting error:', error);
      setUserVote(previous.userVote);
      setUpvotes(previous.upvotes);
      setDownvotes(previous.downvotes);
      setVoteFeedback(error instanceof Error ? error.message : 'Failed to record your vote.');
    } finally {
      setIsVoting(false);
    }
  };

  return (
    <article className="review-container">
      <div className="review-rating-container">
        <p>QUALITY</p>
        <div className={getScoreClass(rating)}>{rating}.0</div>
      </div>

      <div className="review-information-container">
        <div className="badge-container">
          <span className="review-content-badge">{contentType}</span>
        </div>

        <div className="review-meta-info">
          <span>
            Play Again: <strong>{playAgain ? 'Yes' : 'No'}</strong>
          </span>
          <span>
            Recommend: <strong>{recommend ? 'Yes' : 'No'}</strong>
          </span>
        </div>

        <p className="review-description">{comment}</p>

        {voteFeedback && (
          <p className="review-vote-feedback" role="status">
            {voteFeedback}
          </p>
        )}

        <div className="review-footer-row">
          <div className="review-vote-container">
            <button
              type="button"
              className={`vote-btn upvote ${userVote === 'up' ? 'active' : ''}`}
              onClick={() => handleVote('up')}
              aria-label={`Upvote review (${upvotes})`}
              aria-pressed={userVote === 'up'}
              style={isOwner ? { opacity: 0.25, cursor: 'not-allowed' } : {}}
              title={isOwner ? 'You cannot vote on your own review' : ''}
              disabled={isOwner}
            >
              <svg
                viewBox="0 0 24 24"
                width="15"
                height="15"
                stroke="currentColor"
                strokeWidth="2.5"
                fill={userVote === 'up' ? 'currentColor' : 'none'}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3" />
              </svg>
              <span className="vote-count">{upvotes}</span>
            </button>

            <button
              type="button"
              className={`vote-btn downvote ${userVote === 'down' ? 'active' : ''}`}
              onClick={() => handleVote('down')}
              aria-label={`Downvote review (${downvotes})`}
              aria-pressed={userVote === 'down'}
              style={isOwner ? { opacity: 0.25, cursor: 'not-allowed' } : {}}
              title={isOwner ? 'You cannot vote on your own review' : ''}
              disabled={isOwner}
            >
              <svg
                viewBox="0 0 24 24"
                width="15"
                height="15"
                stroke="currentColor"
                strokeWidth="2.5"
                fill={userVote === 'down' ? 'currentColor' : 'none'}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M10 15v4a3 3 0 0 0 3 3l4-9V2H5.72a2 2 0 0 0-2 1.7l-1.38 9a2 2 0 0 0 2 2.3zm7-13h2.67A2.31 2.31 0 0 1 22 4v7a2.31 2.31 0 0 1-2.33 2H17" />
              </svg>
              <span className="vote-count">{downvotes}</span>
            </button>
          </div>

          <div className="review-actions-container">
            {isOwner ? (
              <>
                <button type="button" onClick={onEdit} className="review-action-btn edit">
                  Edit
                </button>
                <button type="button" onClick={onDelete} className="review-action-btn delete">
                  Delete
                </button>
              </>
            ) : (
              <button type="button" onClick={onReport} className="review-action-btn report">
                Report
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="review-date">{date}</div>
    </article>
  );
};

export default Review;
