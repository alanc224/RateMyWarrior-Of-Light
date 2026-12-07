import type { PlayerInfo } from '../types/player';
import './ResultCard.css';

interface ResultCardProps {
  player: PlayerInfo;
  onClick?: (player: PlayerInfo) => void;
}

function ResultCard({ player, onClick }: ResultCardProps) {
  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onClick?.(player);
    }
  };

  return (
    <article
      className="result-card"
      role="button"
      tabIndex={0}
      aria-label={`View profile for ${player.characterName} on ${player.serverName}`}
      onClick={() => onClick?.(player)}
      onKeyDown={handleKeyDown}
    >
      {/* Character Portrait */}
      <div className="result-card__portrait-container">
        {player.portrait ? (
          <img
            src={player.portrait}
            alt={`${player.characterName}'s portrait`}
            width={80}
            height={80}
            loading="lazy"
            decoding="async"
            className="result-card__portrait"
            onError={(e) => {
              e.currentTarget.style.display = 'none';
              if (e.currentTarget.nextElementSibling) {
                (e.currentTarget.nextElementSibling as HTMLElement).style.display = 'flex';
              }
            }}
          />
        ) : null}
        <div
          className="result-card__portrait-fallback"
          style={{ display: player.portrait ? 'none' : 'flex' }}
          aria-hidden="true"
        >
          <span className="result-card__portrait-initial">
            {player.characterName.charAt(0).toUpperCase()}
          </span>
        </div>
      </div>

      {/* Character Name */}
      <h3 className="result-card__name">{player.characterName}</h3>

      {/* Basic Info */}
      <div className="result-card__info">
        <p className="result-card__server">{player.serverName}</p>

        {player.rating ? (
          <div className="result-card__rating-container">
            <span className="result-card__rating-star" aria-hidden="true">
              ★
            </span>
            <span className="result-card__rating-score">{player.rating.toFixed(1)}</span>
            {player.reviewCount && (
              <span className="result-card__rating-count">({player.reviewCount})</span>
            )}
          </div>
        ) : (
          <div className="result-card__no-rating">
            <span className="result-card__no-rating-text">No ratings yet</span>
          </div>
        )}
      </div>
    </article>
  );
}

export default ResultCard;
