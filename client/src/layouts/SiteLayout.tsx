import { Suspense } from 'react';
import { Outlet } from 'react-router-dom';
import Header from '../components/Header/Header';

export default function SiteLayout() {
  return (
    <>
      <Header />
      <Suspense
        fallback={
          <main className="route-loading">
            <p role="status">Loading…</p>
          </main>
        }
      >
        <Outlet />
      </Suspense>
    </>
  );
}
