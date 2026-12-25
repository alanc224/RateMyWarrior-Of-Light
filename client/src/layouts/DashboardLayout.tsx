import React from 'react';
import { NavLink, Navigate, useLocation } from 'react-router-dom';
import { useUserRole } from '../hooks/useUserRole';
import './DashboardLayout.css';

const DashboardLayout: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const location = useLocation();
  const { user, isLoaded, isSignedIn, role, isStaff, isAdmin } = useUserRole();

  if (!isLoaded) {
    return (
      <div className="dashboard-loading" role="status">
        Loading profile...
      </div>
    );
  }

  if (!isSignedIn) {
    const from = `${location.pathname}${location.search}`;
    return <Navigate to="/" state={{ showLogin: true, from }} replace />;
  }

  return (
    <div className="dashboard-page-wrapper">
      <div className="dashboard-main-area">
        <aside className="dashboard-sidebar">
          <div className="profile-brief">
            <p className="profile-brief__name">{user?.username || 'Warrior of Light'}</p>
            <span className={`role-badge ${role}`}>{role.toUpperCase()}</span>
          </div>

          <nav className="sidebar-nav" aria-label="Dashboard navigation">
            <NavLink to="/profile">My Profile</NavLink>
            {isStaff && <NavLink to="/mod-panel">Moderator Tools</NavLink>}
            {isAdmin && <NavLink to="/admin-panel">Admin Dashboard</NavLink>}
          </nav>
        </aside>

        <main className="dashboard-content">{children}</main>
      </div>
    </div>
  );
};

export default DashboardLayout;
