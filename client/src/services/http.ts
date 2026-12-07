const API_BASE_URL = (import.meta.env.VITE_ENVIRONMENT ?? '').replace(/\/+$/, '');

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

// Parses a JSON response body without throwing on empty or non-JSON bodies
export async function readJson<T>(response: Response): Promise<T | null> {
  try {
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

// Extracts the server's { error } message from a failed response, or returns the fallback
export async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  const body = await readJson<{ error?: unknown }>(response);
  return typeof body?.error === 'string' ? body.error : fallback;
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string | null;
  signal?: AbortSignal;
  fallbackError?: string;
}

export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const {
    method = 'GET',
    body,
    token,
    signal,
    fallbackError = 'Request failed. Please try again.',
  } = options;

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });

  if (!response.ok) {
    const message = await readErrorMessage(response, fallbackError);
    throw new ApiError(message, response.status);
  }

  return (await readJson<T>(response)) as T;
}
