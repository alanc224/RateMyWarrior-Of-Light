import type { ModReport } from '../../services/api';
import { formatDate } from '../../utils/date';

interface ReportsTableProps {
  reports: ModReport[];
  busyReviewIds: Set<string>;
  onAction: (report: ModReport, action: 'keep' | 'delete') => void;
}

export default function ReportsTable({ reports, busyReviewIds, onAction }: ReportsTableProps) {
  return (
    <div className="mod-queue-container">
      <h3>Pending Content Reports</h3>
      {reports.length === 0 ? (
        <p className="muted-text mod-empty-text">No reports found.</p>
      ) : (
        <table className="mod-table">
          <thead>
            <tr>
              <th>Report Info</th>
              <th>Player</th>
              <th>Server</th>
              <th>Review</th>
              <th>Reason</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {reports.map((report) => {
              const isBusy = busyReviewIds.has(report.reviewId);
              const reportedDate = formatDate(report.timestamp);
              return (
                <tr key={report._id}>
                  <td>
                    <div>
                      Review by: <strong>{report.reviewOwnerUsername}</strong>
                    </div>
                    <div className="report-reporter-subtext">
                      Reported by: {report.reporterUsername}
                    </div>
                    {reportedDate !== 'N/A' && (
                      <div className="report-reporter-subtext">{reportedDate}</div>
                    )}
                  </td>
                  <td>
                    <strong>{report.characterName}</strong>
                  </td>
                  <td>
                    <span className="review-world-tag">{report.server}</span>
                  </td>
                  <td className="mod-review-cell">{report.reviewContent}</td>
                  <td>{report.reason}</td>
                  <td>
                    <div className="mod-actions-group">
                      <button
                        type="button"
                        className="btn-mod approve"
                        disabled={isBusy}
                        onClick={() => onAction(report, 'keep')}
                      >
                        Keep
                      </button>
                      <button
                        type="button"
                        className="btn-mod delete"
                        disabled={isBusy}
                        onClick={() => onAction(report, 'delete')}
                      >
                        Delete Review
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
