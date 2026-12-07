import { Link, useNavigate } from 'react-router-dom';
import { useAuth, useClerk } from '@clerk/clerk-react';

interface AccountButtonsProps {
  variant: 'header' | 'home';
}

export default function AccountButtons({ variant }: AccountButtonsProps) {
  const navigate = useNavigate();
  const { isLoaded, isSignedIn } = useAuth();
  const { openSignUp, openSignIn, signOut } = useClerk();

  const primaryClass =
    variant === 'header' ? 'header-account-btns header-account-outline' : 'sign-up';
  const secondaryClass = variant === 'header' ? 'header-account-btns' : 'log-in';

  const handleSignOut = () => {
    signOut().then(() => navigate('/'));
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
        <Link to="/profile" className={`${primaryClass} account-btn-enter`}>
          My Profile
        </Link>
        <button
          type="button"
          className={`${secondaryClass} account-btn-enter`}
          onClick={handleSignOut}
        >
          Log Out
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
