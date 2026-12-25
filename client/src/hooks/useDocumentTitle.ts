import { useEffect } from 'react';

export const SITE_NAME = 'Rate My Warrior of Light';

// Sets the tab title for the current route, e.g. "Search results – Rate My Warrior of Light"
export function useDocumentTitle(title?: string | null): void {
  useEffect(() => {
    document.title = title ? `${title} – ${SITE_NAME}` : SITE_NAME;
  }, [title]);
}
