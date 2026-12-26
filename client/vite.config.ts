import { defineConfig } from 'vitest/config';
import { loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { buildCspPolicy, buildStaticHeadersFile, validateProductionEnv } from './src/utils/csp';

function securityHeadersPlugin(env: Record<string, string>, mode: string): Plugin {
  const publishableKey = env.VITE_CLERK_PUBLISHABLE_KEY?.trim();
  const apiBaseUrl = env.VITE_API_BASE_URL?.trim() || env.VITE_ENVIRONMENT?.trim() || '';
  const strictProdEnv = env.STRICT_PROD_ENV === 'true';
  // Render Static Sites ignores Netlify-style `_headers` files and serves them publicly at /_headers;
  // configure HTTP security headers in the Render Dashboard Headers tab instead.
  // Opt in with EMIT_STATIC_HEADERS=true when deploying to Netlify or Cloudflare Pages.
  const emitStaticHeaders = env.EMIT_STATIC_HEADERS === 'true';

  return {
    name: 'rmwol-security-headers',
    apply: 'build',
    buildStart() {
      if (mode !== 'production') return;
      const warnings = validateProductionEnv({ publishableKey, apiBaseUrl });
      for (const message of warnings) {
        if (strictProdEnv) {
          this.error(message);
        } else {
          this.warn(message);
        }
      }
    },
    transformIndexHtml(html) {
      const metaCsp = buildCspPolicy({
        publishableKey,
        apiBaseUrl,
        includeFrameAncestors: false,
      });
      return {
        html,
        tags: [
          {
            tag: 'meta',
            attrs: {
              'http-equiv': 'Content-Security-Policy',
              content: metaCsp,
            },
            injectTo: 'head-prepend',
          },
        ],
      };
    },
    generateBundle() {
      if (!emitStaticHeaders) return;
      const headerCsp = buildCspPolicy({
        publishableKey,
        apiBaseUrl,
        includeFrameAncestors: true,
      });
      this.emitFile({
        type: 'asset',
        fileName: '_headers',
        source: buildStaticHeadersFile(headerCsp),
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');

  return {
    plugins: [react(), securityHeadersPlugin(env, mode)],
    server: {
      // Lets an unset VITE_ENVIRONMENT (same-origin /api requests) work against the local API in dev
      proxy: {
        '/api': {
          target: 'http://localhost:5001',
          changeOrigin: true,
        },
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('@clerk')) return 'clerk';
            if (
              /[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler|@tanstack)[\\/]/.test(
                id
              )
            ) {
              return 'vendor';
            }
            return undefined;
          },
        },
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
    },
  };
});
