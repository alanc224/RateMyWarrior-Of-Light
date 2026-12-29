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
let localBlockStartedAt = 0;
let localBlockPauses = 0;
let lastBlockDurationSec = null;
let hydratedBlockFromDb = false;
let inFlightBlockHydration = null;

class ProxyHttpError extends Error {
    constructor(message, status, code = null, retryAfterSeconds = null) {
        super(message);
        this.status = status;
        // 'LODESTONE_BLOCKED' when the Lodestone answered with a bot challenge (never auto-retry)
        this.code = code;
        this.retryAfterSeconds = retryAfterSeconds;
    }
}

function getBlockRemainingSeconds() {
    const remainingMs = localBlockedUntil - Date.now();
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

function formatBlockedMessage(actionLabel, retryAfterSeconds) {
    const base = `The Lodestone is currently blocking ${actionLabel} from this site.`;
    if (typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0) {
        const mins = Math.max(1, Math.ceil(retryAfterSeconds / 60));
        return `${base} Try again in about ${mins} ${mins === 1 ? 'minute' : 'minutes'}.`;
    }
    return `${base} Please try again later.`;
}

// Releases the underlying socket when a response body is not going to be read
const discardBody = async (response) => {
    try {
        await response.body?.cancel();
    } catch {
        // Body already consumed or stream errored; nothing to release
    }
};

// const proxyBaseUrl = () => {
//     const raw = process.env.EXTERNAL_API_PROXY;
//     return typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
// };

const proxyBaseUrls = () => {
    const raws = [process.env.EXTERNAL_API_PROXY1, process.env.EXTERNAL_API_PROXY2];
    return raws
        .filter(raw => typeof raw === 'string')
        .map(raw => raw.trim().replace(/\/+$/, ''))
        .filter(Boolean);
};

// Sends the shared secret when one is configured (must match FFXIVAPI_KEY on the proxy)
// const proxyHeaders = () => (process.env.EXTERNAL_API_KEY ? { 'X-Api-Key': process.env.EXTERNAL_API_KEY } : {});

const proxyHeaders = () => (proxyBaseUrls().length > 0 ? { 'X-Api-Key': process.env.EXTERNAL_API_KEY } : {});

function parseBlockPauseMs(response) {
    const raw = response.headers.get('x-lodestone-block-seconds') || response.headers.get('retry-after') || '';
    const secs = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(secs) && secs > 0) {
        return Math.min(Math.max(secs * 1000, 1000), MAX_BLOCK_PAUSE_MS);
    }
    return DEFAULT_BLOCK_PAUSE_MS;
}

// Loads any active block pause and duration metrics from MongoDB once per process so a scraper or
// API restart doesn't poke the Lodestone while a block is still active or lose block start timing.
async function hydrateBlockState() {
    if (hydratedBlockFromDb || mongoose.connection.readyState !== 1) return;
    if (!inFlightBlockHydration) {
        inFlightBlockHydration = (async () => {
            try {
                const doc = await StatsModel.findOne(
                    {},
                    'lodestoneBlockedUntil lodestoneBlockStartedAt lodestoneBlockPauses lastBlockDurationSec'
                ).lean();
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
                if (doc?.lodestoneBlockStartedAt && !localBlockStartedAt) {
                    const startedMs = new Date(doc.lodestoneBlockStartedAt).getTime();
                    if (Number.isFinite(startedMs) && startedMs > 0) {
                        localBlockStartedAt = startedMs;
                    }
                }
                if (typeof doc?.lodestoneBlockPauses === 'number' && doc.lodestoneBlockPauses > localBlockPauses) {
                    localBlockPauses = doc.lodestoneBlockPauses;
                }
                if (typeof doc?.lastBlockDurationSec === 'number' && lastBlockDurationSec === null) {
                    lastBlockDurationSec = doc.lastBlockDurationSec;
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

function recordLodestoneBlock(pauseMs = DEFAULT_BLOCK_PAUSE_MS, { isNewUpstreamBlock = false } = {}) {
    const now = Date.now();
    const until = Math.max(localBlockedUntil, now + pauseMs);
    const pauseSeconds = Math.max(1, Math.ceil((until - now) / 1000));
    localBlockedUntil = until;
    hydratedBlockFromDb = true;
    cachedProxyStatus = 'BLOCKED';
    lastHealthCheckAt = now;

    if (isNewUpstreamBlock) {
        if (!localBlockStartedAt) {
            localBlockStartedAt = now;
            localBlockPauses = 1;
            logger.warn('lodestone_block_started', { pauseSeconds });
        } else {
            localBlockPauses += 1;
            logger.warn('lodestone_block_continued', {
                elapsedSeconds: Math.max(1, Math.round((now - localBlockStartedAt) / 1000)),
                pauses: localBlockPauses,
                pauseSeconds
            });
        }
    }

    if (mongoose.connection.readyState === 1) {
        const update = {
            $max: { lodestoneBlockedUntil: new Date(until) }
        };
        if (localBlockStartedAt) {
            update.$set = {
                lodestoneBlockStartedAt: new Date(localBlockStartedAt),
                lodestoneBlockPauses: localBlockPauses
            };
        }
        StatsModel.findOneAndUpdate({}, update, { upsert: true }).catch((error) => {
            logger.error('persist_block_state_failed', { error: error.message });
        });
    }
}

function recordLodestoneRecovery() {
    if (!localBlockStartedAt && localBlockedUntil === 0) return;
    const now = Date.now();
    const durationSeconds = localBlockStartedAt ? Math.max(1, Math.round((now - localBlockStartedAt) / 1000)) : null;
    const pauses = localBlockPauses || 1;

    if (durationSeconds !== null) {
        lastBlockDurationSec = durationSeconds;
        logger.info('lodestone_block_recovered', { durationSeconds, pauses });
    }

    localBlockedUntil = 0;
    localBlockStartedAt = 0;
    localBlockPauses = 0;
    cachedProxyStatus = 'ONLINE';
    lastHealthCheckAt = now;

    if (mongoose.connection.readyState === 1) {
        const $set = {
            lodestoneBlockedUntil: null,
            lodestoneBlockStartedAt: null,
            lodestoneBlockPauses: 0
        };
        if (durationSeconds !== null) {
            $set.lastBlockDurationSec = durationSeconds;
        }
        StatsModel.findOneAndUpdate({}, { $set }, { upsert: true }).catch((error) => {
            logger.error('persist_block_recovery_failed', { error: error.message });
        });
    }
}

async function fetchProxyJson(path, { params, timeoutMs = 30000 } = {}) {
    const bases = proxyBaseUrls();
    if (bases.length == 0) {
        throw new ProxyHttpError('proxies are not configured.', 0);
    }

    // await hydrateBlockState();
    // const remainingSec = getBlockRemainingSeconds();
    // if (remainingSec > 0) {
    //     throw new ProxyHttpError('Lodestone blocked the proxy request.', 503, 'LODESTONE_BLOCKED', remainingSec);
    // }

    // const url = new URL(`${base}${path.startsWith('/') ? path : `/${path}`}`);

    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const headers = proxyHeaders();
    let lastError = null;
    const rejected = [];

    // if (params) {
    //     for (const [k, v] of Object.entries(params)) {
    //         if (v !== undefined && v !== null) {
    //             url.searchParams.set(k, String(v));
    //         }
    //     }
    // }

    // const response = await fetch(url, {
    //     headers: proxyHeaders(),
    //     signal: AbortSignal.timeout(timeoutMs)
    // });

    // if (!response.ok) {
    //     await discardBody(response);
    //     const blocked = response.headers.get('x-lodestone-blocked') === '1';
    //     if (blocked) {
    //         recordLodestoneBlock(parseBlockPauseMs(response), { isNewUpstreamBlock: true });
    //     }
    //     throw new ProxyHttpError(
    //         blocked ? 'Lodestone blocked the proxy request.' : `Proxy responded with HTTP ${response.status}`,
    //         response.status,
    //         blocked ? 'LODESTONE_BLOCKED' : null,
    //         blocked ? getBlockRemainingSeconds() : null
    //     );
    // }

    for (const base of bases) {
        const url = new URL(`${base}${normalizedPath}`);
        if (params) {
            for (const [k, v] of Object.entries(params)) {
                if (v !== undefined && v !== null) {
                    url.searchParams.set(k, String(v));
                }
            }
        }

        try {
            const res = await fetch(url, {
                headers,
                signal: AbortSignal.timeout(timeoutMs)
            });

            if (!res.ok) {
                await discardBody(res);
                rejected.push({ url: base, code: res.status });
                lastError = new ProxyHttpError(`Proxy returned HTTP ${res.status}.`, res.status);
                continue;
            }

            let data;
            try {
                    data = await res.json();
                } catch {
                    rejected.push({ url: base, code: 502, reason: 'invalid JSON' });
                    lastError = new ProxyHttpError('Proxy returned invalid JSON.', 502);
                    continue;
                }
            if (rejected.length > 0) {
                console.warn('Rejected proxy URLs:', rejected);
            }
            console.log(`Proxy succeeded: ${base}`);
            recordLodestoneRecovery();
            return data;
        } catch (err) {
            const code = err?.cause?.code || err?.code || err?.name || 'NETWORK_ERROR';
            rejected.push({ url: base, code, reason: err?.message });
            lastError = err;
        }
    }
    console.error('All proxy URLs rejected:', rejected);
    throw lastError ?? new ProxyHttpError('All proxy base URLs failed.', 502);
    // if (!response) {
    //     throw lastError ?? new Error('All proxy base URLs failed');
    // }

    // recordLodestoneRecovery();

    // try {
    //     return await response.json();
    // } catch {
    //     throw new ProxyHttpError('Proxy returned invalid JSON.', 502);
    // }
}

async function runHealthProbe(timeoutMs) {
    const bases = proxyBaseUrls();
    if (bases.length === 0) {
        cachedProxyStatus = 'OFFLINE';
        lastHealthCheckAt = Date.now();
        return cachedProxyStatus;
    }

    await hydrateBlockState();

    const headers = proxyHeaders();
    const rejected = [];
    let sawBlocked = false;
    let blockedPauseMs;
    let sawRateLimited = false;
    let sawDegraded = false;

    for (const base of bases) {
        try {
            let response = await fetch(`${base}/status`, {
                headers,
                signal: AbortSignal.timeout(timeoutMs)
            });
            if (response.status === 404) {
                await discardBody(response);
                response = await fetch(base, {
                    signal: AbortSignal.timeout(timeoutMs)
                });
            }
            await discardBody(response);

            if (response.headers.get('x-lodestone-blocked') === '1') {
                sawBlocked = true;
                blockedPauseMs = parseBlockPauseMs(response);
                rejected.push({ url: base, code: response.status, reason: 'x-lodestone-blocked' });
                continue;
            }

            if (response.status === 200) {
                if (rejected.length > 0) {
                    console.warn('Health probe rejected URLs:', rejected);
                }
                console.log(`Health probe succeeded: ${base}`);
                cachedProxyStatus = Date.now() < localBlockedUntil ? 'BLOCKED' : 'ONLINE';
                lastHealthCheckAt = Date.now();
                return cachedProxyStatus;
            }

            rejected.push({ url: base, code: response.status });
            if (response.status === 429 || response.status === 503) {
                sawRateLimited = true;
            } else {
                sawDegraded = true;
            }
        } catch (error) {
            const code = error?.cause?.code || error?.code || error?.name || 'NETWORK_ERROR';
            rejected.push({ url: base, code, reason: error.message });
            logger.error('proxy_health_check_failed', { url: base, code, error: error.message });
        }
    }

    console.error('Health probe: all proxy URLs failed:', rejected);

    if (sawBlocked) {
        recordLodestoneBlock(blockedPauseMs);
    } else if (sawRateLimited) {
        cachedProxyStatus = 'RATE_LIMITED';
    } else if (sawDegraded) {
        cachedProxyStatus = 'DEGRADED';
    } else {
        cachedProxyStatus = 'OFFLINE';
    }

    lastHealthCheckAt = Date.now();
    return cachedProxyStatus;
}

// async function runHealthProbe(timeoutMs) {
//     const url = proxyBaseUrls();
//     if (url.length == 0) {
//         cachedProxyStatus = 'OFFLINE';
//         lastHealthCheckAt = Date.now();
//         return cachedProxyStatus;
//     }

//     try {
//         // Prefer the authenticated /status endpoint (reports Lodestone 429 cooldown without
//         // breaking Render's unauthenticated GET / liveness probe). Fall back to / on 404 for older builds.
//         let response = await fetch(`${url}/status`, {
//             headers: proxyHeaders(),
//             signal: AbortSignal.timeout(timeoutMs)
//         });
//         if (response.status === 404) {
//             await discardBody(response);
//             response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
//         }
//         await discardBody(response);
//         await hydrateBlockState();
//         if (response.headers.get('x-lodestone-blocked') === '1') {
//             recordLodestoneBlock(parseBlockPauseMs(response));
//             return cachedProxyStatus;
//         }
//         if (response.status === 200) {
//             cachedProxyStatus = Date.now() < localBlockedUntil ? 'BLOCKED' : 'ONLINE';
//         } else if (response.status === 429 || response.status === 503) {
//             cachedProxyStatus = 'RATE_LIMITED';
//         } else {
//             cachedProxyStatus = 'DEGRADED';
//         }
//     } catch (error) {
//         logger.error('proxy_health_check_failed', { error: error.message });
//         cachedProxyStatus = 'OFFLINE';
//     }
//     lastHealthCheckAt = Date.now();
//     return cachedProxyStatus;
// }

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
        bases = proxyBaseUrls();
        if (bases.length == 0) return;
        probeProxyHealth(7000);
    }, HEALTH_CACHE_MS);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    return timer;
}

function resetProxyBlockState() {
    localBlockedUntil = 0;
    localBlockStartedAt = 0;
    localBlockPauses = 0;
    lastBlockDurationSec = null;
    hydratedBlockFromDb = false;
    inFlightBlockHydration = null;
    cachedProxyStatus = 'ONLINE';
    lastHealthCheckAt = 0;
}

function getBlockMetrics() {
    return {
        blockRemainingSeconds: getBlockRemainingSeconds(),
        blockPauses: localBlockPauses,
        lastBlockDurationSec
    };
}

module.exports = {
    proxyBaseUrls,
    proxyHeaders,
    fetchProxyJson,
    ProxyHttpError,
    probeProxyHealth,
    checkProxyHealth,
    startProxyKeepAlive,
    formatBlockedMessage,
    getBlockRemainingSeconds,
    getBlockMetrics,
    getLodestoneBlockedUntil: () => localBlockedUntil,
    resetProxyBlockState
};
