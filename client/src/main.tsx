import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import ClerkWithRouter from './components/ClerkWithRouter';
import { queryClient } from './queryClient';
import './index.css';
import App from './App.tsx';

const PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;

if (!PUBLISHABLE_KEY) {
  throw new Error('Missing Publishable Key');
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ClerkWithRouter publishableKey={PUBLISHABLE_KEY}>
          <App />
        </ClerkWithRouter>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>
);
