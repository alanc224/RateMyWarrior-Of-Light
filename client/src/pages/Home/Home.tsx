import { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { SignedOut, useClerk } from '@clerk/clerk-react';
import WorldSelector from '../../components/WorldSelector/WorldSelector';
import CharacterSearchInput from '../../components/CharacterSearchInput/CharacterSearchInput';
import AccountButtons from '../../components/AccountButtons/AccountButtons';
import FeedbackBanner from '../../components/FeedbackBanner/FeedbackBanner';
import type { CharacterSuggestion } from '../../services/api';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { readHomeState } from '../../types/navigation';
import Logo from '../../assets/homepage/logo.webp';
import LogoSmall from '../../assets/homepage/logo-500.webp';
import Icon1 from '../../assets/homepage/ctp-icon1.webp';
import Icon2 from '../../assets/homepage/ctp-icon2.webp';
import Icon3 from '../../assets/homepage/ctp-icon3.webp';
import './Home.css';
import { buildSearchPath } from '../../utils/searchPath';

function Home() {
  useDocumentTitle();
  const navigate = useNavigate();
  const location = useLocation();
  const [selectedWorld, setSelectedWorld] = useState('');
  const [characterName, setCharacterName] = useState('');
  const [accessNotice, setAccessNotice] = useState<string | null>(null);

  const { openSignUp, openSignIn } = useClerk();

  useEffect(() => {
    const { showLogin, from, accessDenied } = readHomeState(location.state);
    if (!showLogin && !accessDenied) return;

    if (showLogin) {
      openSignIn(from ? { forceRedirectUrl: from } : undefined);
    }
    if (accessDenied) {
      setAccessNotice(accessDenied);
    }
    navigate('/', { replace: true, state: {} });
  }, [location.state, openSignIn, navigate]);

  const handleSearch = () => {
    if (!characterName.trim()) {
      return;
    }
    navigate(buildSearchPath(characterName, selectedWorld));
  };

  const handleSelectSuggestion = (suggestion: CharacterSuggestion) => {
    navigate(`/detailpage/${encodeURIComponent(suggestion.id)}`, { state: suggestion });
  };

  return (
    <>
      <header className="home-header">
        <div className="account-buttons">
          <AccountButtons variant="home" />
        </div>
      </header>

      <main>
        <section className="home-body">
          {accessNotice && (
            <div className="home-notice">
              <FeedbackBanner
                type="error"
                text={accessNotice}
                onDismiss={() => setAccessNotice(null)}
              />
            </div>
          )}
          <img
            className="logo"
            src={Logo}
            srcSet={`${LogoSmall} 500w, ${Logo} 1000w`}
            sizes="(max-width: 768px) 80vw, 580px"
            alt="Rate My Warrior of Light"
            width={1000}
            height={493}
            fetchPriority="high"
          />

          <h1>Search for a Player</h1>

          <div className="search-step">
            <label id="home-world-label" className="search-label" htmlFor="home-world-trigger">
              Select World (optional)
            </label>
            <WorldSelector
              id="home-world-trigger"
              ariaLabelledBy="home-world-label"
              value={selectedWorld}
              onChange={setSelectedWorld}
              placeholder="Any world (optional)"
            />
          </div>

          <div className="search-step">
            <label className="search-label" htmlFor="home-character-input">
              Enter Character Name
            </label>
            <CharacterSearchInput
              id="home-character-input"
              value={characterName}
              onChange={setCharacterName}
              world={selectedWorld}
              onSubmit={handleSearch}
              onSelectSuggestion={handleSelectSuggestion}
              placeholder="Enter character name..."
              inputClassName="character-input"
            />
          </div>

          <button
            type="button"
            className="primary-btn search-button"
            onClick={handleSearch}
            disabled={!characterName.trim()}
          >
            Search Player
          </button>
        </section>

        <section className="home-more-info">
          <h2>
            Rate Players.
            <br />
            Build Community.
            <br />
            Adventure Better.
          </h2>
          <p className="home-more-info__lead">
            Running content in FFXIV is better with great teammates. <br /> Rate your fellow
            Warriors of Light, find reliable players for your next adventure, and help the community
            identify exceptional party members. <br />
            Share your experiences and discover players who'll make your journey through Eorzea
            unforgettable.
          </p>
          <div className="icon-container">
            <div className="icon">
              <img src={Icon1} alt="" width={240} height={240} loading="lazy" decoding="async" />
              <p>Manage and edit your ratings</p>
            </div>
            <div className="icon">
              <img src={Icon2} alt="" width={240} height={240} loading="lazy" decoding="async" />
              <p>Your ratings are always anonymous</p>
            </div>
            <div className="icon">
              <img src={Icon3} alt="" width={240} height={240} loading="lazy" decoding="async" />
              <p>Like or dislike ratings</p>
            </div>
          </div>

          <SignedOut>
            <button type="button" className="primary-btn home-cta-btn" onClick={() => openSignUp()}>
              Sign up now!
            </button>
          </SignedOut>
        </section>
      </main>
    </>
  );
}

export default Home;
