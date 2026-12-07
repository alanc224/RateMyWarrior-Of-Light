import BarChart from '../../components/Barchart/BarChart';
import favicon1 from '../../assets/favicon1.png';
import iconImg from '../../assets/icon.webp';
import lodestone from '../../assets/lodestone.png';
import type { CharacterSummary } from '../../utils/character';

export interface CharacterReviewStats {
  totalReviews: number;
  roundedAverage: number;
  dynamicRatings: number[];
  playAgainPercent: number;
  recommendPercent: number;
}

interface CharacterSummaryCardProps {
  character: CharacterSummary;
  stats: CharacterReviewStats;
  onRate: () => void;
  onOpenFFLogs: () => void;
  onOpenTomestone: () => void;
  onOpenLodestone: () => void;
}

export default function CharacterSummaryCard({
  character,
  stats,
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
          <span className="player-rating-score">{totalReviews !== 0 ? roundedAverage : 'N/A'}</span>
          <span className="player-rating-max-score">/ 5</span>
        </div>

        <p className="player-overall-quality">
          {totalReviews !== 0 ? `Overall Quality Based on ${totalReviews} ` : 'No ratings yet. '}
          <span className="player-overall-underline">
            {totalReviews !== 0 ? 'rating(s)' : 'Add a rating.'}
          </span>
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
          <button type="button" className="rate-btn" onClick={onRate}>
            Rate!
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
