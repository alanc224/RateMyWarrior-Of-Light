const crypto = require('crypto');

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function writeLog(level, msg, meta = {}) {
    const entry = {
        ts: new Date().toISOString(),
        level,
        msg,
        ...meta
    };
    const line = JSON.stringify(entry);
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
}

const logger = {
    info: (msg, meta) => writeLog('info', msg, meta),
    warn: (msg, meta) => writeLog('warn', msg, meta),
    error: (msg, meta) => writeLog('error', msg, meta)
};

// Attaches a per-request ID and logs structured JSON access lines on response completion
function requestLogger(req, res, next) {
    const incoming = req.headers['x-request-id'];
    const requestId =
        typeof incoming === 'string' && SAFE_REQUEST_ID_RE.test(incoming.trim())
            ? incoming.trim()
            : crypto.randomUUID();
    req.id = requestId;
    res.setHeader('X-Request-Id', requestId);

    const start = process.hrtime.bigint();
    res.on('finish', () => {
        if (req.path === '/health' && res.statusCode < 400) return;
        const latencyMs = Number(process.hrtime.bigint() - start) / 1e6;
        const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
        writeLog(level, 'http_request', {
            requestId,
            method: req.method,
            path: req.path,
            status: res.statusCode,
            latencyMs: Math.round(latencyMs * 10) / 10
        });
    });
    next();
}

module.exports = { logger, requestLogger };
