import { useRef, useState } from 'react';
import './RatingScale.css';

interface RatingScaleProps {
  value: number;
  onChange?: (newValue: number | null) => void;
}

const RATINGS = [1, 2, 3, 4, 5];

// Controlled 1-5 rating picker; `value` of 0 means nothing is selected.
// Implements the ARIA radio group pattern: one tab stop (checked or first) and arrow keys
// move focus and selection together.
const RatingScale = ({ value, onChange }: RatingScaleProps) => {
  const [hovered, setHovered] = useState<number | null>(null);
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const selected = value > 0 ? value : null;
  const tabStop = selected ?? RATINGS[0];

  const handleClick = (rating: number) => {
    setHovered(null);
    onChange?.(selected === rating ? null : rating);
  };

  const moveTo = (rating: number) => {
    buttonRefs.current[rating - 1]?.focus();
    onChange?.(rating);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, rating: number) => {
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault();
        moveTo(rating >= 5 ? 1 : rating + 1);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault();
        moveTo(rating <= 1 ? 5 : rating - 1);
        break;
      case 'Home':
        event.preventDefault();
        moveTo(1);
        break;
      case 'End':
        event.preventDefault();
        moveTo(5);
        break;
      case ' ':
      case 'Enter':
        // Space/Enter checks the focused radio without toggling it off
        event.preventDefault();
        if (selected !== rating) onChange?.(rating);
        break;
      default:
        break;
    }
  };

  const getBoxColor = (index: number) => {
    if (hovered !== null) {
      return index <= hovered ? `rating-hover-${index}` : '';
    }
    if (selected !== null && index <= selected) {
      return `rating-selected-${index}`;
    }
    return '';
  };

  return (
    <div className="rating-component">
      <div className="rating-question">
        <p className="rating-subtitle">Rate this player</p>
      </div>
      <div className="rating-boxes" role="radiogroup" aria-label="Rating from 1 to 5">
        {RATINGS.map((rating) => {
          const isLit =
            hovered !== null ? rating <= hovered : selected !== null && rating <= selected;
          return (
            <button
              key={rating}
              ref={(el) => {
                buttonRefs.current[rating - 1] = el;
              }}
              type="button"
              role="radio"
              aria-checked={selected === rating}
              aria-label={`${rating} out of 5`}
              tabIndex={rating === tabStop ? 0 : -1}
              className={`rating-box rating-${rating} ${getBoxColor(rating)} ${isLit ? 'rating-box--lit' : ''}`}
              onMouseEnter={() => setHovered(rating)}
              onMouseLeave={() => setHovered(null)}
              onClick={() => handleClick(rating)}
              onKeyDown={(e) => handleKeyDown(e, rating)}
            >
              <span className="rating-box__number" aria-hidden="true">
                {rating}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

export default RatingScale;
