// Shared lazy route loaders so hover/focus prefetching and React.lazy resolve the same module
export const loadDashboardLayout = () => import('../layouts/DashboardLayout');
export const loadResultsPage = () => import('../pages/ResultsPage/ResultsPage');
export const loadDetailedPage = () => import('../pages/DetailedPage/DetailedPage');
export const loadRatingPage = () => import('../pages/RatingPage/RatingPage');
export const loadNotFoundPage = () => import('../pages/404/404');
export const loadUserProfilePage = () => import('../pages/UserProfilePage/UserProfilePage');
export const loadModToolsPage = () => import('../pages/ModToolsPage/ModToolsPage');
export const loadAdminDashboardPage = () =>
  import('../pages/AdminDashboardPage/AdminDashboardPage');

// Fire-and-forget prefetch; failures are retried naturally when the route actually renders
export function prefetchRoute(loader: () => Promise<unknown>): void {
  loader().catch(() => undefined);
}
