import { memo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { PlayerInfo } from '../types/player';
import { loadDetailedPage, prefetchRoute } from '../routes/lazyPages';
import './ResultCard.css';

interface ResultCardProps {
  player: PlayerInfo;
}

const prefetchDetailedPage = () => prefetchRoute(loadDetailedPage);

// Rendered keyed by player id, so portrait failure state resets per character
function ResultCard({ player }: ResultCardProps) {
  const [portraitFailed, setPortraitFailed] = useState(false);
  const showPortrait = Boolean(player.portrait) && !portraitFailed;

  return (
    <Link
      to={`/detailpage/${encodeURIComponent(player.id)}`}
      state={player}
      className="result-card"
      onMouseEnter={prefetchDetailedPage}
      onFocus={prefetchDetailedPage}
    >
      {/* Character Portrait (decorative: the name is announced by the heading) */}
      <div className="result-card__portrait-container">
        {showPortrait ? (
          <img
            src={player.portrait}
            alt=""
            width={80}
            height={80}
            loading="lazy"
            decoding="async"
            className="result-card__portrait"
            onError={() => setPortraitFailed(true)}
          />
        ) : (
          <div className="result-card__portrait-fallback" aria-hidden="true">
            <span className="result-card__portrait-initial">
              {player.characterName.charAt(0).toUpperCase()}
            </span>
          </div>
        )}
      </div>

      {/* Character Name */}
      <h2 className="result-card__name">{player.characterName}</h2>

      {/* Basic Info */}
      <div className="result-card__info">
        <p className="result-card__server">{player.serverName}</p>

        {player.rating ? (
          <div className="result-card__rating-container">
            <span className="result-card__rating-star" aria-hidden="true">
              ★
            </span>
            <span className="result-card__rating-score">{player.rating.toFixed(1)}</span>
            {player.reviewCount ? (
              <span className="result-card__rating-count">({player.reviewCount})</span>
            ) : null}
          </div>
        ) : (
          <div className="result-card__no-rating">
            <span className="result-card__no-rating-text">No ratings yet</span>
          </div>
        )}
      </div>
    </Link>
  );
}

export default memo(ResultCard);
