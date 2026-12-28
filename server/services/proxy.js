// Helpers for talking to the ffxivapi scraper proxy using Node's native fetch
const mongoose = require('mongoose');
const StatsModel = require('../models/stats');
const { logger } = require('../utils/logger');

const HEALTH_CACHE_MS = 10 * 60 * 1000;
const DEFAULT_BLOCK_PAUSE_MS = 10 * 60 * 1000;
const MAX_BLOCK_PAUSE_MS = 60 * 60 * 1000;

let cachedProxyStatus = 'ONLINE';
let lastHealthCheckAt = 0;
let inFlightHealthCheck = null;
let localBlockedUntil = 0;
let hydratedBlockFromDb = false;
let inFlightBlockHydration = null;

class ProxyHttpError extends Error {
    constructor(message, status, code = null) {
        super(message);
        this.status = status;
        // 'LODESTONE_BLOCKED' when the Lodestone answered with a bot challenge (never auto-retry)
        this.code = code;
    }
}

// Releases the underlying socket when a response body is not going to be read
const discardBody = async (response) => {
    try {
        await response.body?.cancel();
    } catch {
        // Body already consumed or stream errored; nothing to release
    }
};

const proxyBaseUrl = () => {
    const raw = process.env.EXTERNAL_API_PROXY;
    return typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
};

// Sends the shared secret when one is configured (must match FFXIVAPI_KEY on the proxy)
const proxyHeaders = () => (process.env.EXTERNAL_API_KEY ? { 'X-Api-Key': process.env.EXTERNAL_API_KEY } : {});

function parseBlockPauseMs(response) {
    const raw = response.headers.get('x-lodestone-block-seconds') || response.headers.get('retry-after') || '';
    const secs = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(secs) && secs > 0) {
        return Math.min(Math.max(secs * 1000, 1000), MAX_BLOCK_PAUSE_MS);
    }
    return DEFAULT_BLOCK_PAUSE_MS;
}

// Loads any active block pause from MongoDB once per process so a scraper or API restart doesn't
// poke the Lodestone while a block is still active.
async function hydrateBlockState() {
    if (hydratedBlockFromDb || mongoose.connection.readyState !== 1) return;
    if (!inFlightBlockHydration) {
        inFlightBlockHydration = (async () => {
            try {
                const doc = await StatsModel.findOne({}, 'lodestoneBlockedUntil').lean();
                hydratedBlockFromDb = true;
                if (doc?.lodestoneBlockedUntil) {
                    const untilMs = new Date(doc.lodestoneBlockedUntil).getTime();
                    if (Number.isFinite(untilMs) && untilMs > localBlockedUntil) {
                        localBlockedUntil = untilMs;
                    }
                    if (localBlockedUntil > Date.now()) {
                        cachedProxyStatus = 'BLOCKED';
                        lastHealthCheckAt = Date.now();
                    }
                }
            } catch (error) {
                logger.error('hydrate_block_state_failed', { error: error.message });
            } finally {
                inFlightBlockHydration = null;
            }
        })();
    }
    await inFlightBlockHydration;
}

function recordLodestoneBlock(pauseMs = DEFAULT_BLOCK_PAUSE_MS) {
    const until = Math.max(localBlockedUntil, Date.now() + pauseMs);
    localBlockedUntil = until;
    hydratedBlockFromDb = true;
    cachedProxyStatus = 'BLOCKED';
    lastHealthCheckAt = Date.now();

    if (mongoose.connection.readyState === 1) {
        StatsModel.findOneAndUpdate({}, { $max: { lodestoneBlockedUntil: new Date(until) } }, { upsert: true }).catch(
            (error) => {
                logger.error('persist_block_state_failed', { error: error.message });
            }
        );
    }
}

async function fetchProxyJson(path, { params, timeoutMs = 30000 } = {}) {
    const base = proxyBaseUrl();
    if (!base) {
        throw new ProxyHttpError('EXTERNAL_API_PROXY is not configured.', 0);
    }

    await hydrateBlockState();
    if (Date.now() < localBlockedUntil) {
        throw new ProxyHttpError('Lodestone blocked the proxy request.', 503, 'LODESTONE_BLOCKED');
    }

    const url = new URL(`${base}${path.startsWith('/') ? path : `/${path}`}`);
    if (params) {
        for (const [k, v] of Object.entries(params)) {
            if (v !== undefined && v !== null) {
                url.searchParams.set(k, String(v));
            }
        }
    }

    const response = await fetch(url, {
        headers: proxyHeaders(),
        signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
        await discardBody(response);
        const blocked = response.headers.get('x-lodestone-blocked') === '1';
        if (blocked) {
            recordLodestoneBlock(parseBlockPauseMs(response));
        }
        throw new ProxyHttpError(
            blocked ? 'Lodestone blocked the proxy request.' : `Proxy responded with HTTP ${response.status}`,
            response.status,
            blocked ? 'LODESTONE_BLOCKED' : null
        );
    }

    try {
        return await response.json();
    } catch {
        throw new ProxyHttpError('Proxy returned invalid JSON.', 502);
    }
}

async function runHealthProbe(timeoutMs) {
    const url = proxyBaseUrl();
    if (!url) {
        cachedProxyStatus = 'OFFLINE';
        lastHealthCheckAt = Date.now();
        return cachedProxyStatus;
    }

    try {
        // Prefer the authenticated /status endpoint (reports Lodestone 429 cooldown without
        // breaking Render's unauthenticated GET / liveness probe). Fall back to / on 404 for older builds.
        let response = await fetch(`${url}/status`, {
            headers: proxyHeaders(),
            signal: AbortSignal.timeout(timeoutMs)
        });
        if (response.status === 404) {
            await discardBody(response);
            response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        }
        await discardBody(response);
        await hydrateBlockState();
        if (response.headers.get('x-lodestone-blocked') === '1') {
            recordLodestoneBlock(parseBlockPauseMs(response));
            return cachedProxyStatus;
        }
        if (response.status === 200) {
            cachedProxyStatus = Date.now() < localBlockedUntil ? 'BLOCKED' : 'ONLINE';
        } else if (response.status === 429 || response.status === 503) {
            cachedProxyStatus = 'RATE_LIMITED';
        } else {
            cachedProxyStatus = 'DEGRADED';
        }
    } catch (error) {
        logger.error('proxy_health_check_failed', { error: error.message });
        cachedProxyStatus = 'OFFLINE';
    }
    lastHealthCheckAt = Date.now();
    return cachedProxyStatus;
}

async function probeProxyHealth(timeoutMs = 5000) {
    if (!inFlightHealthCheck) {
        inFlightHealthCheck = runHealthProbe(timeoutMs).finally(() => {
            inFlightHealthCheck = null;
        });
    }
    return inFlightHealthCheck;
}

async function checkProxyHealth() {
    await hydrateBlockState();
    if (Date.now() < localBlockedUntil) {
        return 'BLOCKED';
    }
    if (cachedProxyStatus !== 'BLOCKED' && Date.now() - lastHealthCheckAt < HEALTH_CACHE_MS) {
        return cachedProxyStatus;
    }
    return probeProxyHealth(3000);
}

// Keeps a sleeping proxy host awake and refreshes the cached health status at the same time
function startProxyKeepAlive() {
    const timer = setInterval(() => {
        if (!proxyBaseUrl()) return;
        probeProxyHealth(10000);
    }, HEALTH_CACHE_MS);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    return timer;
}

function resetProxyBlockState() {
    localBlockedUntil = 0;
    hydratedBlockFromDb = false;
    inFlightBlockHydration = null;
    cachedProxyStatus = 'ONLINE';
    lastHealthCheckAt = 0;
}

module.exports = {
    proxyBaseUrl,
    proxyHeaders,
    fetchProxyJson,
    ProxyHttpError,
    probeProxyHealth,
    checkProxyHealth,
    startProxyKeepAlive,
    getLodestoneBlockedUntil: () => localBlockedUntil,
    resetProxyBlockState
};
