// Helpers for talking to the ffxivapi scraper proxy using Node's native fetch
const { logger } = require('../utils/logger');

const HEALTH_CACHE_MS = 10 * 60 * 1000;

let cachedProxyStatus = 'ONLINE';
let lastHealthCheckAt = 0;
let inFlightHealthCheck = null;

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

async function fetchProxyJson(path, { params, timeoutMs = 30000 } = {}) {
    const base = proxyBaseUrl();
    if (!base) {
        throw new ProxyHttpError('EXTERNAL_API_PROXY is not configured.', 0);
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
        if (response.status === 200) {
            cachedProxyStatus = 'ONLINE';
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
    if (Date.now() - lastHealthCheckAt < HEALTH_CACHE_MS) {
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

module.exports = {
    proxyBaseUrl,
    proxyHeaders,
    fetchProxyJson,
    ProxyHttpError,
    probeProxyHealth,
    checkProxyHealth,
    startProxyKeepAlive
};
