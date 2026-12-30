require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const { clerkMiddleware } = require('@clerk/express');

const clerkWebhookRoute = require('./routes/clerkWebhook');
const characterRoutes = require('./routes/characterRoutes');
const reviewRoutes = require('./routes/reviewRoutes');
const playerRoutes = require('./routes/playerRoutes');
const reportRoutes = require('./routes/reportRoutes');
const modRoutes = require('./routes/modRoutes');
const adminRoutes = require('./routes/adminRoutes');
const { requireRole } = require('./middleware/auth');
const { apiLimiter, webhookLimiter, getRateLimitStoreMode } = require('./middleware/rateLimits');
const { startProxyKeepAlive } = require('./services/proxy');
const { flushStats, startStatsFlusher } = require('./services/searchCache');
const { startCharacterPruner } = require('./services/characters');
const { drainBackgroundSweeps } = require('./services/reviews');
const { logger, requestLogger } = require('./utils/logger');

function parseTrustProxy(raw) {
    if (raw === undefined) return 1;
    const trimmed = String(raw).trim();
    if (trimmed === '') return 1;
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const lower = trimmed.toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
    return trimmed;
}

const app = express();
app.disable('x-powered-by');
const resolvedTrustProxy = parseTrustProxy(process.env.TRUST_PROXY);
app.set('trust proxy', resolvedTrustProxy);

const mongoURI = process.env.MONGO_URI;
const PORT = process.env.PORT || 5001;
const SHUTDOWN_FORCE_EXIT_MS = 15 * 1000;
let inFlightMongoConnect = null;

async function ensureMongoConnected() {
    if (mongoose.connection.readyState === 1) return;
    if (!mongoURI) {
        throw new Error('MONGO_URI is not configured.');
    }
    if (!inFlightMongoConnect) {
        inFlightMongoConnect = mongoose
            .connect(mongoURI, {
                // Avoid building indexes during live production traffic; run `npm run db:sync-indexes` on deploy
                autoIndex: process.env.NODE_ENV !== 'production'
            })
            .then(() => {
                logger.info('mongodb_connected');
            })
            .catch((err) => {
                logger.error('mongodb_connect_failed', { error: err.message });
                throw err;
            })
            .finally(() => {
                inFlightMongoConnect = null;
            });
    }
    await inFlightMongoConnect;
}

// Basic defensive HTTP headers on all API responses
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    if (req.secure) {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
});

app.use(requestLogger);

const allowedOrigin =
    typeof process.env.ENVIRONMENT === 'string' ? process.env.ENVIRONMENT.trim().replace(/\/+$/, '') : '';

// Only the front-end origin may call this API from a browser
app.use(
    cors({
        origin: allowedOrigin ? [allowedOrigin] : [],
        credentials: true,
        allowedHeaders: ['Content-Type', 'Authorization']
    })
);

app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

// On serverless runtimes (e.g. Vercel), start() does not run; connect MongoDB lazily on API requests
if (process.env.VERCEL) {
    app.use('/api', async (req, res, next) => {
        try {
            await ensureMongoConnected();
            next();
        } catch (err) {
            next(err);
        }
    });
}

// Webhook must be mounted before express.json() so svix can verify the raw request body
app.use('/api/webhooks/clerk', webhookLimiter, clerkWebhookRoute);

// Rate-limit flooded IPs before JSON parsing and JWT verification
app.use('/api', apiLimiter);
app.use(express.json({ limit: '32kb' }));
app.use(clerkMiddleware(allowedOrigin ? { authorizedParties: [allowedOrigin] } : {}));

app.use('/api/characters', characterRoutes);
app.use('/api/players', playerRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/mod', requireRole('mod', 'admin'), modRoutes);
app.use('/api/admin', requireRole('admin'), adminRoutes);

// Centralized Express 5 error handler (handles malformed JSON, exposed errors, and unexpected rejections)
app.use((err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }
    if (err?.type === 'entity.parse.failed') {
        return res.status(400).json({ error: 'Invalid JSON request body.' });
    }
    if (err?.type === 'entity.too.large') {
        return res.status(413).json({ error: 'Request payload is too large.' });
    }
    if (err?.expose && Number.isInteger(err.status) && err.status >= 400 && err.status < 600) {
        return res.status(err.status).json({
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.retryAfterSeconds ? { retryAfterSeconds: err.retryAfterSeconds } : {})
        });
    }
    logger.error('unhandled_server_error', {
        requestId: req.id,
        method: req.method,
        path: req.path,
        error: err?.message || String(err)
    });
    res.status(500).json({ error: 'Internal server error.' });
});

function validateEnv(env = process.env) {
    const isProd = env.NODE_ENV === 'production';
    const required = isProd
        ? [
              'MONGO_URI',
              'SALT',
              'CLERK_SECRET_KEY',
              'ENVIRONMENT',
              'EXTERNAL_API_PROXY1',
              'EXTERNAL_API_PROXY2',
              'EXTERNAL_API_KEY',
              'CLERK_WEBHOOK_SECRET'
          ]
        : ['MONGO_URI', 'SALT', 'CLERK_SECRET_KEY'];

    const missingRequired = required.filter((k) => !env[k]);
    if (missingRequired.length > 0) {
        logger.error('missing_required_env', { vars: missingRequired });
        process.exit(1);
    }

    if (!isProd) {
        const missingRecommended = [
            'ENVIRONMENT',
            'EXTERNAL_API_PROXY1',
            'EXTERNAL_API_PROXY2',
            'CLERK_WEBHOOK_SECRET',
            'EXTERNAL_API_KEY'
        ].filter((k) => !env[k]);
        if (missingRecommended.length > 0) {
            logger.warn('missing_recommended_env', { vars: missingRecommended });
        }
    }

    if (isProd && String(env.CLERK_SECRET_KEY || '').startsWith('sk_test_')) {
        logger.warn('clerk_test_key_in_production');
    }

    const trustProxy = parseTrustProxy(env.TRUST_PROXY);
    if (trustProxy === true) {
        logger.warn('trust_proxy_permissive', {
            detail: 'TRUST_PROXY=true trusts every X-Forwarded-For hop; set an explicit hop count (e.g. 1).'
        });
    } else if (isProd && (env.TRUST_PROXY === undefined || String(env.TRUST_PROXY).trim() === '')) {
        logger.warn('trust_proxy_unset_in_production', { defaultHops: 1 });
    }
}

async function start() {
    validateEnv();
    logger.info('server_config', {
        trustProxy: resolvedTrustProxy,
        rateLimitStore: getRateLimitStoreMode()
    });

    try {
        await ensureMongoConnected();
    } catch {
        process.exit(1);
    }

    const server = app.listen(PORT, () => logger.info('server_listening', { port: PORT }));
    const keepAliveTimer = startProxyKeepAlive();
    const statsTimer = startStatsFlusher();
    const stopPruner = startCharacterPruner();

    let shuttingDown = false;
    const shutdown = (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info('shutdown_started', { signal });
        clearInterval(keepAliveTimer);
        clearInterval(statsTimer);
        stopPruner();

        const forceExit = setTimeout(() => {
            logger.error('shutdown_forced_timeout');
            process.exit(1);
        }, SHUTDOWN_FORCE_EXIT_MS);
        if (typeof forceExit.unref === 'function') forceExit.unref();

        server.close(async () => {
            await flushStats();
            await drainBackgroundSweeps().catch(() => {});
            await mongoose.disconnect().catch(() => {});
            clearTimeout(forceExit);
            process.exit(0);
        });
    };

    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
    start();
}

module.exports = { app, parseTrustProxy, validateEnv, ensureMongoConnected };
