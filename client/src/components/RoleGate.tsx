import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useUserRole } from '../hooks/useUserRole';
import type { UserRole } from '../hooks/useUserRole';

interface RoleGateProps {
  children: React.ReactNode;
  allowedRoles: UserRole[];
}

const RoleGate: React.FC<RoleGateProps> = ({ children, allowedRoles }) => {
  const location = useLocation();
  const { user, isLoaded, role } = useUserRole();

  if (!isLoaded) {
    return (
      <div className="route-loading" role="status">
        Loading credentials...
      </div>
    );
  }

  if (!user) {
    const from = `${location.pathname}${location.search}`;
    return <Navigate to="/" state={{ showLogin: true, from }} replace />;
  }

  if (!allowedRoles.includes(role)) {
    return (
      <Navigate
        to="/"
        state={{ accessDenied: 'You do not have permission to view that page.' }}
        replace
      />
    );
  }

  return <>{children}</>;
};

export default RoleGate;
