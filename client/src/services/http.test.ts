import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ApiError,
  apiRequest,
  apiRequestWithBody,
  isAbortError,
  EMPTY_RESPONSE_MESSAGE,
  INVALID_RESPONSE_MESSAGE,
} from './http';

describe('http service', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('omits Authorization header when token is null and attaches it when present', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );

    await apiRequest('/api/test', { token: null });
    const firstHeaders = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(firstHeaders.Authorization).toBeUndefined();

    await apiRequest('/api/test', { token: 'jwt-123' });
    const secondHeaders = fetchMock.mock.calls[1][1]?.headers as Record<string, string>;
    expect(secondHeaders.Authorization).toBe('Bearer jwt-123');
  });

  it('returns null for empty 2xx bodies and throws in apiRequestWithBody', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(new Response(null, { status: 204 }))
    );

    await expect(apiRequest('/api/empty')).resolves.toBeNull();
    await expect(apiRequestWithBody('/api/empty')).rejects.toMatchObject({
      name: 'ApiError',
      message: EMPTY_RESPONSE_MESSAGE,
    });
  });

  it('throws ApiError when a 2xx response contains non-JSON text', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>not json</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    );

    await expect(apiRequest('/api/html')).rejects.toMatchObject({
      name: 'ApiError',
      status: 200,
      message: INVALID_RESPONSE_MESSAGE,
    });
  });

  it('throws ApiError with server message and status on non-OK responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Rate limit hit' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(apiRequest('/api/characters')).rejects.toMatchObject({
      name: 'ApiError',
      status: 429,
      message: 'Rate limit hit',
    });
    expect(new ApiError('fail', 500)).toBeInstanceOf(Error);
  });

  it('replaces LODESTONE_BLOCKED error text with a generic server error while preserving code', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'The Lodestone is currently blocking character searches from this site.',
          code: 'LODESTONE_BLOCKED',
          retryAfterSeconds: 420,
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      )
    );

    await expect(apiRequest('/api/characters')).rejects.toMatchObject({
      name: 'ApiError',
      status: 503,
      code: 'LODESTONE_BLOCKED',
      message: 'A server error occurred. Please try again in about 7 minutes.',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'The Lodestone is currently blocking character searches from this site.',
          code: 'LODESTONE_BLOCKED',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      )
    );

    await expect(apiRequest('/api/characters')).rejects.toMatchObject({
      name: 'ApiError',
      status: 503,
      code: 'LODESTONE_BLOCKED',
      message: 'A server error occurred. Please try again later.',
    });
  });

  it('detects AbortError correctly', () => {
    expect(isAbortError(new DOMException('aborted', 'AbortError'))).toBe(true);
    expect(isAbortError(new Error('other'))).toBe(false);
  });
});
