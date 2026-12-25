export interface CspOptions {
  publishableKey?: string;
  apiBaseUrl?: string;
  includeFrameAncestors?: boolean;
}

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
const ORIGIN_RE = /^(https?):\/\/([a-z0-9.-]+|\[[0-9a-f:]+\])(?::(\d{1,5}))?(?:[/?#]|$)/i;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeBase64Ascii(input: string): string | null {
  const clean = input.replace(/=+$/, '');
  if (!clean || clean.length % 4 === 1) return null;

  let bits = 0;
  let bitCount = 0;
  let out = '';

  for (let i = 0; i < clean.length; i++) {
    const val = BASE64_ALPHABET.indexOf(clean[i]);
    if (val === -1) return null;
    bits = (bits << 6) | val;
    bitCount += 6;
    if (bitCount >= 8) {
      bitCount -= 8;
      out += String.fromCharCode((bits >> bitCount) & 0xff);
    }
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
 * Extracts `scheme://host[:port]` from an API base URL (e.g. VITE_ENVIRONMENT).
 */
export function extractApiOrigin(apiBaseUrl?: string): string | null {
  if (!apiBaseUrl || !apiBaseUrl.trim()) return null;
  const match = ORIGIN_RE.exec(apiBaseUrl.trim());
  if (!match) return null;

  const scheme = match[1].toLowerCase();
  const host = match[2].toLowerCase();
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
    // Clerk fraud/bot protection uses non-standard ports on protect.clerk.com
    `connect-src ${uniqueSources(["'self'", apiOrigin, clerkOrigin, 'https://*.protect.clerk.com:*'])}`,
    "worker-src 'self' blob:",
    "img-src 'self' https://img.clerk.com https://*.finalfantasyxiv.com data:",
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
 * Generates a static-host `_headers` file (Netlify, Cloudflare Pages, Render Static Sites).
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
  } else if (trimmedKey.startsWith('pk_test_')) {
    warnings.push(
      'VITE_CLERK_PUBLISHABLE_KEY is a test key (pk_test_). Use a pk_live_ key for production deployments.'
    );
  }

  if (!trimmedApi) {
    warnings.push(
      'VITE_API_BASE_URL (or legacy VITE_ENVIRONMENT) is empty; API requests will target the same origin (/api). Set an https:// API URL if hosted separately.'
    );
  } else if (!trimmedApi.startsWith('https://')) {
    warnings.push(
      `API base URL (${trimmedApi}) does not use https://. Bearer tokens should only be sent over HTTPS in production.`
    );
  }

  return warnings;
}
