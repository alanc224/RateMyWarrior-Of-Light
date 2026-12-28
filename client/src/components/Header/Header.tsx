import { useNavigate, Link } from 'react-router-dom';
import { useState, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Logo from '../../assets/homepage/logo-nav.webp';
import './Header.css';
import WorldSelector from '../WorldSelector/WorldSelector';
import CharacterSearchInput from '../CharacterSearchInput/CharacterSearchInput';
import AccountButtons from '../AccountButtons/AccountButtons';
import { lookupCharacterById } from '../../services/api';
import type { CharacterSuggestion } from '../../services/api';
import { isAbortError } from '../../services/http';
import { parseCharacterIdInput } from '../../utils/character';
import { getSavedWorld, saveSelectedWorld, subscribeSelectedWorld } from '../../utils/worldStorage';
import { queryKeys } from '../../queryClient';
import { buildSearchPath } from '../../utils/searchPath';

const Header = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchMode, setSearchMode] = useState<'name' | 'id'>('name');
  const [searchName, setSearchName] = useState('');
  const [searchId, setSearchId] = useState('');
  const [searchWorld, setSearchWorld] = useState<string>(() => getSavedWorld());
  const [idError, setIdError] = useState<string | null>(null);
  const [isLookingUpId, setIsLookingUpId] = useState(false);
  const [isMobileSearchActive, setIsMobileSearchActive] = useState(false);
  const mobileTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreMobileFocusRef = useRef(false);
  const idLookupControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return subscribeSelectedWorld(setSearchWorld);
  }, []);

  useEffect(() => {
    return () => {
      idLookupControllerRef.current?.abort();
    };
  }, []);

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

  const switchSearchMode = (mode: 'name' | 'id') => {
    idLookupControllerRef.current?.abort();
    idLookupControllerRef.current = null;
    setIsLookingUpId(false);
    setIdError(null);
    setSearchMode(mode);
  };

  const isSearchDisabled =
    searchMode === 'name'
      ? !searchWorld.trim() || !searchName.trim()
      : !searchId.trim() || isLookingUpId;

  const handleIdSearch = async () => {
    const parsedId = parseCharacterIdInput(searchId);
    if (!parsedId) {
      setIdError('Enter a valid numeric Lodestone Character ID.');
      return;
    }

    idLookupControllerRef.current?.abort();
    const controller = new AbortController();
    idLookupControllerRef.current = controller;
    setIdError(null);
    setIsLookingUpId(true);

    try {
      const found = await lookupCharacterById(parsedId, controller.signal);
      if (controller.signal.aborted) return;
      if (!found) {
        setIdError('Player not found.');
        return;
      }
      queryClient.setQueryData(queryKeys.character(found.id), found);
      setSearchId('');
      setIdError(null);
      setIsMobileSearchActive(false);
      navigate(`/detailpage/${encodeURIComponent(found.id)}`, { state: found });
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) return;
      setIdError(
        error instanceof Error
          ? error.message
          : 'Could not look up this player right now. Please try again.'
      );
    } finally {
      if (idLookupControllerRef.current === controller) {
        idLookupControllerRef.current = null;
        setIsLookingUpId(false);
      }
    }
  };

  const handleSearch = () => {
    if (searchMode === 'id') {
      if (!isSearchDisabled) {
        void handleIdSearch();
      }
      return;
    }
    if (!searchName.trim()) {
      return;
    }
    if (!searchWorld.trim()) {
      setIdError('Please select a world before searching.');
      return;
    }
    setIdError(null);
    navigate(buildSearchPath(searchName, searchWorld));
    setIsMobileSearchActive(false);
  };

  const handleSelectSuggestion = (suggestion: CharacterSuggestion) => {
    setSearchName('');
    setIsMobileSearchActive(false);
    navigate(`/detailpage/${encodeURIComponent(suggestion.id)}`, { state: suggestion });
  };

  const modeToggle = (
    <div className="header-mode-toggle" role="group" aria-label="Search mode">
      <button
        type="button"
        className={`header-mode-toggle__btn ${searchMode === 'name' ? 'header-mode-toggle__btn--active' : ''}`}
        aria-pressed={searchMode === 'name'}
        onClick={() => switchSearchMode('name')}
      >
        Name
      </button>
      <button
        type="button"
        className={`header-mode-toggle__btn ${searchMode === 'id' ? 'header-mode-toggle__btn--active' : ''}`}
        aria-pressed={searchMode === 'id'}
        onClick={() => switchSearchMode('id')}
      >
        ID
      </button>
    </div>
  );

  const searchInput = (focusOnMount = false) =>
    searchMode === 'name' ? (
      <CharacterSearchInput
        value={searchName}
        onChange={setSearchName}
        world={searchWorld}
        disabled={!searchWorld.trim()}
        onSubmit={handleSearch}
        onSelectSuggestion={handleSelectSuggestion}
        placeholder={searchWorld.trim() ? 'Character name...' : 'Select a world first...'}
        ariaLabel="Character name"
        wrapperClassName="header-search-field"
        inputClassName="header-input"
        focusOnMount={focusOnMount}
      />
    ) : (
      <div className="header-search-field">
        <input
          type="search"
          inputMode="numeric"
          enterKeyHint="search"
          autoComplete="off"
          maxLength={12}
          aria-label="Lodestone Character ID"
          placeholder="Character ID..."
          className="header-input"
          value={searchId}
          onChange={(e) => {
            setSearchId(e.target.value);
            if (idError) setIdError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              handleSearch();
            }
          }}
        />
      </div>
    );

  const worldPicker = (
    <WorldSelector
      ariaLabel="Select world"
      value={searchWorld}
      onChange={(world) => {
        setSearchWorld(world);
        saveSelectedWorld(world);
        if (idError) setIdError(null);
      }}
      placeholder="Select world..."
    />
  );

  const searchButton = (
    <button
      type="button"
      className="header-search-btn"
      onClick={handleSearch}
      disabled={isSearchDisabled}
    >
      {searchMode === 'id' ? (isLookingUpId ? 'Searching...' : 'Find') : 'Search'}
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
            {modeToggle}
            {searchMode === 'name' && worldPicker}
            {searchInput()}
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
            {modeToggle}
            {searchMode === 'name' && worldPicker}
            <button
              type="button"
              aria-label="Close search"
              className="header-close-search-btn"
              onClick={() => {
                restoreMobileFocusRef.current = true;
                setIdError(null);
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

      {idError && (
        <div className="header-search-error" role="alert">
          <span>{idError}</span>
          <button
            type="button"
            className="header-search-error__close"
            aria-label="Dismiss error"
            onClick={() => setIdError(null)}
          >
            ✕
          </button>
        </div>
      )}
    </header>
  );
};

export default Header;
