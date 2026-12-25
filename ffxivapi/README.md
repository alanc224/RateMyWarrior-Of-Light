# ffxivapi — Lodestone Scraper Proxy

Lightweight Go HTTP proxy that scrapes FFXIV Lodestone character search pages and character profiles for **Rate My Warrior of Light**.

## Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` / `HEAD` | `/` | Public | Health check (`OK`) |
| `GET` | `/character/search?name=<q>&world=<w>&page=<1..20>` | `X-Api-Key` | Single-page Lodestone search with positional name filtering and relevance ranking |
| `GET` | `/character/{id}` | `X-Api-Key` | Character profile parsed from Lodestone (including dynamic job-tooltip parsing) |

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `FFXIVAPI_KEY` | *(required)* | Shared API key required via `X-Api-Key` header on all endpoints except `/`. Server refuses to start if unset unless `FFXIVAPI_ALLOW_ANONYMOUS=true`. |
| `FFXIVAPI_ALLOW_ANONYMOUS` | `false` | Set to `true` to allow running without `FFXIVAPI_KEY` (local development only) |
| `FFXIVAPI_REGION` | `eu` | Lodestone region (`na`, `eu`, `jp`, `de`, `fr`) |
| `FFXIVAPI_SERVER` | *(derived)* | Explicit Lodestone base URL override (`http://` or `https://`) |
| `FFXIVAPI_MIN_INTERVAL_MS` | `250` | Minimum delay between outgoing Lodestone requests |
| `FFXIVAPI_NOCACHE` | `false` | Set to `true` to disable the 15-minute gzip-compressed in-memory response cache |
| `FFXIVAPI_LOGLVL` | `info` | Log level (`debug`, `info`, `warn`, `error`) |

## Local Development

```bash
# Either pass a shared key (matching server EXTERNAL_API_KEY):
FFXIVAPI_KEY=dev-secret go run ./http/cmd

# Or explicitly allow unauthenticated requests locally:
FFXIVAPI_ALLOW_ANONYMOUS=true go run ./http/cmd
```
