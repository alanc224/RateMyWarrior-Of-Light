import { useUser } from '@clerk/clerk-react';

export type UserRole = 'user' | 'mod' | 'admin';

export function useUserRole() {
  const { user, isLoaded, isSignedIn } = useUser();
  const rawRole = user?.publicMetadata?.role;
  const role: UserRole = rawRole === 'admin' || rawRole === 'mod' ? rawRole : 'user';

  return {
    role,
    isAdmin: role === 'admin',
    isStaff: role === 'mod' || role === 'admin',
    user,
    isLoaded,
    isSignedIn,
  };
}
