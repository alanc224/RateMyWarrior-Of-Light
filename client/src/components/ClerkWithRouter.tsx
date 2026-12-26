import { useEffect, useRef, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { ClerkProvider, useAuth } from '@clerk/clerk-react';
import { useQueryClient } from '@tanstack/react-query';

interface ClerkWithRouterProps {
  publishableKey: string;
  children: ReactNode;
}

/**
 * Keeps TanStack Query's auth-sensitive caches isolated across sign-out, sign-in, and
 * account switches so a subsequent user on a shared browser can never observe another user's
 * cached profile reviews, admin statistics, or review ownership/vote flags.
 */
function AuthQuerySync() {
  const { isLoaded, userId } = useAuth();
  const queryClient = useQueryClient();
  const prevUserIdRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (!isLoaded) return;
    const current = userId ?? null;
    if (prevUserIdRef.current !== undefined && prevUserIdRef.current !== current) {
      const currentScope = current ?? 'anon';
      queryClient.removeQueries({
        queryKey: ['userReviews'],
        predicate: (query) => !current || query.queryKey[1] !== current,
      });
      queryClient.removeQueries({
        queryKey: ['adminStats'],
        predicate: (query) => !current || query.queryKey[1] !== current,
      });
      queryClient.removeQueries({
        queryKey: ['reviews'],
        predicate: (query) => query.queryKey[2] !== currentScope,
      });
      void queryClient.invalidateQueries({ queryKey: ['reviews'] });
    }
    prevUserIdRef.current = current;
  }, [isLoaded, userId, queryClient]);

  return null;
}

// Lets Clerk navigate with React Router instead of full page reloads
export default function ClerkWithRouter({ publishableKey, children }: ClerkWithRouterProps) {
  const navigate = useNavigate();

  return (
    <ClerkProvider
      publishableKey={publishableKey}
      routerPush={(to) => navigate(to)}
      routerReplace={(to) => navigate(to, { replace: true })}
      afterSignOutUrl="/"
      telemetry={false}
    >
      <AuthQuerySync />
      {children}
    </ClerkProvider>
  );
}
