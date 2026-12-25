import { useRef } from 'react';
import './RatingYesNo.css';

type YesNo = 'yes' | 'no';

interface RatingYesNoProps {
  question: string;
  value: YesNo | '';
  onChange: (newValue: YesNo) => void;
}

// ARIA radio group: one tab stop (checked option, or "Yes" when unanswered) and arrow keys
// move focus and selection together.
const RatingYesNo = ({ question, value, onChange }: RatingYesNoProps) => {
  const yesRef = useRef<HTMLButtonElement>(null);
  const noRef = useRef<HTMLButtonElement>(null);
  const tabStop: YesNo = value === 'no' ? 'no' : 'yes';

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, current: YesNo) => {
    if (
      event.key === 'ArrowRight' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown'
    ) {
      event.preventDefault();
      const next: YesNo = current === 'yes' ? 'no' : 'yes';
      (next === 'yes' ? yesRef : noRef).current?.focus();
      onChange(next);
    }
  };

  return (
    <div className="rating-component">
      <div className="rating-question">
        <p className="rating-subtitle">{question}</p>
      </div>
      <div className="image-radios" role="radiogroup" aria-label={question}>
        <button
          ref={yesRef}
          type="button"
          role="radio"
          aria-checked={value === 'yes'}
          aria-label="Yes"
          tabIndex={tabStop === 'yes' ? 0 : -1}
          className={`image-radio ${value === 'yes' ? 'selected' : ''}`}
          onClick={() => onChange('yes')}
          onKeyDown={(e) => handleKeyDown(e, 'yes')}
        >
          <svg
            className="image-radio__icon"
            viewBox="0 0 64 64"
            aria-hidden="true"
            focusable="false"
          >
            <circle cx="32" cy="32" r="30" fill="#00b400" />
            <path
              d="M19 33l9 9 18-19"
              fill="none"
              stroke="#ffffff"
              strokeWidth="7"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>

        <button
          ref={noRef}
          type="button"
          role="radio"
          aria-checked={value === 'no'}
          aria-label="No"
          tabIndex={tabStop === 'no' ? 0 : -1}
          className={`image-radio ${value === 'no' ? 'selected' : ''}`}
          onClick={() => onChange('no')}
          onKeyDown={(e) => handleKeyDown(e, 'no')}
        >
          <svg
            className="image-radio__icon"
            viewBox="0 0 64 64"
            aria-hidden="true"
            focusable="false"
          >
            <circle cx="32" cy="32" r="30" fill="#f44336" />
            <path
              d="M22 22l20 20M42 22L22 42"
              fill="none"
              stroke="#ffffff"
              strokeWidth="7"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
    </div>
  );
};

export default RatingYesNo;
