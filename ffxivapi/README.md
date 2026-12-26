# ffxivapi — Lodestone Scraper Proxy

Lightweight Go HTTP proxy that scrapes FFXIV Lodestone character search pages and character profiles for **Rate My Warrior of Light**.

## Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` / `HEAD` | `/` | Public | Liveness probe (always returns `200 OK` so platform health checks never restart the container during Lodestone cooldowns; logged at `debug`) |
| `GET` / `HEAD` | `/status` | `X-Api-Key` | Throttle readiness check (`200 OK`, or `503 Service Unavailable` with `Retry-After` and `RATE LIMITED` during a Lodestone cooldown) |
| `GET` | `/character/search?name=<q>&world=<w>&page=<1..20>` | `X-Api-Key` | Single-page Lodestone search with positional name filtering and relevance ranking |
| `GET` | `/character/{id}` (optional `?summary=1` / `?summary=true`) | `X-Api-Key` | Character profile parsed from Lodestone (including dynamic job-tooltip parsing). With `?summary=1`, returns lightweight identity fields (`ID`, `Name`, `World`, `Avatar`, `ParsedAt`) while sharing the unified character cache entry |

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `FFXIVAPI_KEY` | *(required)* | Shared API key required via `X-Api-Key` header on all endpoints except `/`. Server refuses to start if unset or whitespace-only unless `FFXIVAPI_ALLOW_ANONYMOUS=true`. |
| `FFXIVAPI_ALLOW_ANONYMOUS` | `false` | Set to `true` to allow running without `FFXIVAPI_KEY` (local development only) |
| `FFXIVAPI_REGION` | `eu` | Lodestone region (`na`, `eu`, `jp`, `de`, `fr`) |
| `FFXIVAPI_SERVER` | *(derived)* | Explicit Lodestone base URL override (`http://` or `https://`) |
| `FFXIVAPI_MIN_INTERVAL_MS` | `1000` | Minimum delay between outgoing Lodestone requests (floor `100`) |
| `FFXIVAPI_MAX_CONCURRENT` | `2` | Maximum simultaneous in-flight Lodestone requests |

| `FFXIVAPI_BLOCK_PAUSE_SECONDS` | `600` | After a bot challenge, how long every outgoing Lodestone request is paused |

If the Lodestone answers with `202 Accepted` (an edge bot challenge instead of the page), the request is **not** retried: it is logged and returned as `503` with an `X-Lodestone-Blocked: 1` header so callers can show a clear message. All outgoing requests are then paused for `FFXIVAPI_BLOCK_PAUSE_SECONDS` (failing instantly with the same `503`) so our own traffic doesn't keep the server IP flagged; `/status` reports `503 BLOCKED` during the pause.
| `FFXIVAPI_NOCACHE` | `false` | Set to `true` to disable the 15-minute in-memory parsed-result LRU cache (up to 1,000 entries per cache for characters and search pages; concurrent cache misses are still coalesced via singleflight) |
| `FFXIVAPI_LOGLVL` | `info` | Log level (`debug`, `info`, `warn`, `error`) |
| `FFXIVAPI_LOGFMT` | `json` | Log output format (`json` or `text`) |

## Local Development

```bash
# Either pass a shared key (matching server EXTERNAL_API_KEY):
FFXIVAPI_KEY=dev-secret go run ./http/cmd

# Or explicitly allow unauthenticated requests locally:
FFXIVAPI_ALLOW_ANONYMOUS=true go run ./http/cmd
```
