import BarChart from '../../components/Barchart/BarChart';
import favicon1 from '../../assets/favicon1.png';
import iconImg from '../../assets/icon.webp';
import lodestone from '../../assets/lodestone.png';
import type { CharacterSummary } from '../../utils/character';
import type { CharacterReviewStats } from '../../types/review';
import { formatDate } from '../../utils/date';
import { loadRatingPage, prefetchRoute } from '../../routes/lazyPages';

const prefetchRatingPage = () => prefetchRoute(loadRatingPage);

export type { CharacterReviewStats };

interface CharacterSummaryCardProps {
  character: CharacterSummary;
  stats: CharacterReviewStats;
  reviewsLoading?: boolean;
  hasOwnReview?: boolean;
  onRate: () => void;
  onOpenFFLogs: () => void;
  onOpenTomestone: () => void;
  onOpenLodestone: () => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  refreshCooldownMinutes?: number | null;
}

export default function CharacterSummaryCard({
  character,
  stats,
  reviewsLoading = false,
  hasOwnReview = false,
  onRate,
  onOpenFFLogs,
  onOpenTomestone,
  onOpenLodestone,
  onRefresh,
  isRefreshing = false,
  refreshCooldownMinutes = null,
}: CharacterSummaryCardProps) {
  const { totalReviews, roundedAverage, dynamicRatings, playAgainPercent, recommendPercent } =
    stats;

  return (
    <div className="detailpage-container">
      <div className="player-details">
        <div className="rating-container">
          <span className="player-rating-score">
            {reviewsLoading ? '—' : totalReviews !== 0 ? roundedAverage.toFixed(1) : 'N/A'}
          </span>
          <span className="player-rating-max-score">/ 5</span>
        </div>

        <p className="player-overall-quality">
          {reviewsLoading ? (
            'Loading ratings...'
          ) : totalReviews !== 0 ? (
            <>
              Overall Quality Based on {totalReviews}{' '}
              <span className="player-overall-underline">
                {totalReviews === 1 ? 'rating' : 'ratings'}
              </span>
            </>
          ) : (
            <>
              No ratings yet.{' '}
              <button
                type="button"
                className="link-btn"
                onClick={onRate}
                onMouseEnter={prefetchRatingPage}
                onFocus={prefetchRatingPage}
              >
                Add a rating.
              </button>
            </>
          )}
        </p>

        <h1 className="player-name">{character.name}</h1>
        <p className="player-blurb">Player in the {character.server} server</p>

        {(character.updatedAt || onRefresh) && (
          <div className="player-sync-row">
            {character.updatedAt && (
              <span className="player-last-updated">
                Last updated {formatDate(character.updatedAt)}
              </span>
            )}
            {onRefresh && (
              <button
                type="button"
                className="update-character-btn"
                disabled={isRefreshing || Boolean(refreshCooldownMinutes)}
                title={
                  refreshCooldownMinutes
                    ? `Available again in about ${refreshCooldownMinutes} min`
                    : 'Refresh character details from the Lodestone'
                }
                onClick={onRefresh}
              >
                <svg
                  className={`update-character-btn__icon${isRefreshing ? ' update-character-btn__icon--spinning' : ''}`}
                  viewBox="0 0 24 24"
                  width="14"
                  height="14"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                  <polyline points="21 3 21 9 15 9" />
                </svg>
                <span>
                  {isRefreshing
                    ? 'Updating...'
                    : refreshCooldownMinutes
                      ? `Updated (${refreshCooldownMinutes}m)`
                      : 'Update'}
                </span>
              </button>
            )}
          </div>
        )}

        {totalReviews > 0 && (
          <div className="stats-container">
            <div>
              <span className="stat-value">{playAgainPercent}%</span>
              <span className="stat-label">Would play again</span>
            </div>
            <div>
              <span className="stat-value">{recommendPercent}%</span>
              <span className="stat-label">Recommend</span>
            </div>
          </div>
        )}

        <div className="rate-and-actions-wrapper">
          <button
            type="button"
            className="primary-btn rate-btn"
            onClick={onRate}
            onMouseEnter={prefetchRatingPage}
            onFocus={prefetchRatingPage}
          >
            {hasOwnReview ? 'Edit Your Rating' : 'Rate!'}
          </button>

          <div className="action-button-group">
            <button
              type="button"
              className="image-btn"
              aria-label="View character on FFLogs"
              onClick={onOpenFFLogs}
            >
              <img src={favicon1} alt="" width={64} height={64} />
            </button>
            <button
              type="button"
              className="image-btn"
              aria-label="View character on Tomestone"
              onClick={onOpenTomestone}
            >
              <img src={iconImg} alt="" width={128} height={128} />
            </button>
            <button
              type="button"
              className="image-btn"
              aria-label="View character on the Lodestone"
              onClick={onOpenLodestone}
            >
              <img src={lodestone} alt="" width={96} height={96} />
            </button>
          </div>
        </div>
      </div>

      <div className="bar-graph-container">
        <h2>Rating Distribution</h2>
        <BarChart ratings={dynamicRatings} />
      </div>
    </div>
  );
}
