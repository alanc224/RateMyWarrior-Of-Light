interface FeedbackBannerProps {
  type: 'success' | 'error' | 'info';
  text: string;
  onDismiss: () => void;
}

export default function FeedbackBanner({ type, text, onDismiss }: FeedbackBannerProps) {
  return (
    <div
      className={`feedback-banner feedback-banner--${type}`}
      role={type === 'error' ? 'alert' : 'status'}
    >
      <span>{text}</span>
      <button
        type="button"
        className="feedback-banner__dismiss"
        aria-label="Dismiss notification"
        onClick={onDismiss}
      >
        ✕
      </button>
    </div>
  );
}
