import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useUser, useClerk } from '@clerk/clerk-react';
import { fetchUserReviews } from '../../services/api';
import type { ApiReview } from '../../services/api';
import { isAbortError } from '../../services/http';
import { useApiToken } from '../../hooks/useApiToken';
import './UserProfilePage.css';

export default function UserProfilePage() {
  const { user } = useUser();
  const { getApiToken } = useApiToken();
  const { openUserProfile } = useClerk();

  const [reviews, setReviews] = useState<ApiReview[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();

    async function loadUserReviews() {
      try {
        const token = await getApiToken();
        if (!token || controller.signal.aborted) return;

        const data = await fetchUserReviews(token, controller.signal);
        if (!controller.signal.aborted) {
          setReviews(data);
        }
      } catch (error) {
        if (!isAbortError(error) && !controller.signal.aborted) {
          console.error('Error fetching user reviews:', error);
          setReviews([]);
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    loadUserReviews();
    return () => {
      controller.abort();
    };
  }, [getApiToken]);

  return (
    <div className="page-content">
      <h2>My Profile</h2>

      <div className="profile-details-block">
        <h3 className="profile-username">{user?.username || 'Warrior of Light'}</h3>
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
        <h4 className="activity-heading">My Posted Reviews ({reviews.length})</h4>

        {loading ? (
          <p className="muted-text">Loading Reviews...</p>
        ) : reviews.length === 0 ? (
          <p className="muted-text empty-state-text">You haven't left a review.</p>
        ) : (
          <div className="user-reviews-grid">
            {reviews.map((review) => (
              <div key={review.id} className="user-review-card">
                <div className="review-card-header">
                  <div>
                    <h5>
                      {review.character_id ? (
                        <Link
                          to={`/detailpage/${encodeURIComponent(review.character_id)}`}
                          className="review-character-link"
                        >
                          {review.character_name}
                        </Link>
                      ) : (
                        review.character_name
                      )}
                    </h5>
                    <span className="review-world-tag">{review.server}</span>
                  </div>
                  <span
                    className={`rating-indicator-badge ${review.recommend ? 'like' : 'dislike'}`}
                  >
                    {review.recommend ? '👍 LIKE' : '👎 DISLIKE'} ({review.rating}/5)
                  </span>
                </div>
                <p className="review-card-body">"{review.comment}"</p>
                <div className="review-card-footer">
                  <span>
                    Posted on: {review.date ? new Date(review.date).toLocaleDateString() : 'N/A'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
