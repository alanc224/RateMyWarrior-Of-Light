import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { ClerkProvider } from '@clerk/clerk-react';

interface ClerkWithRouterProps {
  publishableKey: string;
  children: ReactNode;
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
    >
      {children}
    </ClerkProvider>
  );
}
