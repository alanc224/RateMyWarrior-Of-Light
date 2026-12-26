import { useNavigate, Link } from 'react-router-dom';
import { useState, useEffect, useRef } from 'react';
import Logo from '../../assets/homepage/logo-nav.webp';
import './Header.css';
import WorldSelector from '../WorldSelector/WorldSelector';
import CharacterSearchInput from '../CharacterSearchInput/CharacterSearchInput';
import AccountButtons from '../AccountButtons/AccountButtons';
import type { CharacterSuggestion } from '../../services/api';
import { buildSearchPath } from '../../utils/searchPath';

const Header = () => {
  const navigate = useNavigate();
  const [searchName, setSearchName] = useState('');
  const [searchWorld, setSearchWorld] = useState('');
  const [isMobileSearchActive, setIsMobileSearchActive] = useState(false);
  const mobileTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreMobileFocusRef = useRef(false);

  // Close mobile search bar if viewport widens past the mobile breakpoint while open
  useEffect(() => {
    if (!isMobileSearchActive) return;

    const handleResize = () => {
      if (window.innerWidth > 768) {
        restoreMobileFocusRef.current = false;
        setIsMobileSearchActive(false);
      }
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [isMobileSearchActive]);

  // Restore focus to the mobile search trigger button after closing the mobile search bar
  useEffect(() => {
    if (!isMobileSearchActive && restoreMobileFocusRef.current) {
      restoreMobileFocusRef.current = false;
      mobileTriggerRef.current?.focus();
    }
  }, [isMobileSearchActive]);

  // The world is optional; searching without one covers every world
  const isSearchDisabled = !searchName.trim();

  const handleSearch = () => {
    if (!isSearchDisabled) {
      navigate(buildSearchPath(searchName, searchWorld));
      setIsMobileSearchActive(false);
    }
  };

  const handleSelectSuggestion = (suggestion: CharacterSuggestion) => {
    setSearchName('');
    setIsMobileSearchActive(false);
    navigate(`/detailpage/${encodeURIComponent(suggestion.id)}`, { state: suggestion });
  };

  const searchInput = (focusOnMount = false) => (
    <CharacterSearchInput
      value={searchName}
      onChange={setSearchName}
      world={searchWorld}
      onSubmit={handleSearch}
      onSelectSuggestion={handleSelectSuggestion}
      placeholder="Character name..."
      ariaLabel="Character name"
      wrapperClassName="header-search-field"
      inputClassName="header-input"
      focusOnMount={focusOnMount}
    />
  );

  const worldPicker = (
    <WorldSelector
      ariaLabel="Select world"
      value={searchWorld}
      onChange={setSearchWorld}
      placeholder="Any world (optional)"
    />
  );

  const searchButton = (
    <button
      type="button"
      className="header-search-btn"
      onClick={handleSearch}
      disabled={isSearchDisabled}
    >
      Search
    </button>
  );

  return (
    <header className={`header ${isMobileSearchActive ? 'mobile-search-mode' : ''}`}>
      <Link to="/" className="header-logo-link" aria-label="Rate My Warrior of Light Home">
        <img
          className="header-img"
          src={Logo}
          alt="Rate My Warrior of Light"
          width={240}
          height={118}
        />
      </Link>

      {!isMobileSearchActive ? (
        <>
          <div className="header-search-container desktop-only" role="search">
            {searchInput()}
            {worldPicker}
            {searchButton}
          </div>

          <button
            ref={mobileTriggerRef}
            type="button"
            aria-label="Open search"
            className="header-mobile-trigger-btn"
            onClick={() => setIsMobileSearchActive(true)}
          >
            <span aria-hidden="true">🔍</span>
          </button>
        </>
      ) : (
        <div className="mobile-search-wrapper" role="search">
          <div className="mobile-search-top-row">
            {worldPicker}
            <button
              type="button"
              aria-label="Close search"
              className="header-close-search-btn"
              onClick={() => {
                restoreMobileFocusRef.current = true;
                setIsMobileSearchActive(false);
              }}
            >
              <span aria-hidden="true">✕</span>
            </button>
          </div>

          <div className="mobile-search-bottom-row">
            {searchInput(true)}
            {searchButton}
          </div>
        </div>
      )}

      <div className="header-buttons-wrapper">
        <div className="header-buttons-container">
          <AccountButtons variant="header" />
        </div>
      </div>
    </header>
  );
};

export default Header;
