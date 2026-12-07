import './RatingYesNo.css';

interface RatingYesNoProps {
  question: string;
  value: 'yes' | 'no' | '';
  onChange: (newValue: 'yes' | 'no') => void;
}

const RatingYesNo = ({ question, value, onChange }: RatingYesNoProps) => {
  return (
    <div className="rating-component">
      <div className="rating-question">
        <p className="rating-subtitle">{question}</p>
      </div>
      <div className="image-radios" role="radiogroup" aria-label={question}>
        <button
          type="button"
          role="radio"
          aria-checked={value === 'yes'}
          aria-label="Yes"
          className={`image-radio ${value === 'yes' ? 'selected' : ''}`}
          onClick={() => onChange('yes')}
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
          type="button"
          role="radio"
          aria-checked={value === 'no'}
          aria-label="No"
          className={`image-radio ${value === 'no' ? 'selected' : ''}`}
          onClick={() => onChange('no')}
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
