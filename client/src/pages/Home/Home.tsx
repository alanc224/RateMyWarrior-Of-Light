import { useState, useEffect, useRef } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { SignedOut, useClerk } from '@clerk/clerk-react';
import WorldSelector from '../../components/WorldSelector/WorldSelector';
import CharacterSearchInput from '../../components/CharacterSearchInput/CharacterSearchInput';
import AccountButtons from '../../components/AccountButtons/AccountButtons';
import FeedbackBanner from '../../components/FeedbackBanner/FeedbackBanner';
import { fetchRecentPlayers, lookupCharacterById } from '../../services/api';
import type { CharacterSuggestion, RecentPlayer } from '../../services/api';
import { isAbortError } from '../../services/http';
import { parseCharacterIdInput } from '../../utils/character';
import { formatDate } from '../../utils/date';
import { getSavedWorld, saveSelectedWorld, subscribeSelectedWorld } from '../../utils/worldStorage';
import { loadDetailedPage, prefetchRoute } from '../../routes/lazyPages';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { queryKeys } from '../../queryClient';
import { readHomeState } from '../../types/navigation';
import Logo from '../../assets/homepage/logo.webp';
import LogoSmall from '../../assets/homepage/logo-500.webp';
import Icon1 from '../../assets/homepage/ctp-icon1.webp';
import Icon2 from '../../assets/homepage/ctp-icon2.webp';
import Icon3 from '../../assets/homepage/ctp-icon3.webp';
import './Home.css';
import { buildSearchPath } from '../../utils/searchPath';

const prefetchDetailedPage = () => prefetchRoute(loadDetailedPage);

function Home() {
  useDocumentTitle();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [searchMode, setSearchMode] = useState<'name' | 'id'>('name');
  const [selectedWorld, setSelectedWorld] = useState<string>(() => getSavedWorld());
  const [characterName, setCharacterName] = useState('');
  const [nameSearchError, setNameSearchError] = useState<string | null>(null);
  const [characterIdInput, setCharacterIdInput] = useState('');
  const [idLookupError, setIdLookupError] = useState<string | null>(null);
  const [isLookingUpId, setIsLookingUpId] = useState(false);
  const [accessNotice, setAccessNotice] = useState<string | null>(null);
  const [failedRecentPortraits, setFailedRecentPortraits] = useState<Set<string>>(() => new Set());
  const idLookupControllerRef = useRef<AbortController | null>(null);

  const { openSignUp, openSignIn } = useClerk();

  const recentPlayersQuery = useQuery<RecentPlayer[]>({
    queryKey: queryKeys.recentPlayers(),
    staleTime: 2 * 60 * 1000,
    queryFn: ({ signal }) => fetchRecentPlayers(signal),
  });
  const recentPlayers = recentPlayersQuery.data ?? [];

  useEffect(() => {
    return subscribeSelectedWorld(setSelectedWorld);
  }, []);

  useEffect(() => {
    return () => {
      idLookupControllerRef.current?.abort();
    };
  }, []);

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

  const switchSearchMode = (mode: 'name' | 'id') => {
    idLookupControllerRef.current?.abort();
    idLookupControllerRef.current = null;
    setIsLookingUpId(false);
    setIdLookupError(null);
    setNameSearchError(null);
    setSearchMode(mode);
  };

  const handleSearch = () => {
    if (!characterName.trim()) {
      return;
    }
    if (!selectedWorld.trim()) {
      setNameSearchError('Please select a world before searching.');
      return;
    }
    setNameSearchError(null);
    navigate(buildSearchPath(characterName, selectedWorld));
  };

  const handleIdSearch = async () => {
    const parsedId = parseCharacterIdInput(characterIdInput);
    if (!parsedId) {
      setIdLookupError('Please enter a valid numeric Lodestone Character ID.');
      return;
    }

    idLookupControllerRef.current?.abort();
    const controller = new AbortController();
    idLookupControllerRef.current = controller;
    setIdLookupError(null);
    setIsLookingUpId(true);

    try {
      const found = await lookupCharacterById(parsedId, controller.signal);
      if (controller.signal.aborted) return;
      if (!found) {
        setIdLookupError('Player not found.');
        return;
      }
      queryClient.setQueryData(queryKeys.character(found.id), found);
      navigate(`/detailpage/${encodeURIComponent(found.id)}`, { state: found });
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) return;
      setIdLookupError(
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

          <div className="search-mode-toggle" role="group" aria-label="Search mode">
            <button
              type="button"
              className={`search-mode-toggle__btn ${searchMode === 'name' ? 'search-mode-toggle__btn--active' : ''}`}
              aria-pressed={searchMode === 'name'}
              onClick={() => switchSearchMode('name')}
            >
              Search by Name
            </button>
            <button
              type="button"
              className={`search-mode-toggle__btn ${searchMode === 'id' ? 'search-mode-toggle__btn--active' : ''}`}
              aria-pressed={searchMode === 'id'}
              onClick={() => switchSearchMode('id')}
            >
              Search by ID
            </button>
          </div>

          {searchMode === 'name' ? (
            <>
              <div className="search-step">
                <span id="home-world-label" className="search-label">
                  Select World <span className="search-label__required">(Required)</span>
                </span>
                <WorldSelector
                  id="home-world-trigger"
                  ariaLabelledBy="home-world-label"
                  value={selectedWorld}
                  onChange={(world) => {
                    setSelectedWorld(world);
                    saveSelectedWorld(world);
                    if (nameSearchError) setNameSearchError(null);
                  }}
                  placeholder="Select a world..."
                />
              </div>

              <div className="search-step">
                <label className="search-label" htmlFor="home-character-input">
                  Enter Character Name
                </label>
                <CharacterSearchInput
                  id="home-character-input"
                  value={characterName}
                  onChange={(val) => {
                    setCharacterName(val);
                    if (nameSearchError) setNameSearchError(null);
                  }}
                  world={selectedWorld}
                  disabled={!selectedWorld.trim()}
                  onSubmit={handleSearch}
                  onSelectSuggestion={handleSelectSuggestion}
                  placeholder={
                    selectedWorld.trim() ? 'Enter character name...' : 'Select a world first...'
                  }
                  inputClassName="character-input"
                />
                {nameSearchError && (
                  <p className="search-id-error" role="alert">
                    {nameSearchError}
                  </p>
                )}
              </div>

              <button
                type="button"
                className="primary-btn search-button"
                onClick={handleSearch}
                disabled={!selectedWorld.trim() || !characterName.trim()}
              >
                Search Player
              </button>
            </>
          ) : (
            <>
              <div className="search-step">
                <label className="search-label" htmlFor="home-character-id-input">
                  Enter Lodestone Character ID
                </label>
                <input
                  id="home-character-id-input"
                  type="search"
                  inputMode="numeric"
                  enterKeyHint="search"
                  autoComplete="off"
                  maxLength={12}
                  className="character-input"
                  placeholder="Enter character ID (e.g. 8165427)..."
                  value={characterIdInput}
                  onChange={(e) => {
                    setCharacterIdInput(e.target.value);
                    if (idLookupError) setIdLookupError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && characterIdInput.trim() && !isLookingUpId) {
                      void handleIdSearch();
                    }
                  }}
                />
                {idLookupError && (
                  <p className="search-id-error" role="alert">
                    {idLookupError}
                  </p>
                )}
              </div>

              <button
                type="button"
                className="primary-btn search-button"
                onClick={() => {
                  void handleIdSearch();
                }}
                disabled={!characterIdInput.trim() || isLookingUpId}
              >
                {isLookingUpId ? 'Searching...' : 'Find Player'}
              </button>
            </>
          )}
        </section>

        {recentPlayers.length > 0 && (
          <section className="home-recent" aria-labelledby="home-recent-heading">
            <h2 id="home-recent-heading">Recently Reviewed Warriors</h2>
            <p className="home-recent__subtitle">
              Browse players already rated by the community — instant lookup.
            </p>
            <div className="home-recent__grid">
              {recentPlayers.map((player) => {
                const showPortrait =
                  Boolean(player.portrait) && !failedRecentPortraits.has(player.id);
                return (
                  <Link
                    key={player.id}
                    to={`/detailpage/${encodeURIComponent(player.id)}`}
                    state={player}
                    className="home-recent__card"
                    onMouseEnter={prefetchDetailedPage}
                    onFocus={prefetchDetailedPage}
                  >
                    {showPortrait ? (
                      <img
                        src={player.portrait}
                        alt=""
                        width={52}
                        height={52}
                        loading="lazy"
                        decoding="async"
                        className="home-recent__avatar"
                        onError={() =>
                          setFailedRecentPortraits((prev) => {
                            const next = new Set(prev);
                            next.add(player.id);
                            return next;
                          })
                        }
                      />
                    ) : (
                      <span className="home-recent__avatar-fallback" aria-hidden="true">
                        {player.name.charAt(0).toUpperCase()}
                      </span>
                    )}
                    <div className="home-recent__info">
                      <span className="home-recent__name">{player.name}</span>
                      <span className="home-recent__server">{player.server}</span>
                      {player.lastReviewedAt && (
                        <span className="home-recent__date">
                          Reviewed {formatDate(player.lastReviewedAt)}
                        </span>
                      )}
                    </div>
                    <div className="home-recent__score">
                      <span className="home-recent__star" aria-hidden="true">
                        ★
                      </span>
                      <span>{player.rating.toFixed(1)}</span>
                      <span className="home-recent__count">({player.reviewCount})</span>
                    </div>
                  </Link>
                );
              })}
            </div>
          </section>
        )}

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
