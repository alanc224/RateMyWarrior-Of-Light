import { useQuery } from '@tanstack/react-query';
import { fetchAdminStats } from '../../services/api';
import type { AdminStats } from '../../services/api';
import { useApiToken } from '../../hooks/useApiToken';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { queryKeys } from '../../queryClient';
import './AdminDashboardPage.css';

export default function AdminDashboardPage() {
  useDocumentTitle('Admin Dashboard');
  const { userId, getApiToken } = useApiToken();

  const statsQuery = useQuery<AdminStats>({
    queryKey: queryKeys.adminStats(userId ?? ''),
    enabled: Boolean(userId),
    staleTime: 60 * 1000,
    queryFn: async ({ signal }) => {
      const token = await getApiToken();
      if (!token) {
        throw new Error('Your session expired. Please sign in again.');
      }
      return fetchAdminStats(token, signal);
    },
  });

  if (statsQuery.isPending) {
    return (
      <div className="page-content">
        <p className="muted-text" role="status">
          Loading...
        </p>
      </div>
    );
  }

  if (statsQuery.isError || !statsQuery.data) {
    const errorMessage =
      statsQuery.error instanceof Error ? statsQuery.error.message : 'No data returned.';
    return (
      <div className="page-content">
        <h1>System Administration</h1>
        <p className="muted-text" role="alert">
          Could not load statistics: {errorMessage}
        </p>
        <button
          type="button"
          className="primary-btn"
          disabled={statsQuery.isFetching}
          onClick={() => {
            void statsQuery.refetch();
          }}
        >
          {statsQuery.isFetching ? 'Retrying...' : 'Retry'}
        </button>
      </div>
    );
  }

  const stats = statsQuery.data;
  const gateStatus = stats.apiGateStatus || 'OFFLINE';

  return (
    <div className="page-content">
      <h1>System Administration</h1>
      <p className="muted-text">Global application controls and structural statistics.</p>

      <h2 className="section-subheading">Core Aggregates</h2>
      <div className="stats-grid">
        <div className="stat-card">
          <span>Total Users</span>
          <p className="stat-card__value">{stats.totalUsers?.toLocaleString() || '0'}</p>
        </div>
        <div className="stat-card">
          <span>Character Lookups</span>
          <p className="stat-card__value">{stats.characterLookups?.toLocaleString() || '0'}</p>
        </div>
        <div className="stat-card">
          <span>Total Reviews Written</span>
          <p className="stat-card__value">{stats.totalReviews?.toLocaleString() || '0'}</p>
        </div>
      </div>

      <h2 className="section-subheading">System Health &amp; Routing</h2>
      <div className="stats-grid">
        <div className="stat-card">
          <span>API Gate Status</span>
          <p className={`stat-card__value status-${gateStatus.toLowerCase().replace('_', '-')}`}>
            {gateStatus === 'RATE_LIMITED' ? 'RATE LIMITED' : gateStatus}
          </p>
        </div>
        <div className="stat-card">
          <span>Lookup Cache Hit Rate</span>
          <p className="stat-card__value">{stats.cacheHitRate}%</p>
        </div>
      </div>

      {stats.openReports > 0 && (
        <div className="admin-alert-banner" role="status">
          <p className="admin-alert-text">
            <span aria-hidden="true">⚠️ </span>
            <strong>Attention:</strong> There are currently <strong>{stats.openReports}</strong>{' '}
            unresolved content tickets waiting in the moderation workspace.
          </p>
        </div>
      )}
    </div>
  );
}
