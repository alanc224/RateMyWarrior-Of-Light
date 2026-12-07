import { useState, useEffect, useRef, useId } from 'react';
import { suggestCharacters } from '../../services/api';
import type { CharacterSuggestion } from '../../services/api';
import { isAbortError } from '../../services/http';
import './CharacterSearchInput.css';

const SUGGEST_DEBOUNCE_MS = 200;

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
  autoFocus?: boolean;
}

export default function CharacterSearchInput({
  value,
  onChange,
  world,
  onSubmit,
  onSelectSuggestion,
  id,
  placeholder = 'Character name...',
  ariaLabel = 'Character name',
  wrapperClassName = '',
  inputClassName = '',
  autoFocus = false,
}: CharacterSearchInputProps) {
  const listboxId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);

  const [suggestions, setSuggestions] = useState<CharacterSuggestion[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [failedPortraits, setFailedPortraits] = useState<Set<string>>(() => new Set());

  // Debounced DB lookup whenever input text or selected world changes
  useEffect(() => {
    const trimmed = value.trim();
    if (trimmed.length < 2) {
      setSuggestions([]);
      setIsOpen(false);
      setActiveIndex(-1);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const results = await suggestCharacters(trimmed, world, controller.signal);
        if (!controller.signal.aborted) {
          setSuggestions(results);
          setActiveIndex(-1);
          setIsOpen(results.length > 0 && isFocused);
        }
      } catch (error) {
        if (!isAbortError(error) && !controller.signal.aborted) {
          setSuggestions([]);
          setIsOpen(false);
        }
      }
    }, SUGGEST_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [value, world, isFocused]);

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
      setIsOpen(false);
      onSubmit();
    }
  };

  const showDropdown = isOpen && suggestions.length > 0;
  const activeOptionId =
    showDropdown && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined;

  return (
    <div ref={wrapperRef} className={`char-search ${wrapperClassName}`.trim()}>
      <input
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
        placeholder={placeholder}
        className={inputClassName}
        value={value}
        autoFocus={autoFocus}
        onFocus={() => {
          setIsFocused(true);
          if (suggestions.length > 0 && value.trim().length >= 2) {
            setIsOpen(true);
          }
        }}
        onBlur={() => {
          setIsFocused(false);
        }}
        onChange={(e) => {
          onChange(e.target.value);
          setActiveIndex(-1);
        }}
        onKeyDown={handleKeyDown}
      />

      {showDropdown && (
        <div className="char-search__dropdown" role="listbox" id={listboxId}>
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
