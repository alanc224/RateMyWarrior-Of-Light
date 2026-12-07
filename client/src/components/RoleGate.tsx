import React from 'react';
import { Navigate } from 'react-router-dom';
import { useUserRole } from '../hooks/useUserRole';
import type { UserRole } from '../hooks/useUserRole';

interface RoleGateProps {
  children: React.ReactNode;
  allowedRoles: UserRole[];
}

const RoleGate: React.FC<RoleGateProps> = ({ children, allowedRoles }) => {
  const { user, isLoaded, role } = useUserRole();

  if (!isLoaded) return <div className="route-loading">Loading credentials...</div>;

  if (!user) {
    return <Navigate to="/" state={{ showLogin: true }} replace />;
  }

  if (!allowedRoles.includes(role)) {
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
};

export default RoleGate;
