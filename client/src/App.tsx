import { lazy } from 'react';
import { Routes, Route } from 'react-router-dom';
import Home from './pages/Home/Home';
import SiteLayout from './layouts/SiteLayout';
import RoleGate from './components/RoleGate';
import ScrollToTop from './components/ScrollToTop';
import ErrorBoundary from './components/ErrorBoundary';
import {
  loadDashboardLayout,
  loadResultsPage,
  loadDetailedPage,
  loadRatingPage,
  loadNotFoundPage,
  loadUserProfilePage,
  loadModToolsPage,
  loadAdminDashboardPage,
} from './routes/lazyPages';

const DashboardLayout = lazy(loadDashboardLayout);
const ResultsPage = lazy(loadResultsPage);
const DetailedPage = lazy(loadDetailedPage);
const RatingPage = lazy(loadRatingPage);
const NotFound = lazy(loadNotFoundPage);
const UserProfilePage = lazy(loadUserProfilePage);
const ModToolsPage = lazy(loadModToolsPage);
const AdminDashboardPage = lazy(loadAdminDashboardPage);

function App() {
  return (
    <>
      <ScrollToTop />
      <ErrorBoundary>
        <Routes>
          <Route path="/" element={<Home />} />

          {/* SiteLayout wraps every lazy route in a single Suspense boundary */}
          <Route element={<SiteLayout />}>
            <Route path="/results/player/:query" element={<ResultsPage />} />
            <Route path="/results/player/:world/:query" element={<ResultsPage />} />
            <Route path="/detailpage/:id" element={<DetailedPage />} />
            <Route path="/rating/:id" element={<RatingPage />} />
            <Route
              path="/profile"
              element={
                <DashboardLayout>
                  <UserProfilePage />
                </DashboardLayout>
              }
            />
            <Route
              path="/mod-panel"
              element={
                <RoleGate allowedRoles={['mod', 'admin']}>
                  <DashboardLayout>
                    <ModToolsPage />
                  </DashboardLayout>
                </RoleGate>
              }
            />
            <Route
              path="/admin-panel"
              element={
                <RoleGate allowedRoles={['admin']}>
                  <DashboardLayout>
                    <AdminDashboardPage />
                  </DashboardLayout>
                </RoleGate>
              }
            />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </ErrorBoundary>
    </>
  );
}

export default App;
