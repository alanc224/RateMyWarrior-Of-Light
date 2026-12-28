import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  decodeClerkFrontendApiOrigin,
  extractApiOrigin,
  buildCspPolicy,
  validateProductionEnv,
} from '../utils/csp';
import { isSafeRedirectPath } from '../types/navigation';
import { formatDate } from '../utils/date';
import { findWorldByName } from '../data/worlds';
import { fetchAdminStats } from '../services/api';
import WorldSelector from '../components/WorldSelector/WorldSelector';
import ErrorBoundary from '../components/ErrorBoundary';
import { queryKeys } from '../queryClient';

const mockClerkState = {
  isLoaded: true,
  userId: 'user_a' as string | null,
};

let capturedClerkProps: Record<string, unknown> = {};

vi.mock('@clerk/clerk-react', () => ({
  ClerkProvider: ({
    children,
    ...props
  }: {
    children: React.ReactNode;
    [key: string]: unknown;
  }) => {
    capturedClerkProps = props;
    return <>{children}</>;
  },
  useAuth: () => ({
    isLoaded: mockClerkState.isLoaded,
    userId: mockClerkState.userId,
    isSignedIn: Boolean(mockClerkState.userId),
    getToken: vi.fn(),
  }),
}));

// Import after vi.mock so ClerkWithRouter receives the mocked Clerk module
const { default: ClerkWithRouter } = await import('../components/ClerkWithRouter');

describe('CSP hardening and telemetry coverage', () => {
  const liveKey = `pk_live_${btoa('clerk.example.com$')}`;

  it('includes Clerk telemetry origins, img.clerk.com in connect-src, and blob: in img-src', () => {
    const policy = buildCspPolicy({
      publishableKey: liveKey,
      apiBaseUrl: 'https://api.example.com',
      includeFrameAncestors: false,
    });

    const connectSrc = policy.split('; ').find((d) => d.startsWith('connect-src '));
    const imgSrc = policy.split('; ').find((d) => d.startsWith('img-src '));

    expect(connectSrc).toContain('https://clerk-telemetry.com');
    expect(connectSrc).toContain('https://*.clerk-telemetry.com');
    expect(connectSrc).toContain('https://img.clerk.com');
    expect(imgSrc).toContain('blob:');
  });

  it('rejects malformed publishable keys, bad base64 padding, and consecutive-dot hostnames', () => {
    expect(decodeClerkFrontendApiOrigin('pk_live_!!!invalid!!!')).toBeNull();
    expect(decodeClerkFrontendApiOrigin('pk_live_abc===')).toBeNull();
    expect(decodeClerkFrontendApiOrigin('pk_live_ab=')).toBeNull();
    expect(decodeClerkFrontendApiOrigin(`pk_live_${btoa('evil..example.com$')}`)).toBeNull();
    expect(decodeClerkFrontendApiOrigin(`pk_live_${btoa('localhost$')}`)).toBeNull();
    expect(extractApiOrigin('https://bad..example.com')).toBeNull();
  });

  it('supports URL-safe base64 in Clerk publishable keys', () => {
    const standard = btoa('clerk.example.com$').replace(/\+/g, '-').replace(/\//g, '_');
    expect(decodeClerkFrontendApiOrigin(`pk_live_${standard}`)).toBe('https://clerk.example.com');
  });

  it('warns in validateProductionEnv when publishable key or API URL cannot be parsed', () => {
    const malformedKeyWarnings = validateProductionEnv({
      publishableKey: `pk_live_${btoa('bad..host$')}`,
      apiBaseUrl: 'https://api.example.com',
    });
    expect(malformedKeyWarnings).toHaveLength(1);
    expect(malformedKeyWarnings[0]).toMatch(/could not be decoded/i);

    const malformedApiWarnings = validateProductionEnv({
      publishableKey: liveKey,
      apiBaseUrl: 'https://bad..example.com',
    });
    expect(malformedApiWarnings).toHaveLength(1);
    expect(malformedApiWarnings[0]).toMatch(/could not be parsed/i);
  });
});

describe('isSafeRedirectPath', () => {
  it('rejects backslash protocol-relative paths like /\\evil.example', () => {
    expect(isSafeRedirectPath('/\\evil.example')).toBe(false);
    expect(isSafeRedirectPath('//evil.example')).toBe(false);
    expect(isSafeRedirectPath('https://evil.example')).toBe(false);
    expect(isSafeRedirectPath('/profile')).toBe(true);
    expect(isSafeRedirectPath('/detailpage/123?page=2')).toBe(true);
  });
});

describe('formatDate', () => {
  it('formats valid ISO strings and guards empty or invalid dates', () => {
    expect(formatDate('2026-01-15T12:00:00.000Z')).toMatch(/Jan 15, 2026/);
    expect(formatDate(null)).toBe('N/A');
    expect(formatDate(undefined)).toBe('N/A');
    expect(formatDate('')).toBe('N/A');
    expect(formatDate('not-a-valid-date')).toBe('N/A');
  });
});

describe('findWorldByName', () => {
  it('performs case-insensitive O(1) lookups', () => {
    expect(findWorldByName('faerie')).toEqual({
      name: 'Faerie',
      dataCenter: 'Aether',
      region: 'North America',
    });
    expect(findWorldByName('  SERAPH  ')).toEqual({
      name: 'Seraph',
      dataCenter: 'Dynamis',
      region: 'North America',
    });
    expect(findWorldByName('NotARealWorld')).toBeUndefined();
  });
});

describe('fetchAdminStats runtime validation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns validated stats for well-formed responses and rejects invalid payloads', async () => {
    const valid = {
      totalUsers: 42,
      characterLookups: 100,
      totalReviews: 15,
      apiGateStatus: 'ONLINE',
      cacheHitRate: 88.5,
      openReports: 2,
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify(valid), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    await expect(fetchAdminStats('token')).resolves.toEqual(valid);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ...valid, apiGateStatus: 'BLOCKED' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    await expect(fetchAdminStats('token')).resolves.toEqual({ ...valid, apiGateStatus: 'BLOCKED' });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ...valid, apiGateStatus: 'UNKNOWN' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    await expect(fetchAdminStats('token')).rejects.toThrow(/invalid statistics/i);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ...valid, totalUsers: '42' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    await expect(fetchAdminStats('token')).rejects.toThrow(/invalid statistics/i);
  });
});

describe('WorldSelector accessibility, focus trap, and region tabs', () => {
  afterEach(() => {
    document.body.style.overflowY = '';
  });

  it('composes accessible name with aria-labelledby and selected value once', () => {
    render(
      <div>
        <span id="test-world-label">Select World</span>
        <WorldSelector
          ariaLabelledBy="test-world-label"
          value="Faerie"
          onChange={vi.fn()}
          placeholder="Any world"
        />
      </div>
    );

    const trigger = screen.getByRole('button', { name: 'Select World Faerie' });
    expect(trigger).toBeInTheDocument();
    expect(trigger).not.toHaveAttribute('aria-describedby');
  });

  it('traps focus inside dialog using computed visibility, navigates region tabs with arrow keys, and restores overflowY', () => {
    document.body.style.overflowY = 'scroll';
    Object.defineProperty(window, 'innerWidth', { value: 500, configurable: true });

    const onChange = vi.fn();
    render(
      <WorldSelector
        ariaLabel="Select world"
        value=""
        onChange={onChange}
        placeholder="Any world"
      />
    );

    const trigger = screen.getByRole('button', { name: 'Select world: Any world' });
    fireEvent.click(trigger);

    expect(document.body.style.overflowY).toBe('hidden');

    const tabs = screen.getAllByRole('tab');
    const panel = screen.getByRole('tabpanel');
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(tabs[0]).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveAttribute('aria-labelledby', tabs[0].id);

    // ArrowRight moves from North America -> Europe
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1]).toHaveAttribute('aria-selected', 'true');
    expect(panel).toHaveAttribute('aria-labelledby', tabs[1].id);

    // End jumps to Oceania, Home jumps back to North America
    fireEvent.keyDown(tabs[1], { key: 'End' });
    expect(document.activeElement).toBe(tabs[tabs.length - 1]);
    fireEvent.keyDown(tabs[tabs.length - 1], { key: 'Home' });
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(tabs[tabs.length - 1]);

    // Shift+Tab from the first visible focusable element wraps to the last focusable button
    const mobileClose = screen.getByRole('button', { name: /Close Menu/i });
    mobileClose.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).not.toBe(mobileClose);
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);

    // Escape closes and restores both focus and previous body overflowY
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflowY).toBe('scroll');
  });
});

describe('ErrorBoundary', () => {
  it('catches render errors and renders fallback UI with Reload button', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    function Bomb(): never {
      throw new Error('Chunk load failure');
    }

    render(
      <ErrorBoundary>
        <Bomb />
      </ErrorBoundary>
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Something went wrong/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reload Page/i })).toBeInTheDocument();

    consoleSpy.mockRestore();
  });
});

describe('ClerkWithRouter auth query isolation and telemetry disable', () => {
  it('passes telemetry={false} and purges User A private queries when userId changes', () => {
    mockClerkState.isLoaded = true;
    mockClerkState.userId = 'user_a';
    capturedClerkProps = {};

    const client = new QueryClient();
    client.setQueryData(queryKeys.userReviews('user_a'), { pages: [], pageParams: [] });
    client.setQueryData(queryKeys.adminStats('user_a'), { totalUsers: 10 });
    client.setQueryData(queryKeys.reviews('12345', 'user_a'), { pages: [], pageParams: [] });

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ClerkWithRouter publishableKey="pk_test_demo">
            <div>app</div>
          </ClerkWithRouter>
        </MemoryRouter>
      </QueryClientProvider>
    );

    expect(capturedClerkProps.telemetry).toBe(false);
    expect(client.getQueryData(queryKeys.userReviews('user_a'))).toBeDefined();

    // User A signs out -> all User A auth-scoped caches must be removed
    mockClerkState.userId = null;
    rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ClerkWithRouter publishableKey="pk_test_demo">
            <div>app</div>
          </ClerkWithRouter>
        </MemoryRouter>
      </QueryClientProvider>
    );

    expect(client.getQueryData(queryKeys.userReviews('user_a'))).toBeUndefined();
    expect(client.getQueryData(queryKeys.adminStats('user_a'))).toBeUndefined();
    expect(client.getQueryData(queryKeys.reviews('12345', 'user_a'))).toBeUndefined();
  });
});
