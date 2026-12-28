import { useState, useEffect, useRef, useId } from 'react';
import { suggestCharacters } from '../../services/api';
import type { CharacterSuggestion } from '../../services/api';
import { isAbortError } from '../../services/http';
import { LruCache } from '../../utils/lruCache';
import './CharacterSearchInput.css';

const SUGGEST_DEBOUNCE_MS = 200;
const SUGGESTION_CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_NAME_LENGTH = 40;

interface CachedSuggestions {
  results: CharacterSuggestion[];
  expiresAt: number;
}

// Shared across inputs (header + home) so retyping a recent query doesn't refetch
const suggestionCache = new LruCache<string, CachedSuggestions>(50);

function buildSuggestionKey(query: string, world: string): string {
  return `${world.trim().toLowerCase()}|${query.trim().toLowerCase()}`;
}

interface CharacterSearchInputProps {
  value: string;
  onChange: (value: string) => void;
  world: string;
  onSubmit: () => void;
  onSelectSuggestion: (suggestion: CharacterSuggestion) => void;
  id?: string;
  placeholder?: string;
  ariaLabel?: string;
  wrapperClassName?: string;
  inputClassName?: string;
  focusOnMount?: boolean;
  disabled?: boolean;
}

export default function CharacterSearchInput({
  value,
  onChange,
  world,
  onSubmit,
  onSelectSuggestion,
  id,
  placeholder = 'Character name...',
  ariaLabel,
  wrapperClassName = '',
  inputClassName = '',
  focusOnMount = false,
  disabled = false,
}: CharacterSearchInputProps) {
  const listboxId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const isFocusedRef = useRef(false);
  // Tracks which (world, query) pair the current `suggestions` state belongs to so focusing
  // after a fast Enter cannot reopen stale prior-query suggestions
  const suggestionsKeyRef = useRef<string | null>(null);
  // Pending debounce timer and in-flight request, cancelled on submit/select so the list can't reopen
  const debounceTimerRef = useRef<number | null>(null);
  const requestControllerRef = useRef<AbortController | null>(null);

  const [suggestions, setSuggestions] = useState<CharacterSuggestion[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [failedPortraits, setFailedPortraits] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (focusOnMount && !disabled) {
      inputRef.current?.focus();
    }
  }, [focusOnMount, disabled]);

  const cancelPendingSuggestions = () => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    requestControllerRef.current?.abort();
    requestControllerRef.current = null;
  };

  // Debounced DB lookup only when input text or selected world changes (never on blur/focus)
  useEffect(() => {
    const trimmed = value.trim();
    if (disabled || trimmed.length < 2) {
      suggestionsKeyRef.current = null;
      setSuggestions([]);
      setIsOpen(false);
      setActiveIndex(-1);
      return;
    }

    const cacheKey = buildSuggestionKey(trimmed, world);
    const cached = suggestionCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      suggestionsKeyRef.current = cacheKey;
      setSuggestions(cached.results);
      setActiveIndex(-1);
      setIsOpen(cached.results.length > 0 && isFocusedRef.current);
      return;
    }

    const controller = new AbortController();
    requestControllerRef.current = controller;
    const timer = window.setTimeout(async () => {
      debounceTimerRef.current = null;
      try {
        const results = await suggestCharacters(trimmed, world, controller.signal);
        if (!controller.signal.aborted) {
          suggestionCache.set(cacheKey, {
            results,
            expiresAt: Date.now() + SUGGESTION_CACHE_TTL_MS,
          });
          suggestionsKeyRef.current = cacheKey;
          setSuggestions(results);
          setActiveIndex(-1);
          setIsOpen(results.length > 0 && isFocusedRef.current);
        }
      } catch (error) {
        if (!isAbortError(error) && !controller.signal.aborted) {
          suggestionsKeyRef.current = null;
          setSuggestions([]);
          setIsOpen(false);
        }
      }
    }, SUGGEST_DEBOUNCE_MS);
    debounceTimerRef.current = timer;

    return () => {
      window.clearTimeout(timer);
      controller.abort();
      if (debounceTimerRef.current === timer) debounceTimerRef.current = null;
      if (requestControllerRef.current === controller) requestControllerRef.current = null;
    };
  }, [value, world, disabled]);

  // Close dropdown when clicking outside (listener attached only while open)
  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        setIsOpen(false);
        setActiveIndex(-1);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  const handleSelect = (suggestion: CharacterSuggestion) => {
    cancelPendingSuggestions();
    setIsOpen(false);
    setActiveIndex(-1);
    onSelectSuggestion(suggestion);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isOpen && suggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveIndex((prev) => (prev + 1) % suggestions.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setIsOpen(false);
        setActiveIndex(-1);
        return;
      }
      if (event.key === 'Enter' && activeIndex >= 0 && suggestions[activeIndex]) {
        event.preventDefault();
        handleSelect(suggestions[activeIndex]);
        return;
      }
    }

    if (event.key === 'Enter') {
      // If the user typed an exact full name on a specific world and it's already in the loaded
      // suggestions for this exact query, jump straight to the profile (0 Lodestone requests).
      const cleanWorld = world.trim().toLowerCase();
      const currentKey = buildSuggestionKey(value, world);
      const normalizedName = value.replace(/"/g, ' ').trim().toLowerCase().replace(/\s+/g, ' ');
      if (
        cleanWorld &&
        !cleanWorld.startsWith('_dc_') &&
        normalizedName.split(' ').length === 2 &&
        suggestionsKeyRef.current === currentKey
      ) {
        const exactMatch = suggestions.find((s) => s.name.trim().toLowerCase() === normalizedName);
        if (exactMatch) {
          event.preventDefault();
          handleSelect(exactMatch);
          return;
        }
      }

      cancelPendingSuggestions();
      setIsOpen(false);
      setActiveIndex(-1);
      onSubmit();
    }
  };

  const showDropdown = !disabled && isOpen && suggestions.length > 0;
  const activeOptionId =
    showDropdown && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined;

  return (
    <div ref={wrapperRef} className={`char-search ${wrapperClassName}`.trim()}>
      <input
        ref={inputRef}
        id={id}
        type="search"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showDropdown}
        aria-controls={showDropdown ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        aria-label={ariaLabel}
        enterKeyHint="search"
        autoComplete="off"
        maxLength={MAX_NAME_LENGTH}
        placeholder={placeholder}
        className={inputClassName}
        disabled={disabled}
        value={value}
        onFocus={() => {
          isFocusedRef.current = true;
          const currentKey = buildSuggestionKey(value, world);
          if (
            suggestions.length > 0 &&
            value.trim().length >= 2 &&
            suggestionsKeyRef.current === currentKey
          ) {
            setIsOpen(true);
          }
        }}
        onBlur={() => {
          isFocusedRef.current = false;
          setIsOpen(false);
          setActiveIndex(-1);
        }}
        onChange={(e) => {
          onChange(e.target.value);
          setActiveIndex(-1);
        }}
        onKeyDown={handleKeyDown}
      />

      {showDropdown && (
        <div
          className="char-search__dropdown"
          role="listbox"
          id={listboxId}
          tabIndex={-1}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="char-search__hint" aria-hidden="true">
            Stored players — click or press ↓ + Enter for instant profile
          </div>
          {suggestions.map((suggestion, index) => {
            const isActive = index === activeIndex;
            const showPortrait =
              Boolean(suggestion.portrait) && !failedPortraits.has(suggestion.id);

            return (
              <button
                key={suggestion.id}
                id={`${listboxId}-opt-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={isActive}
                className={`char-search__option ${isActive ? 'char-search__option--active' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => handleSelect(suggestion)}
              >
                {showPortrait ? (
                  <img
                    src={suggestion.portrait}
                    alt=""
                    width={36}
                    height={36}
                    loading="lazy"
                    decoding="async"
                    className="char-search__avatar"
                    onError={() =>
                      setFailedPortraits((prev) => {
                        const next = new Set(prev);
                        next.add(suggestion.id);
                        return next;
                      })
                    }
                  />
                ) : (
                  <span className="char-search__avatar-fallback" aria-hidden="true">
                    {suggestion.name.charAt(0).toUpperCase()}
                  </span>
                )}

                <span className="char-search__text">
                  <span className="char-search__name">{suggestion.name}</span>
                  <span className="char-search__server">{suggestion.server}</span>
                </span>

                {suggestion.rating ? (
                  <span className="char-search__rating">
                    <span className="char-search__star" aria-hidden="true">
                      ★
                    </span>
                    <span>{suggestion.rating.toFixed(1)}</span>
                    {suggestion.reviewCount ? (
                      <span className="char-search__count">({suggestion.reviewCount})</span>
                    ) : null}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
