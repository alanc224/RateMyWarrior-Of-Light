import { Link, useNavigate } from 'react-router-dom';
import { SignedIn, SignedOut, useClerk } from '@clerk/clerk-react';

interface AccountButtonsProps {
  variant: 'header' | 'home';
}

export default function AccountButtons({ variant }: AccountButtonsProps) {
  const navigate = useNavigate();
  const { openSignUp, openSignIn, signOut } = useClerk();

  const primaryClass =
    variant === 'header' ? 'header-account-btns header-account-outline' : 'sign-up';
  const secondaryClass = variant === 'header' ? 'header-account-btns' : 'log-in';

  const handleSignOut = () => {
    signOut().then(() => navigate('/'));
  };

  return (
    <>
      <SignedOut>
        <button type="button" className={primaryClass} onClick={() => openSignUp()}>
          Sign Up
        </button>
        <button type="button" className={secondaryClass} onClick={() => openSignIn()}>
          Log In
        </button>
      </SignedOut>

      <SignedIn>
        <Link to="/profile" className={primaryClass}>
          My Profile
        </Link>
        <button type="button" className={secondaryClass} onClick={handleSignOut}>
          Log Out
        </button>
      </SignedIn>
    </>
  );
}
