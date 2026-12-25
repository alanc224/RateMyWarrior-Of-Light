import { useEffect } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

// Scrolls to the top when the pathname changes on forward navigation.
// Search-param-only changes (results pagination) are ignored; ResultsPage scrolls itself.
// Back/forward (POP) navigations are left to the browser's own scroll restoration.
export default function ScrollToTop() {
  const { pathname } = useLocation();
  const navigationType = useNavigationType();

  useEffect(() => {
    if (navigationType === 'POP') return;
    window.scrollTo(0, 0);
  }, [pathname, navigationType]);

  return null;
}
