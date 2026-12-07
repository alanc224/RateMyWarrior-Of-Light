# FFXIVAPI Scraper Proxy

Minimal Go HTTP proxy that scrapes FFXIV Lodestone character search and profile HTML into JSON for **Rate My Warrior of Light**.

## Key Features
- **Single-page Lodestone search (`?page=1`)**: Fetches one Lodestone page (50 results) per request instead of fanning out across 20 pages, reducing upstream Lodestone traffic by up to 20x.
- **In-memory cache with in-flight deduplication**: Caches HTTP `200` Lodestone responses (`CacheRoundTripper`, 15-minute TTL, FIFO eviction, 500-entry cap) and coalesces concurrent misses for the same URL.
- **Global request throttle**: `ThrottledRoundTripper` spaces outgoing Lodestone requests by at least `FFXIVAPI_MIN_INTERVAL_MS` (default `250ms`).
- **Dynamic job parsing**: Resolves active class/job names directly from the character page's `.character__level__list` tooltips rather than hardcoded CDN icon hashes.

## Configuration

| Variable | Purpose |
| --- | --- |
| `PORT` | Port to bind (defaults to `8080`, or first CLI arg) |
| `FFXIVAPI_KEY` | Optional shared secret required via `X-Api-Key` on all routes except `/` |
| `FFXIVAPI_REGION` | Lodestone region (`eu`, `na`, or `jp`; default `eu`) |
| `FFXIVAPI_SERVER` | Optional custom `http://` or `https://` Lodestone base URL |
| `FFXIVAPI_MIN_INTERVAL_MS` | Minimum interval in ms between Lodestone requests (default `250`) |
| `FFXIVAPI_NOCACHE` | Set to any non-empty value to disable in-memory response caching |
| `FFXIVAPI_LOGLVL` | Logrus log level (`debug`, `info`, `warn`, `error`; default `info`) |
| `FFXIVAPI_ENABLE_DOCS` | Set to any non-empty value to serve Swagger UI at `/doc` |

## Endpoints

- `GET /` — Health check (`200 OK`)
- `GET /character/search?name=<name>&world=<world>&page=<page>` — Returns `{ "results": [...], "page": 1, "totalPages": 3 }`
- `GET /character/{id}` — Returns character details (name, world, avatar, portrait, active job, FC, GC)

## Running Locally

```bash
go test ./...
go run ./http/cmd
```
