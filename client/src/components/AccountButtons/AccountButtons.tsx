import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth, useClerk } from '@clerk/clerk-react';
import { logger } from '../../utils/logger';
import { loadDashboardLayout, loadUserProfilePage, prefetchRoute } from '../../routes/lazyPages';

const prefetchProfileRoute = () => {
  prefetchRoute(loadDashboardLayout);
  prefetchRoute(loadUserProfilePage);
};

interface AccountButtonsProps {
  variant: 'header' | 'home';
}

export default function AccountButtons({ variant }: AccountButtonsProps) {
  const { isLoaded, isSignedIn } = useAuth();
  const { openSignUp, openSignIn, signOut } = useClerk();
  const [signingOut, setSigningOut] = useState(false);

  const primaryClass =
    variant === 'header' ? 'header-account-btns header-account-outline' : 'sign-up';
  const secondaryClass = variant === 'header' ? 'header-account-btns' : 'log-in';

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await signOut({ redirectUrl: '/' });
    } catch (error) {
      logger.error('Sign out failed:', error);
    } finally {
      setSigningOut(false);
    }
  };

  // Reserve exact button dimensions while Clerk initializes so the navbar never jumps
  if (!isLoaded) {
    return (
      <>
        <span
          className={`account-btn-skeleton account-btn-skeleton--primary account-btn-skeleton--${variant}`}
          aria-hidden="true"
        />
        <span
          className={`account-btn-skeleton account-btn-skeleton--secondary account-btn-skeleton--${variant}`}
          aria-hidden="true"
        />
      </>
    );
  }

  if (isSignedIn) {
    return (
      <>
        <Link
          to="/profile"
          className={`${primaryClass} account-btn-enter`}
          onMouseEnter={prefetchProfileRoute}
          onFocus={prefetchProfileRoute}
        >
          My Profile
        </Link>
        <button
          type="button"
          className={`${secondaryClass} account-btn-enter`}
          onClick={handleSignOut}
          disabled={signingOut}
        >
          {signingOut ? 'Logging Out...' : 'Log Out'}
        </button>
      </>
    );
  }

  return (
    <>
      <button
        type="button"
        className={`${primaryClass} account-btn-enter`}
        onClick={() => openSignUp()}
      >
        Sign Up
      </button>
      <button
        type="button"
        className={`${secondaryClass} account-btn-enter`}
        onClick={() => openSignIn()}
      >
        Log In
      </button>
    </>
  );
}
