# Rate My Warrior Of-Light

Project for CUNY Tech Prep. A site for rating and reviewing Final Fantasy XIV characters.

## Architecture

```
React client (client/)  ->  Express API (server/)  ->  ffxivapi Go scraper (ffxivapi/)  ->  FFXIV Lodestone
                                   |
                              MongoDB Atlas, Clerk (auth + webhooks)
```

- **client/**: React 19 + Vite + TypeScript, with Clerk for sign-in.
- **server/**: Express 5 + Mongoose. Handles reviews, votes, reports, moderation and character caching.
- **ffxivapi/**: Go service that scrapes Lodestone character pages and search results. It throttles and caches its upstream requests.

## Local development

1. **Scraper**
   ```sh
   cd ffxivapi
   # Either provide a shared API key (matching server EXTERNAL_API_KEY):
   FFXIVAPI_KEY=<shared-secret> go run ./http/cmd
   # Or explicitly opt in to unauthenticated local dev:
   FFXIVAPI_ALLOW_ANONYMOUS=true go run ./http/cmd
   ```
   It listens on port 8080 by default and refuses to start without `FFXIVAPI_KEY` unless `FFXIVAPI_ALLOW_ANONYMOUS=true`.
2. **API**
   ```sh
   cd server
   cp .env.example .env   # then fill in the values
   npm install
   npm start
   ```
   It listens on port 5001.
3. **Client**
   ```sh
   cd client
   cp .env.example .env   # then fill in the values
   npm install
   npm run dev
   ```
   It runs on port 5173 and proxies `/api` to localhost:5001.

## Environment variables

Everything is documented in [server/.env.example](server/.env.example) and [client/.env.example](client/.env.example).

Key points:
- `SALT` hashes reviewer and vote identities (HMAC-SHA256 v2). Do **not** overwrite it directly after launch; to rotate a v2 key, move the old key to `SALT_V2_PREV` + set the new key in `SALT` and run `npm run migrate:hashes` (which also migrates/backfills `UserVote`). For legacy v1 SHA-256 upgrades, set `SALT_V1=<old>` until `ALLOW_LEGACY_HASHES=false`.
- `EXTERNAL_API_KEY` (server) and `FFXIVAPI_KEY` (scraper) must match. The scraper fails closed unless `FFXIVAPI_ALLOW_ANONYMOUS=true` is set, and Express requires `EXTERNAL_API_KEY` and `CLERK_WEBHOOK_SECRET` when `NODE_ENV=production`.
- `TRUST_PROXY` must match your hosting setup (avoid `true`; use an exact hop count such as `1` or `0`). Set `RATE_LIMIT_STORE=mongo` if running more than one server instance.
- Production client builds (`npm run build`) automatically inject a Clerk + Lodestone `Content-Security-Policy` `<meta>` tag into `dist/index.html` (and optionally emit a Netlify/Cloudflare `dist/_headers` file when `EMIT_STATIC_HEADERS=true`). On **Render Static Sites** (which ignore `_headers`), configure HTTP response headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Content-Security-Policy` with `frame-ancestors 'none'`) in the Render Dashboard Headers tab. Set `STRICT_PROD_ENV=true` in CI to fail builds that use `pk_test_` or non-HTTPS API URLs.

## Tests

```sh
cd server   && npm test
cd client   && npm test
cd ffxivapi && go test ./...
```

## Migrations & Production Indexes

- `cd server && npm run db:sync-indexes` syncs all MongoDB indexes explicitly (Mongoose `autoIndex` is disabled in `NODE_ENV=production`).
- `cd server && npm run migrate:character-index -- --dry-run` backfills lowercase autocomplete index fields on existing characters.
- `cd server && npm run migrate:anonymize -- --dry-run` removes legacy identifying fields (raw user IDs in reviews and votes, `globalUserHash` on users, and `reviewOwnerUsername` on reports).
- `cd server && npm run migrate:hashes -- --dry-run` upgrades legacy v1 SHA-256 review/vote hashes to v2 HMAC-SHA256, rotates `SALT_V2_PREV` → `SALT`, and backfills/rotates `UserVote`. Run without `--dry-run` to apply.
