// Helpers for talking to the ffxivapi scraper proxy using Node's native fetch
const mongoose = require('mongoose');
const StatsModel = require('../models/stats');
const { logger } = require('../utils/logger');

const HEALTH_CACHE_MS = 7 * 60 * 1000;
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
let hasStaleDbBlock = false;
let inFlightBlockHydration = null;
const perProxyBlockedUntil = new Map();
let nextProxyIndex = 0;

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

const PROXY_ENV_KEY_RE = /^EXTERNAL_API_PROXY(\d+)$/;

const proxyBaseUrls = () => {
    const urls = Object.keys(process.env)
        .map((key) => {
            const match = PROXY_ENV_KEY_RE.exec(key);
            return match ? { key, index: Number(match[1]) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.index - b.index)
        .map(({ key }) => process.env[key])
        .filter((raw) => typeof raw === 'string')
        .map((raw) => raw.trim().replace(/\/+$/, ''))
        .filter(Boolean);
    return [...new Set(urls)];
};

function orderBasesRoundRobin(bases) {
    if (bases.length <= 1) return bases;
    const now = Date.now();
    let startIndex = nextProxyIndex % bases.length;
    for (let i = 0; i < bases.length; i++) {
        const candidate = (startIndex + i) % bases.length;
        if ((perProxyBlockedUntil.get(bases[candidate]) || 0) <= now) {
            startIndex = candidate;
            break;
        }
    }
    nextProxyIndex = (startIndex + 1) % bases.length;
    return bases.slice(startIndex).concat(bases.slice(0, startIndex));
}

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

function blockAppliesToAllBases(doc, bases) {
    if (bases.length === 0) return false;
    const blockedList = Array.isArray(doc?.lodestoneBlockedProxies)
        ? doc.lodestoneBlockedProxies.filter((u) => typeof u === 'string' && u.trim())
        : [];
    // Legacy Stats docs written before multi-proxy support had no proxy list:
    // honor them in single-proxy mode, but don't let an old single-proxy block lock out a backup proxy.
    if (blockedList.length === 0) {
        return bases.length === 1;
    }
    const blockedSet = new Set(blockedList);
    return bases.every((base) => blockedSet.has(base));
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
                    'lodestoneBlockedUntil lodestoneBlockedProxies lodestoneBlockStartedAt lodestoneBlockPauses lastBlockDurationSec'
                ).lean();
                hydratedBlockFromDb = true;
                if (doc?.lodestoneBlockedUntil) {
                    const untilMs = new Date(doc.lodestoneBlockedUntil).getTime();
                    const bases = proxyBaseUrls();
                    if (Number.isFinite(untilMs) && untilMs > Date.now()) {
                        if (blockAppliesToAllBases(doc, bases)) {
                            if (untilMs > localBlockedUntil) {
                                localBlockedUntil = untilMs;
                            }
                            cachedProxyStatus = 'BLOCKED';
                            lastHealthCheckAt = Date.now();
                        } else {
                            hasStaleDbBlock = true;
                            logger.info('ignored_stale_proxy_block_state', {
                                configuredProxies: bases.length,
                                persistedBlockedProxies: Array.isArray(doc.lodestoneBlockedProxies)
                                    ? doc.lodestoneBlockedProxies.length
                                    : 0
                            });
                        }
                    }
                }
                if (doc?.lodestoneBlockStartedAt && !localBlockStartedAt && !hasStaleDbBlock) {
                    const startedMs = new Date(doc.lodestoneBlockStartedAt).getTime();
                    if (Number.isFinite(startedMs) && startedMs > 0) {
                        localBlockStartedAt = startedMs;
                    }
                }
                if (
                    typeof doc?.lodestoneBlockPauses === 'number' &&
                    doc.lodestoneBlockPauses > localBlockPauses &&
                    !hasStaleDbBlock
                ) {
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

function recordLodestoneBlock(
    pauseMs = DEFAULT_BLOCK_PAUSE_MS,
    { isNewUpstreamBlock = false, blockedBases = proxyBaseUrls() } = {}
) {
    const now = Date.now();
    const until = Math.max(localBlockedUntil, now + pauseMs);
    const pauseSeconds = Math.max(1, Math.ceil((until - now) / 1000));
    localBlockedUntil = until;
    hydratedBlockFromDb = true;
    hasStaleDbBlock = false;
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
        const normalizedBases = Array.isArray(blockedBases) ? blockedBases.filter(Boolean) : [];
        const $set = {};
        if (normalizedBases.length > 0) {
            $set.lodestoneBlockedProxies = normalizedBases;
        }
        if (localBlockStartedAt) {
            $set.lodestoneBlockStartedAt = new Date(localBlockStartedAt);
            $set.lodestoneBlockPauses = localBlockPauses;
        }
        const update = {
            $max: { lodestoneBlockedUntil: new Date(until) },
            ...(Object.keys($set).length > 0 ? { $set } : {})
        };
        StatsModel.findOneAndUpdate({}, update, { upsert: true }).catch((error) => {
            logger.error('persist_block_state_failed', { error: error.message });
        });
    }
}

function recordLodestoneRecovery() {
    if (!localBlockStartedAt && localBlockedUntil === 0 && !hasStaleDbBlock) return;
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
    hasStaleDbBlock = false;
    cachedProxyStatus = 'ONLINE';
    lastHealthCheckAt = now;

    if (mongoose.connection.readyState === 1) {
        const $set = {
            lodestoneBlockedUntil: null,
            lodestoneBlockedProxies: [],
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
    if (bases.length === 0) {
        throw new ProxyHttpError('Proxies are not configured.', 0);
    }

    await hydrateBlockState();
    const remainingSec = getBlockRemainingSeconds();
    if (remainingSec > 0) {
        logger.warn('proxy_request_blocked_cached', { remainingSec, configuredProxies: bases.length });
        throw new ProxyHttpError('Lodestone blocked the proxy request.', 503, 'LODESTONE_BLOCKED', remainingSec);
    }

    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const headers = proxyHeaders();
    const orderedBases = orderBasesRoundRobin(bases);
    let lastError = null;
    const rejected = [];
    let blockedCount = 0;
    let minBlockedPauseMs = Infinity;

    for (const base of orderedBases) {
        const proxyBlockedUntil = perProxyBlockedUntil.get(base) || 0;
        if (proxyBlockedUntil > Date.now()) {
            blockedCount += 1;
            minBlockedPauseMs = Math.min(minBlockedPauseMs, proxyBlockedUntil - Date.now());
            rejected.push({ url: base, code: 503, reason: 'cached-lodestone-block' });
            lastError = new ProxyHttpError('Lodestone blocked the proxy request.', 503, 'LODESTONE_BLOCKED');
            continue;
        }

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
                const blocked = res.headers.get('x-lodestone-blocked') === '1';
                if (blocked) {
                    const pauseMs = parseBlockPauseMs(res);
                    perProxyBlockedUntil.set(base, Date.now() + pauseMs);
                    blockedCount += 1;
                    minBlockedPauseMs = Math.min(minBlockedPauseMs, pauseMs);
                    rejected.push({ url: base, code: res.status, reason: 'x-lodestone-blocked' });
                    lastError = new ProxyHttpError(
                        'Lodestone blocked the proxy request.',
                        res.status,
                        'LODESTONE_BLOCKED'
                    );
                    continue;
                }
                if (res.status === 400 || res.status === 404) {
                    throw new ProxyHttpError(`Proxy responded with HTTP ${res.status}`, res.status);
                }
                rejected.push({ url: base, code: res.status });
                lastError = new ProxyHttpError(`Proxy responded with HTTP ${res.status}`, res.status);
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

            perProxyBlockedUntil.delete(base);
            if (rejected.length > 0) {
                const succeededIndex = bases.indexOf(base);
                if (succeededIndex !== -1 && nextProxyIndex === succeededIndex) {
                    nextProxyIndex = (succeededIndex + 1) % bases.length;
                }
                logger.warn('proxy_failover_succeeded', { url: base, rejected });
            }
            recordLodestoneRecovery();
            return data;
        } catch (err) {
            if (err instanceof ProxyHttpError && (err.status === 400 || err.status === 404)) {
                throw err;
            }
            const code = err?.cause?.code || err?.code || err?.name || 'NETWORK_ERROR';
            rejected.push({ url: base, code, reason: err?.message });
            lastError = err;
        }
    }

    logger.error('proxy_all_failed', { rejected });

    if (blockedCount === bases.length) {
        recordLodestoneBlock(minBlockedPauseMs, { isNewUpstreamBlock: true, blockedBases: bases });
        throw new ProxyHttpError(
            'Lodestone blocked the proxy request.',
            503,
            'LODESTONE_BLOCKED',
            getBlockRemainingSeconds()
        );
    }

    throw lastError ?? new ProxyHttpError('All proxy base URLs failed.', 502);
}

async function probeSingleProxy(base, headers, timeoutMs) {
    try {
        // Prefer the authenticated /status endpoint (reports Lodestone 429 cooldown without
        // breaking Render's unauthenticated GET / liveness probe). Fall back to / on 404 for older builds.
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
            return {
                base,
                state: 'BLOCKED',
                code: response.status,
                reason: 'x-lodestone-blocked',
                pauseMs: parseBlockPauseMs(response)
            };
        }

        if (response.status === 200) {
            return { base, state: 'ONLINE', code: 200 };
        }

        return {
            base,
            state: response.status === 429 || response.status === 503 ? 'RATE_LIMITED' : 'DEGRADED',
            code: response.status
        };
    } catch (error) {
        const code = error?.cause?.code || error?.code || error?.name || 'NETWORK_ERROR';
        logger.error('proxy_health_check_failed', { url: base, code, error: error.message });
        return { base, state: 'OFFLINE', code, reason: error.message };
    }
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
    const results = await Promise.all(bases.map((base) => probeSingleProxy(base, headers, timeoutMs)));

    for (const r of results) {
        if (r.state === 'BLOCKED') {
            perProxyBlockedUntil.set(r.base, Date.now() + r.pauseMs);
        } else if (r.state === 'ONLINE') {
            perProxyBlockedUntil.delete(r.base);
        }
    }

    const online = results.filter((r) => r.state === 'ONLINE');
    const rejected = results
        .filter((r) => r.state !== 'ONLINE')
        .map(({ base, code, reason }) => ({ url: base, code, ...(reason ? { reason } : {}) }));

    if (online.length > 0) {
        if (rejected.length > 0) {
            logger.warn('proxy_health_partial_failure', { rejected });
        }
        cachedProxyStatus = Date.now() < localBlockedUntil ? 'BLOCKED' : 'ONLINE';
        lastHealthCheckAt = Date.now();
        return cachedProxyStatus;
    }

    logger.error('proxy_health_all_failed', { rejected });

    const allBlocked = results.every((r) => r.state === 'BLOCKED');
    if (allBlocked) {
        const minPauseMs = Math.min(...results.map((r) => r.pauseMs));
        recordLodestoneBlock(minPauseMs, { blockedBases: bases });
    } else if (results.some((r) => r.state === 'BLOCKED')) {
        cachedProxyStatus = 'BLOCKED';
    } else if (results.some((r) => r.state === 'RATE_LIMITED')) {
        cachedProxyStatus = 'RATE_LIMITED';
    } else if (results.some((r) => r.state === 'DEGRADED')) {
        cachedProxyStatus = 'DEGRADED';
    } else {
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

// Keeps sleeping proxy hosts awake and refreshes the cached health status at the same time
function startProxyKeepAlive() {
    const tick = () => {
        const bases = proxyBaseUrls();
        if (bases.length === 0) return;
        probeProxyHealth(10000).catch((err) => {
            logger.error('proxy_keepalive_failed', { error: err?.message || String(err) });
        });
    };

    tick();
    const timer = setInterval(tick, HEALTH_CACHE_MS);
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
    hasStaleDbBlock = false;
    inFlightBlockHydration = null;
    perProxyBlockedUntil.clear();
    nextProxyIndex = 0;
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
