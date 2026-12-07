import { useState, useRef, useEffect, useMemo } from 'react';
import { dataCenters } from '../../data/worlds';
import './WorldSelector.css';

interface WorldSelectorProps {
  value: string;
  onChange: (world: string) => void;
  placeholder?: string;
  id?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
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
  const [selectedRegion, setSelectedRegion] = useState<string>('North America');
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Close dropdown when clicking outside or pressing Escape (only bound while open)
  useEffect(() => {
    if (!isOpen) return;

    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && window.innerWidth <= 768) {
      document.body.style.overflowY = 'hidden';
    } else {
      document.body.style.overflowY = '';
    }

    return () => {
      document.body.style.overflowY = '';
    };
  }, [isOpen]);

  function handleWorldSelect(world: string) {
    onChange(world);
    setIsOpen(false);
    setSearchQuery('');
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

  return (
    <div className="world-selector" ref={dropdownRef}>
      <button
        id={id}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        className="world-selector__button"
        onClick={() => setIsOpen(!isOpen)}
      >
        <span className="world-selector__value">{value || placeholder}</span>
        <span className="world-selector__arrow" aria-hidden="true">
          {isOpen ? '▲' : '▼'}
        </span>
      </button>

      {isOpen && (
        <div className="world-selector__dropdown" role="dialog" aria-label="Select world">
          <button
            type="button"
            className="world-selector__mobile-close"
            onClick={() => setIsOpen(false)}
          >
            ✕ Close Menu
          </button>

          {/* Search Input */}
          <div className="world-selector__search">
            <input
              type="search"
              enterKeyHint="search"
              autoComplete="off"
              aria-label="Filter worlds by name or data center"
              placeholder="Search worlds..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="world-selector__search-input"
              autoFocus
            />
            {value && (
              <button
                type="button"
                className="world-selector__clear"
                onClick={() => handleWorldSelect('')}
              >
                ✕ Search any world (clear "{value}")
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
          <div className="world-selector__content">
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
