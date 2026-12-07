import React from 'react';
import { Link, Navigate } from 'react-router-dom';
import { useUserRole } from '../hooks/useUserRole';
import './DashboardLayout.css';

const DashboardLayout: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, isLoaded, isSignedIn, role, isStaff, isAdmin } = useUserRole();

  if (!isLoaded) {
    return <div className="dashboard-loading">Loading profile...</div>;
  }

  if (!isSignedIn) {
    return <Navigate to="/" state={{ showLogin: true }} replace />;
  }

  return (
    <div className="dashboard-page-wrapper">
      <div className="dashboard-main-area">
        <aside className="dashboard-sidebar">
          <div className="profile-brief">
            <h3>{user?.username || 'Warrior of Light'}</h3>
            <span className={`role-badge ${role}`}>{role.toUpperCase()}</span>
          </div>

          <nav className="sidebar-nav" aria-label="Dashboard navigation">
            <Link to="/profile">My Profile</Link>
            {isStaff && <Link to="/mod-panel">Moderator Tools</Link>}
            {isAdmin && <Link to="/admin-panel">Admin Dashboard</Link>}
          </nav>
        </aside>

        <main className="dashboard-content">{children}</main>
      </div>
    </div>
  );
};

export default DashboardLayout;
