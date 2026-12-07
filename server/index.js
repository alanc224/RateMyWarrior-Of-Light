require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const { clerkMiddleware } = require('@clerk/express');

const clerkWebhookRoute = require('./routes/clerkWebhook');
const characterRoutes = require('./routes/characterRoutes');
const reviewRoute = require('./routes/reviewRoutes');
const playerRoutes = require('./routes/playerRoutes');
const reportRoutes = require('./routes/reportRoutes');
const modRoutes = require('./routes/modRoutes');
const adminRoutes = require('./routes/adminRoutes');
const { requireRole } = require('./middleware/auth');
const { apiLimiter } = require('./middleware/rateLimits');
const { startProxyKeepAlive } = require('./services/proxy');
const { flushStats, startStatsFlusher } = require('./services/searchCache');
const { startCharacterPruner } = require('./services/characters');

function parseTrustProxy(raw) {
    if (raw === undefined || raw === '') return 1;
    const trimmed = String(raw).trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    return trimmed;
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));

const mongoURI = process.env.MONGO_URI;
const PORT = process.env.PORT || 5001;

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

// Only the front-end origin may call this API from a browser
app.use(cors({
    origin: [process.env.ENVIRONMENT].filter(Boolean),
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization']
}));

app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

// Webhook must be mounted before express.json() so svix can verify the raw request body
app.use('/api/webhooks/clerk', clerkWebhookRoute);
app.use(express.json({ limit: '32kb' }));
app.use(clerkMiddleware());
app.use('/api', apiLimiter);

app.use('/api/characters', characterRoutes);
app.use('/api/players', playerRoutes);
app.use('/api/reviews', reviewRoute);
app.use('/api/reports', reportRoutes);
app.use('/api/mod', requireRole('mod', 'admin'), modRoutes);
app.use('/api/admin', requireRole('admin'), adminRoutes);

// Centralized Express 5 error handler (handles malformed JSON and unexpected async rejections)
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    if (err?.type === 'entity.parse.failed') {
        return res.status(400).json({ error: 'Invalid JSON request body.' });
    }
    if (err?.type === 'entity.too.large') {
        return res.status(413).json({ error: 'Request payload is too large.' });
    }
    if (err?.expose) {
        return res.status(err.status || 500).json({ error: err.message });
    }
    console.error('Unhandled server error:', err?.message || err);
    res.status(err?.status || 500).json({ error: 'Internal server error.' });
});

function validateEnv() {
    const missingRequired = ['MONGO_URI', 'SALT', 'CLERK_SECRET_KEY'].filter(k => !process.env[k]);
    if (missingRequired.length > 0) {
        console.error(`Missing required environment variables: ${missingRequired.join(', ')}`);
        process.exit(1);
    }
    const missingRecommended = ['ENVIRONMENT', 'EXTERNAL_API_PROXY', 'CLERK_WEBHOOK_SECRET', 'EXTERNAL_API_KEY']
        .filter(k => !process.env[k]);
    if (missingRecommended.length > 0) {
        console.warn(`Optional/recommended environment variables not set: ${missingRecommended.join(', ')}`);
    }
}

async function start() {
    validateEnv();

    try {
        await mongoose.connect(mongoURI);
        console.log('Connected to MongoDB');
    } catch (err) {
        console.error('MongoDB connection error:', err.message);
        process.exit(1);
    }

    const server = app.listen(PORT, () => console.log(`Server is running on http://localhost:${PORT}`));
    const keepAliveTimer = startProxyKeepAlive();
    const statsTimer = startStatsFlusher();
    const pruneTimer = startCharacterPruner();

    const shutdown = async (signal) => {
        console.log(`Received ${signal}, shutting down...`);
        clearInterval(keepAliveTimer);
        clearInterval(statsTimer);
        clearInterval(pruneTimer);
        await flushStats();
        server.close(async () => {
            await mongoose.disconnect().catch(() => {});
            process.exit(0);
        });
    };

    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
    start();
}

module.exports = { app, parseTrustProxy, start };
