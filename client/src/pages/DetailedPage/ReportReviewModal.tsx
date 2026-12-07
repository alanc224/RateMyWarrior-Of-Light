import Modal from '../../components/Modal/Modal';
import { REPORT_REASONS } from '../../constants/reviews';

interface ReportReviewModalProps {
  reason: string;
  isSubmitting: boolean;
  onReasonChange: (reason: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

export default function ReportReviewModal({
  reason,
  isSubmitting,
  onReasonChange,
  onCancel,
  onSubmit,
}: ReportReviewModalProps) {
  return (
    <Modal
      titleId="report-modal-title"
      title="Report Review"
      onClose={onCancel}
      closeDisabled={isSubmitting}
    >
      <label htmlFor="report-reason-select" className="modal-label">
        Please select a reason for reporting:
      </label>

      <select
        id="report-reason-select"
        value={reason}
        onChange={(e) => onReasonChange(e.target.value)}
        className="report-reason-select"
      >
        <option value="" disabled>
          Select a reason...
        </option>
        {REPORT_REASONS.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>

      <div className="modal-actions">
        <button
          type="button"
          className="modal-btn modal-btn--cancel"
          disabled={isSubmitting}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className="modal-btn modal-btn--danger"
          disabled={!reason || isSubmitting}
          onClick={onSubmit}
        >
          {isSubmitting ? 'Submitting...' : 'Submit Report'}
        </button>
      </div>
    </Modal>
  );
}
