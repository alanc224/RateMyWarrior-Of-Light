export const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL?.trim() ||
  import.meta.env.VITE_ENVIRONMENT?.trim() ||
  ''
).replace(/\/+$/, '');

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
}

// Parses a JSON response body without throwing on empty or non-JSON bodies
async function readJsonLoose(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function formatGenericBlockedMessage(retryAfterSeconds?: number): string {
  if (
    typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
  ) {
    const mins = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    return `A server error occurred. Please try again in about ${mins} ${mins === 1 ? 'minute' : 'minutes'}.`;
  }
  return 'A server error occurred. Please try again later.';
}

// Extracts the server's { error, code, retryAfterSeconds } from a failed response, falling back to
// the given message. Replaces internal LODESTONE_BLOCKED text with a generic server error for users
// while preserving the error code so callers can adjust UI controls accordingly.
async function readErrorBody(
  response: Response,
  fallback: string
): Promise<{ message: string; code?: string }> {
  const body = await readJsonLoose(response);
  const record =
    typeof body === 'object' && body !== null
      ? (body as { error?: unknown; code?: unknown; retryAfterSeconds?: unknown })
      : {};
  const code = typeof record.code === 'string' ? record.code : undefined;
  if (code === 'LODESTONE_BLOCKED') {
    const retryAfterSeconds =
      typeof record.retryAfterSeconds === 'number' ? record.retryAfterSeconds : undefined;
    return {
      message: formatGenericBlockedMessage(retryAfterSeconds),
      code,
    };
  }
  return {
    message: typeof record.error === 'string' ? record.error : fallback,
    code,
  };
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string | null;
  signal?: AbortSignal;
  fallbackError?: string;
}

export const INVALID_RESPONSE_MESSAGE = 'Received an invalid response from the server.';
export const EMPTY_RESPONSE_MESSAGE = 'Received an empty response from the server.';

/**
 * Performs a JSON API request.
 * Resolves to `null` when a successful response has no body (e.g. 204), and throws an
 * ApiError when a successful response has a body that isn't valid JSON (e.g. an HTML page).
 * The parsed value is NOT validated — callers must check its shape before using it.
 */
export async function apiRequest<T = unknown>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<T | null> {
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
    const { message, code } = await readErrorBody(response, fallbackError);
    throw new ApiError(message, response.status, code);
  }

  const text = await response.text();
  if (!text.trim()) {
    return null;
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(INVALID_RESPONSE_MESSAGE, response.status);
  }
}

// Same as apiRequest, but a body is required: an empty 2xx response throws an ApiError
export async function apiRequestWithBody<T = unknown>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<T> {
  const data = await apiRequest<T>(path, options);
  if (data === null) {
    throw new ApiError(EMPTY_RESPONSE_MESSAGE, 200);
  }
  return data;
}
