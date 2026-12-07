import { useState, useEffect } from 'react';
import { fetchAdminStats } from '../../services/api';
import type { AdminStats } from '../../services/api';
import { isAbortError } from '../../services/http';
import { useApiToken } from '../../hooks/useApiToken';
import './AdminDashboardPage.css';

export default function AdminDashboardPage() {
  const { getApiToken } = useApiToken();

  const [stats, setStats] = useState<AdminStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();

    async function loadStats() {
      setError(null);
      try {
        const token = await getApiToken();
        if (!token || controller.signal.aborted) return;

        const data = await fetchAdminStats(token, controller.signal);
        if (!controller.signal.aborted) {
          setStats(data);
        }
      } catch (err) {
        if (!isAbortError(err) && !controller.signal.aborted) {
          console.error('Failed to load admin statistics:', err);
          setError(err instanceof Error ? err.message : 'Failed to load statistics.');
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    loadStats();
    return () => {
      controller.abort();
    };
  }, [getApiToken]);

  if (loading) {
    return (
      <div className="page-content">
        <p className="muted-text">Loading...</p>
      </div>
    );
  }

  if (error || !stats) {
    return (
      <div className="page-content">
        <h2>System Administration</h2>
        <p className="muted-text">Could not load statistics: {error || 'No data returned.'}</p>
      </div>
    );
  }

  return (
    <div className="page-content">
      <h2>System Administration</h2>
      <p className="muted-text">Global application controls and structural statistics.</p>

      <h3 className="section-subheading">Core Aggregates</h3>
      <div className="stats-grid">
        <div className="stat-card">
          <span>Total Users</span>
          <h3>{stats.totalUsers?.toLocaleString() || '0'}</h3>
        </div>
        <div className="stat-card">
          <span>Character Lookups</span>
          <h3>{stats.characterLookups?.toLocaleString() || '0'}</h3>
        </div>
        <div className="stat-card">
          <span>Total Reviews Written</span>
          <h3>{stats.totalReviews?.toLocaleString() || '0'}</h3>
        </div>
      </div>

      <h3 className="section-subheading">System Health &amp; Routing</h3>
      <div className="stats-grid">
        <div className="stat-card">
          <span>API Gate Status</span>
          <h3 className={`status-${stats.apiGateStatus.toLowerCase().replace('_', '-')}`}>
            {stats.apiGateStatus === 'RATE_LIMITED' ? 'RATE LIMITED' : stats.apiGateStatus}
          </h3>
        </div>
        <div className="stat-card">
          <span>Lookup Cache Hit Rate</span>
          <h3>{stats.cacheHitRate}%</h3>
        </div>
      </div>

      {stats.openReports > 0 && (
        <div className="admin-alert-banner" role="status">
          <p className="admin-alert-text">
            ⚠️ <strong>Attention:</strong> There are currently <strong>{stats.openReports}</strong>{' '}
            unresolved content tickets waiting in the moderation workspace.
          </p>
        </div>
      )}
    </div>
  );
}
