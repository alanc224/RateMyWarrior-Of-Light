# Rate My Warrior Of-Light
Project for CUNY Tech Prep

## Configuration

### Server (`server/.env`)
| Variable | Purpose |
|---|---|
| `MONGO_URI` | MongoDB connection string |
| `SALT` | Secret used to hash review authorship and votes. **Never change it** once reviews exist, or ownership and votes are lost |
| `ENVIRONMENT` | Front-end origin allowed by CORS (e.g. `https://ratemywarrior.example`) |
| `EXTERNAL_API_PROXY` | Base URL of the ffxivapi scraper proxy |
| `EXTERNAL_API_KEY` | Optional. Shared secret sent to the proxy as `X-Api-Key` (must match `FFXIVAPI_KEY`) |
| `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` | Clerk credentials |
| `CLERK_WEBHOOK_SECRET` | Signing secret for the Clerk webhook (`/api/webhooks/clerk`); subscribe to `user.created`, `user.updated` and `user.deleted` |
| `TRUST_PROXY` | Optional. Number of reverse-proxy hops in front of Express (defaults to `1`) |
| `PORT` | Optional, defaults to `5001` |

### Scraper proxy (`ffxivapi`)
> **Note:** `ffxivapi/` is a separate git repository (`nadiamoe/ffxivapi`) and is listed in the root `.gitignore`. Commit and push scraper changes from inside `ffxivapi/`.
| Variable | Purpose |
|---|---|
| `FFXIVAPI_KEY` | Optional. When set, every endpoint except the `/` health check requires this key in `X-Api-Key` |
| `FFXIVAPI_MIN_INTERVAL_MS` | Minimum gap between Lodestone requests across all searches (default `250`) |
| `FFXIVAPI_ENABLE_DOCS` | Set to any value to serve Swagger docs under `/doc` (off by default) |
| `FFXIVAPI_REGION`, `FFXIVAPI_SERVER`, `FFXIVAPI_NOCACHE`, `FFXIVAPI_LOGLVL`, `PORT` | As before |

## One-time migration: anonymize existing reviews
Reviews no longer store plain-text user IDs, and votes are stored as hashes. Existing data must be migrated once, using the production `MONGO_URI` and `SALT`:

```bash
cd server
npm run migrate:anonymize -- --dry-run   # shows how many reviews would change
npm run migrate:anonymize                # applies the change
```

Until it runs, votes cast before the upgrade won't show as "your vote" and can be cast again.

With `CLERK_SECRET_KEY` set, the script also copies every Clerk account into the `users` collection and drops votes cast by accounts that have since been deleted. Moderation reports use the `users` collection to show who wrote a reported review; accounts missing from it appear as "Unknown author".

After the migration, deleting an account (by an admin or through Clerk) removes that user's reviews and votes automatically.
