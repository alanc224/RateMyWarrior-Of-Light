import { useState, useRef, useEffect, useMemo, useCallback, useId } from 'react';
import { dataCenters, findWorldByName } from '../../data/worlds';
import './WorldSelector.css';

interface WorldSelectorProps {
  value: string;
  onChange: (world: string) => void;
  placeholder?: string;
  id?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  clearable?: boolean;
}

function regionForWorld(worldName: string): string {
  if (!worldName) return 'North America';
  return findWorldByName(worldName)?.region || 'North America';
}

function isElementVisible(el: HTMLElement, boundary: HTMLElement): boolean {
  let current: HTMLElement | null = el;
  while (current && current !== boundary) {
    if (current.hasAttribute('hidden') || current.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    const style = window.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    current = current.parentElement;
  }
  return true;
}

function WorldSelector({
  value,
  onChange,
  placeholder = 'Select a world...',
  id,
  ariaLabel,
  ariaLabelledBy,
  clearable = false,
}: WorldSelectorProps) {
  const selectorId = useId();
  const valueId = `${selectorId}-value`;
  const tabPanelId = `${selectorId}-panel`;

  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRegion, setSelectedRegion] = useState<string>(() => regionForWorld(value));
  const dropdownRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const regionTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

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

      const dialog = dialogRef.current;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.tabIndex >= 0 && isElementVisible(el, dialog));

      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !dialog.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialog.contains(active)) {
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

  // Lock page scroll on mobile fullscreen overlay and restore previous overflowY on resize/close
  useEffect(() => {
    if (!isOpen) return;

    const prevOverflowY = document.body.style.overflowY;
    const syncScrollLock = () => {
      document.body.style.overflowY = window.innerWidth <= 768 ? 'hidden' : prevOverflowY;
    };
    syncScrollLock();
    window.addEventListener('resize', syncScrollLock);
    return () => {
      window.removeEventListener('resize', syncScrollLock);
      document.body.style.overflowY = prevOverflowY;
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
  const getRegionTabId = (region: string) =>
    `${selectorId}-tab-${region.toLowerCase().replace(/\s+/g, '-')}`;

  const handleRegionTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    currentIndex: number
  ) => {
    if (regions.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % regions.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + regions.length) % regions.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = regions.length - 1;
    }
    if (nextIndex === null) return;

    event.preventDefault();
    const nextRegion = regions[nextIndex];
    setSelectedRegion(nextRegion);
    regionTabRefs.current[nextRegion]?.focus();
  };

  // Compose accessible name so screen readers hear both context and the currently selected world once
  const computedAriaLabelledBy = ariaLabelledBy ? `${ariaLabelledBy} ${valueId}` : undefined;
  const computedAriaLabel =
    !computedAriaLabelledBy && ariaLabel ? `${ariaLabel}: ${displayValue}` : undefined;

  return (
    <div className="world-selector" ref={dropdownRef}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-labelledby={computedAriaLabelledBy}
        aria-label={computedAriaLabel}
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
        <span id={valueId} className="world-selector__value">
          {displayValue}
        </span>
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
            {clearable && value && (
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
              {regions.map((region, index) => (
                <button
                  key={region}
                  ref={(el) => {
                    regionTabRefs.current[region] = el;
                  }}
                  id={getRegionTabId(region)}
                  type="button"
                  role="tab"
                  aria-selected={activeRegion === region}
                  aria-controls={tabPanelId}
                  tabIndex={activeRegion === region ? 0 : -1}
                  className={`world-selector__tab ${activeRegion === region ? 'world-selector__tab--active' : ''}`}
                  onClick={() => setSelectedRegion(region)}
                  onKeyDown={(e) => handleRegionTabKeyDown(e, index)}
                >
                  {region}
                </button>
              ))}
            </div>
          )}

          {/* Data Centers and Worlds */}
          <div
            id={tabPanelId}
            className="world-selector__content"
            role="tabpanel"
            aria-labelledby={activeRegion ? getRegionTabId(activeRegion) : undefined}
          >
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
