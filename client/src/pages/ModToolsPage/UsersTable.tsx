import type { ModUserAccount } from '../../services/api';
import type { UserRole } from '../../hooks/useUserRole';

interface UsersTableProps {
  users: ModUserAccount[];
  totalCount: number | null;
  page: number;
  pageSize: number;
  loading: boolean;
  loadFailed: boolean;
  searchInput: string;
  currentRole: UserRole;
  currentUserId?: string;
  busyUserIds: Set<string>;
  onSearchInputChange: (value: string) => void;
  onSearchSubmit: () => void;
  onPageChange: (page: number) => void;
  onRetry: () => void;
  onRequestToggleBan: (account: ModUserAccount) => void;
  onChangeRole: (userId: string, currentRole: UserRole) => void;
  onRequestDelete: (account: ModUserAccount) => void;
}

export default function UsersTable({
  users,
  totalCount,
  page,
  pageSize,
  loading,
  loadFailed,
  searchInput,
  currentRole,
  currentUserId,
  busyUserIds,
  onSearchInputChange,
  onSearchSubmit,
  onPageChange,
  onRetry,
  onRequestToggleBan,
  onChangeRole,
  onRequestDelete,
}: UsersTableProps) {
  const isAdmin = currentRole === 'admin';
  const totalPages = Math.max(1, Math.ceil((totalCount ?? users.length) / pageSize));

  return (
    <div className="mod-queue-container">
      <div className="mod-users-header">
        <h3>Registered Users{totalCount !== null ? ` (${totalCount})` : ''}</h3>
        <form
          className="mod-users-search"
          onSubmit={(e) => {
            e.preventDefault();
            onSearchSubmit();
          }}
        >
          <input
            type="search"
            aria-label="Search users"
            placeholder="Search username..."
            value={searchInput}
            onChange={(e) => onSearchInputChange(e.target.value)}
            className="mod-users-search-input"
          />
          <button type="submit" className="btn-mod role-toggle">
            Search
          </button>
        </form>
      </div>

      {loading ? (
        <p className="muted-text mod-loading-text" role="status">
          Loading users...
        </p>
      ) : loadFailed ? (
        <div className="mod-users-error" role="alert">
          <p className="muted-text">Could not load users for this page.</p>
          <button type="button" className="btn-mod role-toggle" onClick={onRetry}>
            Retry
          </button>
        </div>
      ) : users.length === 0 ? (
        <p className="muted-text mod-empty-text">No users found.</p>
      ) : (
        <>
          <table className="mod-table">
            <thead>
              <tr>
                <th>Username</th>
                {isAdmin && <th>Email</th>}
                <th>Role</th>
                <th>Status</th>
                <th>Administrative Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map((account) => {
                const isTargetAdmin = account.role === 'admin';
                const isTargetStaff = account.role === 'mod' || account.role === 'admin';
                const isSelf = account.id === currentUserId;
                const isBusy = busyUserIds.has(account.id);
                const canCurrentRoleBanTarget = isAdmin
                  ? !isTargetAdmin
                  : currentRole === 'mod' && !isTargetStaff;
                const canCurrentRoleDeleteTarget = isAdmin && !isTargetAdmin && !isSelf;

                return (
                  <tr key={account.id}>
                    <td>
                      <strong>{account.username}</strong>
                    </td>
                    {isAdmin && <td>{account.email || 'N/A'}</td>}
                    <td>
                      <span className={`role-badge ${account.role}`}>
                        {(account.role || 'user').toUpperCase()}
                      </span>
                    </td>
                    <td>
                      <span className={`status-tag ${account.status}`}>
                        {(account.status || 'active').toUpperCase()}
                      </span>
                    </td>
                    <td>
                      <div className="mod-actions-group">
                        {isAdmin && !isTargetAdmin && account.status === 'active' && (
                          <button
                            type="button"
                            className="btn-mod role-toggle"
                            disabled={isBusy}
                            onClick={() => onChangeRole(account.id, account.role)}
                          >
                            {account.role === 'mod' ? (
                              <>
                                <span aria-hidden="true">❌ </span>Demote to User
                              </>
                            ) : (
                              <>
                                <span aria-hidden="true">👑 </span>Promote to Mod
                              </>
                            )}
                          </button>
                        )}

                        {canCurrentRoleBanTarget && !isSelf ? (
                          <button
                            type="button"
                            className={`btn-mod ${account.status === 'active' ? 'ban' : 'unban'}`}
                            disabled={isBusy}
                            onClick={() => onRequestToggleBan(account)}
                          >
                            {account.status === 'active' ? 'Ban' : 'Unban'}
                          </button>
                        ) : (
                          <span className="mod-locked-label">
                            {isTargetAdmin ? 'Protected (Admin)' : 'Locked'}
                          </span>
                        )}

                        {canCurrentRoleDeleteTarget && (
                          <button
                            type="button"
                            className="btn-mod delete"
                            disabled={isBusy}
                            onClick={() => onRequestDelete(account)}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {totalPages > 1 && (
            <div className="mod-users-pagination">
              <button
                type="button"
                className="btn-mod role-toggle"
                disabled={page <= 1}
                onClick={() => onPageChange(page - 1)}
              >
                ← Previous
              </button>
              <span className="muted-text mod-page-indicator">
                Page {page} of {totalPages}
              </span>
              <button
                type="button"
                className="btn-mod role-toggle"
                disabled={page >= totalPages}
                onClick={() => onPageChange(page + 1)}
              >
                Next →
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
