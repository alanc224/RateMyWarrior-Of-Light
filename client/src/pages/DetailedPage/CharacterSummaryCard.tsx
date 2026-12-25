import BarChart from '../../components/Barchart/BarChart';
import favicon1 from '../../assets/favicon1.png';
import iconImg from '../../assets/icon.webp';
import lodestone from '../../assets/lodestone.png';
import type { CharacterSummary } from '../../utils/character';
import type { CharacterReviewStats } from '../../types/review';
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
              <img src={favicon1} alt="FFLogs" width={64} height={64} />
            </button>
            <button
              type="button"
              className="image-btn"
              aria-label="View character on Tomestone"
              onClick={onOpenTomestone}
            >
              <img src={iconImg} alt="Tomestone" width={128} height={128} />
            </button>
            <button
              type="button"
              className="image-btn"
              aria-label="View character on the Lodestone"
              onClick={onOpenLodestone}
            >
              <img src={lodestone} alt="Lodestone" width={96} height={96} />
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
