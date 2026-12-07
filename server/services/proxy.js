const axios = require('axios');

// Helpers for talking to the ffxivapi scraper proxy and sharing its health status
const HEALTH_CACHE_MS = 10 * 60 * 1000;

let cachedProxyStatus = 'ONLINE';
let lastHealthCheckAt = 0;

const proxyBaseUrl = () => process.env.EXTERNAL_API_PROXY;

// Sends the shared secret when one is configured (must match FFXIVAPI_KEY on the proxy)
const proxyHeaders = () =>
    process.env.EXTERNAL_API_KEY ? { 'X-Api-Key': process.env.EXTERNAL_API_KEY } : {};

async function probeProxyHealth(timeoutMs = 5000) {
    const url = proxyBaseUrl();
    if (!url) {
        cachedProxyStatus = 'OFFLINE';
        lastHealthCheckAt = Date.now();
        return cachedProxyStatus;
    }

    try {
        const response = await axios.get(url, { timeout: timeoutMs });
        cachedProxyStatus = response.status === 200 ? 'ONLINE' : 'DEGRADED';
    } catch (error) {
        console.error(`Proxy health check: ${error.response?.status || error.message}`);
        cachedProxyStatus = error.response?.status === 429 ? 'RATE_LIMITED' : 'OFFLINE';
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
    checkProxyHealth,
    startProxyKeepAlive
};
