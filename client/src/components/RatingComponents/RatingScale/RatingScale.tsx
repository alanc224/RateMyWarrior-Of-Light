import { useState } from 'react';
import './RatingScale.css';

interface RatingScaleProps {
  value: number;
  onChange?: (newValue: number | null) => void;
}

const RATINGS = [1, 2, 3, 4, 5];

// Controlled 1-5 rating picker; `value` of 0 means nothing is selected
const RatingScale = ({ value, onChange }: RatingScaleProps) => {
  const [hovered, setHovered] = useState<number | null>(null);
  const selected = value > 0 ? value : null;

  const handleClick = (rating: number) => {
    setHovered(null);
    onChange?.(selected === rating ? null : rating);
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
        {RATINGS.map((rating) => (
          <button
            key={rating}
            type="button"
            role="radio"
            aria-checked={selected === rating}
            aria-label={`${rating} out of 5`}
            className={`rating-box rating-${rating} ${getBoxColor(rating)}`}
            onMouseEnter={() => setHovered(rating)}
            onMouseLeave={() => setHovered(null)}
            onClick={() => handleClick(rating)}
          />
        ))}
      </div>
    </div>
  );
};

export default RatingScale;
