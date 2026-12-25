import { useState, useEffect, useCallback, useRef } from 'react';
import Modal from '../../components/Modal/Modal';
import FeedbackBanner from '../../components/FeedbackBanner/FeedbackBanner';
import ReportsTable from './ReportsTable';
import UsersTable from './UsersTable';
import {
  fetchModReports,
  processModReport,
  fetchModUsers,
  setUserBanned,
  changeUserRole,
  deleteModUser,
} from '../../services/api';
import type { ModReport, ModUserAccount } from '../../services/api';
import { isAbortError } from '../../services/http';
import { useUserRole } from '../../hooks/useUserRole';
import type { UserRole } from '../../hooks/useUserRole';
import { useApiToken } from '../../hooks/useApiToken';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { logger } from '../../utils/logger';
import './ModToolsPage.css';

const USERS_PAGE_SIZE = 50;

type ModTab = 'reports' | 'users';

export default function ModToolsPage() {
  useDocumentTitle('Moderator Tools');

  const { user: currentUser, role: currentRole } = useUserRole();
  const { getApiToken, requireApiToken } = useApiToken();

  const [activeTab, setActiveTab] = useState<ModTab>('reports');
  const reportsTabRef = useRef<HTMLButtonElement>(null);
  const usersTabRef = useRef<HTMLButtonElement>(null);

  const [reports, setReports] = useState<ModReport[]>([]);
  const [totalReports, setTotalReports] = useState<number | null>(null);
  const [reportsLoading, setReportsLoading] = useState(true);

  const [users, setUsers] = useState<ModUserAccount[]>([]);
  const [totalUsers, setTotalUsers] = useState<number | null>(null);
  const [usersPage, setUsersPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [usersRefreshNonce, setUsersRefreshNonce] = useState(0);
  const [usersLoading, setUsersLoading] = useState(false);
  const [usersLoadFailed, setUsersLoadFailed] = useState(false);
  const loadedUsersKeyRef = useRef<string | null>(null);

  const [actionError, setActionError] = useState<string | null>(null);
  const [userToDelete, setUserToDelete] = useState<ModUserAccount | null>(null);
  const [isDeletingUser, setIsDeletingUser] = useState(false);
  const [userToToggleBan, setUserToToggleBan] = useState<ModUserAccount | null>(null);
  const [busyUserIds, setBusyUserIds] = useState<Set<string>>(() => new Set());
  const [busyReportIds, setBusyReportIds] = useState<Set<string>>(() => new Set());

  const currentUsersKey = `${appliedSearch}|${usersPage}|${usersRefreshNonce}`;

  // Load pending reports immediately on mount
  useEffect(() => {
    const controller = new AbortController();

    async function loadReports() {
      try {
        const token = await getApiToken();
        if (controller.signal.aborted) return;
        if (!token) {
          setActionError('Your session expired. Please sign in again.');
          return;
        }

        const data = await fetchModReports(token, controller.signal);
        if (!controller.signal.aborted) {
          setReports(data.reports);
          setTotalReports(data.totalCount);
        }
      } catch (err) {
        if (!isAbortError(err) && !controller.signal.aborted) {
          logger.error('Failed to load reports:', err);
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

  // Lazy-load paginated users only when Users tab is active, caching across tab switches
  useEffect(() => {
    if (activeTab !== 'users') return;
    if (loadedUsersKeyRef.current === currentUsersKey) return;

    const controller = new AbortController();
    async function loadUsers() {
      setUsersLoading(true);
      setUsersLoadFailed(false);
      try {
        const token = await getApiToken();
        if (controller.signal.aborted) return;
        if (!token) {
          setUsersLoadFailed(true);
          setActionError('Your session expired. Please sign in again.');
          return;
        }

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
          loadedUsersKeyRef.current = currentUsersKey;
        }
      } catch (err) {
        if (!isAbortError(err) && !controller.signal.aborted) {
          logger.error('Failed to load users:', err);
          setUsersLoadFailed(true);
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
  }, [activeTab, appliedSearch, usersPage, usersRefreshNonce, currentUsersKey, getApiToken]);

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

  const confirmToggleBan = async (account: ModUserAccount) => {
    if (busyUserIds.has(account.id)) return;
    const nextBanned = account.status === 'active';
    setActionError(null);
    setUserBusy(account.id, true);
    try {
      const token = await requireApiToken();
      const data = await setUserBanned(account.id, nextBanned, token);
      setUsers((prev) =>
        prev.map((u) => (u.id === account.id ? { ...u, status: data.status } : u))
      );
      setUserToToggleBan(null);
    } catch (err) {
      logger.error('Ban action failed:', err);
      setActionError(err instanceof Error ? err.message : 'Failed to change account status.');
    } finally {
      setUserBusy(account.id, false);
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
      logger.error('Role change failed:', err);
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

      const remainingOnPage = users.filter((u) => u.id !== userId);
      setUsers(remainingOnPage);
      setTotalUsers((prev) => (prev !== null ? Math.max(0, prev - 1) : prev));

      // Refetch the current page (or step back if the last row on page > 1 was removed) so the page refills
      loadedUsersKeyRef.current = null;
      if (remainingOnPage.length === 0 && usersPage > 1) {
        setUsersPage((prev) => Math.max(1, prev - 1));
      }
      setUsersRefreshNonce((n) => n + 1);

      // Best-effort refresh of reports tied to the deleted user's reviews (never mask delete success)
      try {
        const freshReports = await fetchModReports(token);
        setReports(freshReports.reports);
        setTotalReports(freshReports.totalCount);
      } catch (refreshErr) {
        logger.warn('Could not refresh reports after user deletion:', refreshErr);
      }
    } catch (err) {
      logger.error('Account deletion failed:', err);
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
      // Both "keep" and "delete" resolve every open report pointing at this review
      const removedCount = Math.max(
        1,
        reports.filter((r) => r.reviewId === report.reviewId).length
      );
      setReports((prev) => prev.filter((r) => r.reviewId !== report.reviewId));
      setTotalReports((prev) => (prev !== null ? Math.max(0, prev - removedCount) : prev));
    } catch (err) {
      logger.error('Report action failed:', err);
      setActionError(err instanceof Error ? err.message : 'Failed to process report.');
    } finally {
      setReportBusy(report._id, false);
    }
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    let next: ModTab | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      next = activeTab === 'reports' ? 'users' : 'reports';
    } else if (event.key === 'Home') {
      next = 'reports';
    } else if (event.key === 'End') {
      next = 'users';
    }
    if (!next) return;
    event.preventDefault();
    setActiveTab(next);
    (next === 'reports' ? reportsTabRef : usersTabRef).current?.focus();
  };

  // Show loading before the initial Users effect paints so "No users found." never flashes
  const isUsersLoading =
    usersLoading ||
    (activeTab === 'users' && loadedUsersKeyRef.current !== currentUsersKey && !usersLoadFailed);
  const isBanBusy = userToToggleBan ? busyUserIds.has(userToToggleBan.id) : false;

  return (
    <div className="page-content">
      <h1>Moderation Action Center</h1>
      <p className="muted-text">
        Logged in as: <strong className="role-highlight">{currentRole.toUpperCase()}</strong>
      </p>

      {actionError && (
        <FeedbackBanner type="error" text={actionError} onDismiss={() => setActionError(null)} />
      )}

      <div className="mod-tabs" role="tablist" aria-label="Moderation sections">
        <button
          ref={reportsTabRef}
          id="mod-tab-reports"
          type="button"
          role="tab"
          aria-selected={activeTab === 'reports'}
          aria-controls="mod-panel-reports"
          tabIndex={activeTab === 'reports' ? 0 : -1}
          className={`tab-btn ${activeTab === 'reports' ? 'active' : ''}`}
          onClick={() => setActiveTab('reports')}
          onKeyDown={handleTabKeyDown}
        >
          Pending Reports{totalReports !== null ? ` (${totalReports})` : ''}
        </button>
        <button
          ref={usersTabRef}
          id="mod-tab-users"
          type="button"
          role="tab"
          aria-selected={activeTab === 'users'}
          aria-controls="mod-panel-users"
          tabIndex={activeTab === 'users' ? 0 : -1}
          className={`tab-btn ${activeTab === 'users' ? 'active' : ''}`}
          onClick={() => setActiveTab('users')}
          onKeyDown={handleTabKeyDown}
        >
          User Account Directory{totalUsers !== null ? ` (${totalUsers})` : ''}
        </button>
      </div>

      {activeTab === 'reports' && (
        <div id="mod-panel-reports" role="tabpanel" aria-labelledby="mod-tab-reports">
          {reportsLoading ? (
            <p className="muted-text mod-loading-text" role="status">
              Loading reports...
            </p>
          ) : (
            <ReportsTable
              reports={reports}
              busyReportIds={busyReportIds}
              onAction={handleReportAction}
            />
          )}
        </div>
      )}

      {activeTab === 'users' && (
        <div id="mod-panel-users" role="tabpanel" aria-labelledby="mod-tab-users">
          <UsersTable
            users={users}
            totalCount={totalUsers ?? users.length}
            page={usersPage}
            pageSize={USERS_PAGE_SIZE}
            loading={isUsersLoading}
            searchInput={searchInput}
            currentRole={currentRole}
            currentUserId={currentUser?.id}
            busyUserIds={busyUserIds}
            onSearchInputChange={setSearchInput}
            onSearchSubmit={() => {
              loadedUsersKeyRef.current = null;
              setUsersPage(1);
              setAppliedSearch(searchInput.trim());
              setUsersRefreshNonce((n) => n + 1);
            }}
            onPageChange={setUsersPage}
            onRequestToggleBan={setUserToToggleBan}
            onChangeRole={handleChangeRole}
            onRequestDelete={setUserToDelete}
          />
        </div>
      )}

      {userToToggleBan && (
        <Modal
          titleId="mod-ban-title"
          title={userToToggleBan.status === 'active' ? 'Ban Account' : 'Unban Account'}
          onClose={() => setUserToToggleBan(null)}
          closeDisabled={isBanBusy}
        >
          <p>
            {userToToggleBan.status === 'active' ? (
              <>
                Suspend <strong>{userToToggleBan.username}</strong>? They will be unable to post,
                vote, or report reviews until unbanned.
              </>
            ) : (
              <>
                Restore access for <strong>{userToToggleBan.username}</strong>?
              </>
            )}
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="modal-btn modal-btn--cancel"
              disabled={isBanBusy}
              onClick={() => setUserToToggleBan(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className={`modal-btn ${userToToggleBan.status === 'active' ? 'modal-btn--danger' : 'modal-btn--confirm'}`}
              disabled={isBanBusy}
              onClick={() => confirmToggleBan(userToToggleBan)}
            >
              {isBanBusy
                ? 'Updating...'
                : userToToggleBan.status === 'active'
                  ? 'Yes, Ban'
                  : 'Yes, Unban'}
            </button>
          </div>
        </Modal>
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
