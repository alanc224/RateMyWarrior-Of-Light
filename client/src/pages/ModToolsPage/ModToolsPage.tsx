import { useState, useEffect, useCallback } from 'react';
import Modal from '../../components/Modal/Modal';
import FeedbackBanner from '../../components/FeedbackBanner/FeedbackBanner';
import ReportsTable from './ReportsTable';
import UsersTable from './UsersTable';
import {
  fetchModReports,
  processModReport,
  fetchModUsers,
  toggleUserBan,
  changeUserRole,
  deleteModUser,
} from '../../services/api';
import type { ModReport, ModUserAccount } from '../../services/api';
import { isAbortError } from '../../services/http';
import { useUserRole } from '../../hooks/useUserRole';
import type { UserRole } from '../../hooks/useUserRole';
import { useApiToken } from '../../hooks/useApiToken';
import './ModToolsPage.css';

const USERS_PAGE_SIZE = 50;

export default function ModToolsPage() {
  const { user: currentUser, role: currentRole } = useUserRole();
  const { getApiToken, requireApiToken } = useApiToken();

  const [activeTab, setActiveTab] = useState<'reports' | 'users'>('reports');
  const [reports, setReports] = useState<ModReport[]>([]);
  const [reportsLoading, setReportsLoading] = useState(true);

  const [users, setUsers] = useState<ModUserAccount[]>([]);
  const [totalUsers, setTotalUsers] = useState<number | null>(null);
  const [usersPage, setUsersPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [usersLoading, setUsersLoading] = useState(false);

  const [actionError, setActionError] = useState<string | null>(null);
  const [userToDelete, setUserToDelete] = useState<ModUserAccount | null>(null);
  const [isDeletingUser, setIsDeletingUser] = useState(false);
  const [busyUserIds, setBusyUserIds] = useState<Set<string>>(() => new Set());
  const [busyReportIds, setBusyReportIds] = useState<Set<string>>(() => new Set());

  // Load pending reports immediately on mount
  useEffect(() => {
    const controller = new AbortController();

    async function loadReports() {
      try {
        const token = await getApiToken();
        if (!token || controller.signal.aborted) return;

        const data = await fetchModReports(token, controller.signal);
        if (!controller.signal.aborted) {
          setReports(data);
        }
      } catch (err) {
        if (!isAbortError(err) && !controller.signal.aborted) {
          console.error('Failed to load reports:', err);
          setActionError(err instanceof Error ? err.message : 'Failed to load reports.');
        }
      } finally {
        if (!controller.signal.aborted) {
          setReportsLoading(false);
        }
      }
    }

    loadReports();
    return () => {
      controller.abort();
    };
  }, [getApiToken]);

  // Lazy-load paginated users only when the Users tab is active
  useEffect(() => {
    if (activeTab !== 'users') return;

    const controller = new AbortController();
    async function loadUsers() {
      setUsersLoading(true);
      try {
        const token = await getApiToken();
        if (!token || controller.signal.aborted) return;

        const data = await fetchModUsers(
          token,
          {
            query: appliedSearch,
            limit: USERS_PAGE_SIZE,
            offset: (usersPage - 1) * USERS_PAGE_SIZE,
          },
          controller.signal
        );
        if (!controller.signal.aborted) {
          setUsers(data.users);
          setTotalUsers(data.totalCount);
        }
      } catch (err) {
        if (!isAbortError(err) && !controller.signal.aborted) {
          console.error('Failed to load users:', err);
          setActionError(err instanceof Error ? err.message : 'Failed to fetch users.');
        }
      } finally {
        if (!controller.signal.aborted) {
          setUsersLoading(false);
        }
      }
    }

    loadUsers();
    return () => {
      controller.abort();
    };
  }, [activeTab, appliedSearch, usersPage, getApiToken]);

  const setUserBusy = useCallback((userId: string, busy: boolean) => {
    setBusyUserIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(userId);
      else next.delete(userId);
      return next;
    });
  }, []);

  const setReportBusy = useCallback((reportId: string, busy: boolean) => {
    setBusyReportIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(reportId);
      else next.delete(reportId);
      return next;
    });
  }, []);

  const handleToggleBan = async (userId: string) => {
    if (busyUserIds.has(userId)) return;
    setActionError(null);
    setUserBusy(userId, true);
    try {
      const token = await requireApiToken();
      const data = await toggleUserBan(userId, token);
      if (data?.status) {
        setUsers((prev) => prev.map((u) => (u.id === userId ? { ...u, status: data.status } : u)));
      }
    } catch (err) {
      console.error('Ban action failed:', err);
      setActionError(err instanceof Error ? err.message : 'Failed to change account status.');
    } finally {
      setUserBusy(userId, false);
    }
  };

  const handleChangeRole = async (userId: string, targetCurrentRole: UserRole) => {
    if (busyUserIds.has(userId)) return;
    const newRole: 'user' | 'mod' = targetCurrentRole === 'mod' ? 'user' : 'mod';
    setActionError(null);
    setUserBusy(userId, true);
    try {
      const token = await requireApiToken();
      await changeUserRole(userId, newRole, token);
      setUsers((prev) => prev.map((u) => (u.id === userId ? { ...u, role: newRole } : u)));
    } catch (err) {
      console.error('Role change failed:', err);
      setActionError(err instanceof Error ? err.message : 'Failed to change role.');
    } finally {
      setUserBusy(userId, false);
    }
  };

  const confirmDeleteUser = async (userId: string) => {
    if (isDeletingUser) return;
    setActionError(null);
    setIsDeletingUser(true);
    try {
      const token = await requireApiToken();
      await deleteModUser(userId, token);
      setUsers((prev) => prev.filter((u) => u.id !== userId));
      setTotalUsers((prev) => (prev !== null ? Math.max(0, prev - 1) : prev));

      // Refresh reports so any pending reports tied to the deleted user's reviews are removed
      const freshReports = await fetchModReports(token);
      setReports(freshReports);
    } catch (err) {
      console.error('Account deletion failed:', err);
      setActionError(err instanceof Error ? err.message : 'Failed to delete user.');
    } finally {
      setIsDeletingUser(false);
      setUserToDelete(null);
    }
  };

  const handleReportAction = async (report: ModReport, action: 'keep' | 'delete') => {
    if (busyReportIds.has(report._id)) return;
    setActionError(null);
    setReportBusy(report._id, true);
    try {
      const token = await requireApiToken();
      await processModReport(report._id, action, token);
      setReports((prev) =>
        prev.filter((r) =>
          action === 'delete' ? r.reviewId !== report.reviewId : r._id !== report._id
        )
      );
    } catch (err) {
      console.error('Report action failed:', err);
      setActionError(err instanceof Error ? err.message : 'Failed to process report.');
    } finally {
      setReportBusy(report._id, false);
    }
  };

  return (
    <div className="page-content">
      <h2>Moderation Action Center</h2>
      <p className="muted-text">
        Logged in as: <strong className="role-highlight">{currentRole.toUpperCase()}</strong>
      </p>

      {actionError && (
        <FeedbackBanner type="error" text={actionError} onDismiss={() => setActionError(null)} />
      )}

      <div className="mod-tabs">
        <button
          type="button"
          className={`tab-btn ${activeTab === 'reports' ? 'active' : ''}`}
          onClick={() => setActiveTab('reports')}
        >
          Pending Reports ({reports.length})
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'users' ? 'active' : ''}`}
          onClick={() => setActiveTab('users')}
        >
          User Account Directory{totalUsers !== null ? ` (${totalUsers})` : ''}
        </button>
      </div>

      {activeTab === 'reports' &&
        (reportsLoading ? (
          <p className="muted-text mod-loading-text">Loading...</p>
        ) : (
          <ReportsTable
            reports={reports}
            busyReportIds={busyReportIds}
            onAction={handleReportAction}
          />
        ))}

      {activeTab === 'users' && (
        <UsersTable
          users={users}
          totalCount={totalUsers ?? users.length}
          page={usersPage}
          pageSize={USERS_PAGE_SIZE}
          loading={usersLoading}
          searchInput={searchInput}
          currentRole={currentRole}
          currentUserId={currentUser?.id}
          busyUserIds={busyUserIds}
          onSearchInputChange={setSearchInput}
          onSearchSubmit={() => {
            setUsersPage(1);
            setAppliedSearch(searchInput.trim());
          }}
          onPageChange={setUsersPage}
          onToggleBan={handleToggleBan}
          onChangeRole={handleChangeRole}
          onRequestDelete={setUserToDelete}
        />
      )}

      {userToDelete && (
        <Modal
          titleId="mod-delete-title"
          title="Delete Account"
          onClose={() => setUserToDelete(null)}
          closeDisabled={isDeletingUser}
        >
          <p>
            Permanently erase <strong>{userToDelete.username}</strong>? This cannot be undone.
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="modal-btn modal-btn--cancel"
              disabled={isDeletingUser}
              onClick={() => setUserToDelete(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="modal-btn modal-btn--danger"
              disabled={isDeletingUser}
              onClick={() => confirmDeleteUser(userToDelete.id)}
            >
              {isDeletingUser ? 'Deleting...' : 'Yes, Delete'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
