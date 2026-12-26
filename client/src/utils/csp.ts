export interface CspOptions {
  publishableKey?: string;
  apiBaseUrl?: string;
  includeFrameAncestors?: boolean;
}

const HOSTNAME_RE = /^(?!.*\.\.)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
const ORIGIN_RE = /^(https?):\/\/([a-z0-9.-]+|\[[0-9a-f:]+\])(?::(\d{1,5}))?(?:[/?#]|$)/i;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeBase64Ascii(input: string): string | null {
  if (!input) return null;

  const paddingMatch = /(=*)$/.exec(input);
  const paddingLen = paddingMatch ? paddingMatch[1].length : 0;
  if (paddingLen > 2) return null;
  if (paddingLen > 0 && input.length % 4 !== 0) return null;

  const clean = paddingLen > 0 ? input.slice(0, -paddingLen) : input;
  if (!clean || clean.length % 4 === 1) return null;

  let bits = 0;
  let bitCount = 0;
  let out = '';

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const normalized = ch === '-' ? '+' : ch === '_' ? '/' : ch;
    const val = BASE64_ALPHABET.indexOf(normalized);
    if (val === -1) return null;
    bits = (bits << 6) | val;
    bitCount += 6;
    if (bitCount >= 8) {
      bitCount -= 8;
      out += String.fromCharCode((bits >> bitCount) & 0xff);
    }
  }
  if (bitCount > 0 && (bits & ((1 << bitCount) - 1)) !== 0) {
    return null;
  }
  return out;
}

/**
 * Decodes the Clerk Frontend API origin from a publishable key (`pk_test_...` / `pk_live_...`).
 * Returns null if the key is missing or malformed.
 */
export function decodeClerkFrontendApiOrigin(publishableKey?: string): string | null {
  if (!publishableKey) return null;
  const match = /^pk_(?:test|live)_(.+)$/.exec(publishableKey.trim());
  if (!match) return null;

  const decoded = decodeBase64Ascii(match[1])?.replace(/\$$/, '').trim();
  if (!decoded || !HOSTNAME_RE.test(decoded) || !decoded.includes('.')) {
    return null;
  }
  return `https://${decoded}`;
}

/**
 * Extracts `scheme://host[:port]` from an API base URL (e.g. VITE_API_BASE_URL).
 */
export function extractApiOrigin(apiBaseUrl?: string): string | null {
  if (!apiBaseUrl || !apiBaseUrl.trim()) return null;
  const match = ORIGIN_RE.exec(apiBaseUrl.trim());
  if (!match) return null;

  const scheme = match[1].toLowerCase();
  const host = match[2].toLowerCase();
  if (!host.startsWith('[') && !HOSTNAME_RE.test(host)) {
    return null;
  }
  const port = match[3];
  if (port !== undefined) {
    const portNum = Number(port);
    if (portNum < 1 || portNum > 65535) return null;
  }
  return port ? `${scheme}://${host}:${port}` : `${scheme}://${host}`;
}

function uniqueSources(sources: (string | null | undefined)[]): string {
  return [...new Set(sources.filter((s): s is string => Boolean(s)))].join(' ');
}

/**
 * Builds a Content-Security-Policy string tailored to Clerk, the configured API origin,
 * and Lodestone character portraits.
 * Note: `frame-ancestors` is only valid in HTTP headers (not `<meta>` tags).
 */
export function buildCspPolicy({
  publishableKey,
  apiBaseUrl,
  includeFrameAncestors = false,
}: CspOptions): string {
  const clerkOrigin = decodeClerkFrontendApiOrigin(publishableKey);
  const apiOrigin = extractApiOrigin(apiBaseUrl);

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    `script-src ${uniqueSources(["'self'", clerkOrigin, 'https://challenges.cloudflare.com', 'https://*.protect.clerk.com'])}`,
    // Clerk fraud/bot protection uses non-standard ports on protect.clerk.com;
    // include Clerk telemetry (defense-in-depth alongside telemetry={false}) and img.clerk.com fetches
    `connect-src ${uniqueSources([
      "'self'",
      apiOrigin,
      clerkOrigin,
      'https://*.protect.clerk.com:*',
      'https://clerk-telemetry.com',
      'https://*.clerk-telemetry.com',
      'https://img.clerk.com',
    ])}`,
    "worker-src 'self' blob:",
    // blob: is required for Clerk UserProfile avatar upload previews
    "img-src 'self' https://img.clerk.com https://*.finalfantasyxiv.com data: blob:",
    // Clerk injects runtime styles for its modal components
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    'frame-src https://challenges.cloudflare.com https://*.protect.clerk.com',
  ];

  if (includeFrameAncestors) {
    directives.push("frame-ancestors 'none'");
  }

  return directives.join('; ');
}

/**
 * Generates a static-host `_headers` file for hosts that consume Netlify-style `_headers`
 * (Netlify, Cloudflare Pages).
 * Note: Render Static Sites ignores `_headers` files — configure HTTP response headers
 * (`Content-Security-Policy` with `frame-ancestors 'none'`, `X-Frame-Options: DENY`,
 * `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`) in the
 * Render Dashboard Headers tab instead.
 */
export function buildStaticHeadersFile(cspHeader: string): string {
  return [
    '/*',
    `  Content-Security-Policy: ${cspHeader}`,
    '  X-Content-Type-Options: nosniff',
    '  X-Frame-Options: DENY',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  Permissions-Policy: camera=(), microphone=(), geolocation=()',
    '',
  ].join('\n');
}

/**
 * Checks production build env vars and returns human-readable warnings for unsafe values.
 */
export function validateProductionEnv({
  publishableKey,
  apiBaseUrl,
}: Pick<CspOptions, 'publishableKey' | 'apiBaseUrl'>): string[] {
  const warnings: string[] = [];
  const trimmedKey = publishableKey?.trim() ?? '';
  const trimmedApi = apiBaseUrl?.trim() ?? '';

  if (!trimmedKey) {
    warnings.push('VITE_CLERK_PUBLISHABLE_KEY is not set.');
  } else {
    if (trimmedKey.startsWith('pk_test_')) {
      warnings.push(
        'VITE_CLERK_PUBLISHABLE_KEY is a test key (pk_test_). Use a pk_live_ key for production deployments.'
      );
    }
    if (!decodeClerkFrontendApiOrigin(trimmedKey)) {
      warnings.push(
        'VITE_CLERK_PUBLISHABLE_KEY could not be decoded into a valid Clerk Frontend API origin; CSP will not allow Clerk scripts or requests.'
      );
    }
  }

  if (!trimmedApi) {
    warnings.push(
      'VITE_API_BASE_URL (or legacy VITE_ENVIRONMENT) is empty; API requests will target the same origin (/api). Set an https:// API URL if hosted separately.'
    );
  } else {
    if (!trimmedApi.startsWith('https://')) {
      warnings.push(
        `API base URL (${trimmedApi}) does not use https://. Bearer tokens should only be sent over HTTPS in production.`
      );
    }
    if (!extractApiOrigin(trimmedApi)) {
      warnings.push(
        `API base URL (${trimmedApi}) could not be parsed into a valid origin; CSP connect-src will not allow API requests.`
      );
    }
  }

  return warnings;
}
