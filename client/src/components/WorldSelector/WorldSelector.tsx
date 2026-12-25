import { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { dataCenters, allWorlds } from '../../data/worlds';
import './WorldSelector.css';

interface WorldSelectorProps {
  value: string;
  onChange: (world: string) => void;
  placeholder?: string;
  id?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
}

function regionForWorld(worldName: string): string {
  if (!worldName) return 'North America';
  const found = allWorlds.find((w) => w.name.toLowerCase() === worldName.toLowerCase());
  return found?.region || 'North America';
}

function WorldSelector({
  value,
  onChange,
  placeholder = 'Select a world...',
  id,
  ariaLabel,
  ariaLabelledBy,
}: WorldSelectorProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRegion, setSelectedRegion] = useState<string>(() => regionForWorld(value));
  const dropdownRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const closeDropdown = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    setSearchQuery('');
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  // Close dropdown when clicking outside or pressing Escape (only bound while open)
  useEffect(() => {
    if (!isOpen) return;

    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        closeDropdown(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeDropdown(true);
        return;
      }

      if (event.key !== 'Tab' || !dialogRef.current) return;

      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.getAttribute('aria-hidden') !== 'true' && el.offsetParent !== null);

      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !dialogRef.current.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialogRef.current.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, closeDropdown]);

  // Focus the filter input programmatically when the world dialog opens
  useEffect(() => {
    if (isOpen) {
      searchInputRef.current?.focus();
    }
  }, [isOpen]);

  // Lock page scroll on mobile fullscreen overlay and release on resize above 768px or close
  useEffect(() => {
    if (!isOpen) return;

    const syncScrollLock = () => {
      document.body.style.overflowY = window.innerWidth <= 768 ? 'hidden' : '';
    };
    syncScrollLock();
    window.addEventListener('resize', syncScrollLock);
    return () => {
      window.removeEventListener('resize', syncScrollLock);
      document.body.style.overflowY = '';
    };
  }, [isOpen]);

  function handleWorldSelect(world: string) {
    onChange(world);
    closeDropdown(true);
  }

  // Filter worlds based on search query
  const filteredData = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return dataCenters;

    const filtered: typeof dataCenters = {};
    Object.entries(dataCenters).forEach(([region, dcs]) => {
      const filteredDCs = dcs
        .map((dc) => ({
          ...dc,
          worlds: dc.worlds.filter(
            (world) => world.toLowerCase().includes(query) || dc.name.toLowerCase().includes(query)
          ),
        }))
        .filter((dc) => dc.worlds.length > 0);

      if (filteredDCs.length > 0) {
        filtered[region] = filteredDCs;
      }
    });

    return filtered;
  }, [searchQuery]);

  const regions = Object.keys(filteredData);
  const activeRegion = filteredData[selectedRegion] ? selectedRegion : regions[0];
  const displayValue = value || placeholder;
  // Compose accessible name so screen readers hear both context and the currently selected world
  const computedAriaLabel = ariaLabel ? `${ariaLabel}: ${displayValue}` : undefined;

  return (
    <div className="world-selector" ref={dropdownRef}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={computedAriaLabel}
        aria-describedby={ariaLabelledBy}
        className="world-selector__button"
        onClick={() => {
          if (isOpen) {
            closeDropdown(false);
          } else {
            setSelectedRegion(regionForWorld(value));
            setIsOpen(true);
          }
        }}
      >
        <span className="world-selector__value">{displayValue}</span>
        <span className="world-selector__arrow" aria-hidden="true">
          {isOpen ? '▲' : '▼'}
        </span>
      </button>

      {isOpen && (
        <div
          ref={dialogRef}
          className="world-selector__dropdown"
          role="dialog"
          aria-modal="true"
          aria-label="Select world"
        >
          <button
            type="button"
            className="world-selector__mobile-close"
            onClick={() => closeDropdown(true)}
          >
            <span aria-hidden="true">✕ </span>Close Menu
          </button>

          {/* Search Input */}
          <div className="world-selector__search">
            <input
              ref={searchInputRef}
              type="search"
              enterKeyHint="search"
              autoComplete="off"
              aria-label="Filter worlds by name or data center"
              placeholder="Search worlds..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="world-selector__search-input"
            />
            {value && (
              <button
                type="button"
                className="world-selector__clear"
                onClick={() => handleWorldSelect('')}
              >
                <span aria-hidden="true">✕ </span>Search any world (clear "{value}")
              </button>
            )}
          </div>

          {/* Region Tabs */}
          {regions.length > 0 && (
            <div className="world-selector__tabs" role="tablist" aria-label="Regions">
              {regions.map((region) => (
                <button
                  key={region}
                  type="button"
                  role="tab"
                  aria-selected={activeRegion === region}
                  className={`world-selector__tab ${activeRegion === region ? 'world-selector__tab--active' : ''}`}
                  onClick={() => setSelectedRegion(region)}
                >
                  {region}
                </button>
              ))}
            </div>
          )}

          {/* Data Centers and Worlds */}
          <div className="world-selector__content" role="tabpanel">
            {regions.length === 0 ? (
              <p className="world-selector__empty">No matching worlds found.</p>
            ) : (
              filteredData[activeRegion]?.map((dc) => (
                <div key={dc.name} className="world-selector__datacenter">
                  <h4 className="world-selector__datacenter-name">{dc.name}</h4>
                  <div className="world-selector__worlds">
                    {dc.worlds.map((world) => (
                      <button
                        key={world}
                        type="button"
                        aria-pressed={value === world}
                        className={`world-selector__world ${value === world ? 'world-selector__world--selected' : ''}`}
                        onClick={() => handleWorldSelect(world)}
                      >
                        {world}
                      </button>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default WorldSelector;
