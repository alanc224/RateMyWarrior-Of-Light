// Helpers for talking to the ffxivapi scraper proxy using Node's native fetch
const HEALTH_CACHE_MS = 10 * 60 * 1000;

let cachedProxyStatus = 'ONLINE';
let lastHealthCheckAt = 0;

class ProxyHttpError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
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
        throw new ProxyHttpError(`Proxy responded with HTTP ${response.status}`, response.status);
    }

    try {
        return await response.json();
    } catch {
        throw new ProxyHttpError('Proxy returned invalid JSON.', 502);
    }
}

async function probeProxyHealth(timeoutMs = 5000) {
    const url = proxyBaseUrl();
    if (!url) {
        cachedProxyStatus = 'OFFLINE';
        lastHealthCheckAt = Date.now();
        return cachedProxyStatus;
    }

    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        await discardBody(response);
        if (response.status === 200) {
            cachedProxyStatus = 'ONLINE';
        } else if (response.status === 429 || response.status === 503) {
            cachedProxyStatus = 'RATE_LIMITED';
        } else {
            cachedProxyStatus = 'DEGRADED';
        }
    } catch (error) {
        console.error(`Proxy health check: ${error.message}`);
        cachedProxyStatus = 'OFFLINE';
    }
    lastHealthCheckAt = Date.now();
    return cachedProxyStatus;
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
    checkProxyHealth,
    startProxyKeepAlive
};
