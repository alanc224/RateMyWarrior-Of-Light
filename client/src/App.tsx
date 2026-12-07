import { lazy, Suspense } from 'react';
import { Routes, Route } from 'react-router-dom';
import Home from './pages/Home/Home';
import SiteLayout from './layouts/SiteLayout';
import DashboardLayout from './layouts/DashboardLayout';
import RoleGate from './components/RoleGate';

const ResultsPage = lazy(() => import('./pages/ResultsPage/ResultsPage'));
const DetailedPage = lazy(() => import('./pages/DetailedPage/DetailedPage'));
const RatingPage = lazy(() => import('./pages/RatingPage/RatingPage'));
const NotFound = lazy(() => import('./pages/404/404'));
const UserProfilePage = lazy(() => import('./pages/UserProfilePage/UserProfilePage'));
const ModToolsPage = lazy(() => import('./pages/ModToolsPage/ModToolsPage'));
const AdminDashboardPage = lazy(() => import('./pages/AdminDashboardPage/AdminDashboardPage'));

function App() {
  return (
    <Suspense
      fallback={
        <div className="route-loading" role="status">
          Loading…
        </div>
      }
    >
      <Routes>
        <Route path="/" element={<Home />} />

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
    </Suspense>
  );
}

export default App;
