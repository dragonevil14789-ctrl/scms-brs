const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const { rateLimit } = require('express-rate-limit');
const { errorHandler } = require('./middleware/errorHandler');
const { requireJwtSecret } = require('./middleware/authRequired');
const { closePool } = require('./db');

let server = null;
let shuttingDown = false;

async function gracefulShutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n🛑 Received ${signal} — shutting down SCMS Backend gracefully...`);

  const forceTimer = setTimeout(() => {
    console.error('⏱️ Forced shutdown after 10s timeout.');
    process.exit(exitCode || 1);
  }, 10000);
  forceTimer.unref();

  try {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closePool();
  } catch (err) {
    console.error('⚠️ Error during shutdown:', err?.message || err);
  } finally {
    clearTimeout(forceTimer);
    process.exit(exitCode);
  }
}

process.on('SIGINT', () => gracefulShutdown('SIGINT', 0));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM', 0));
process.on('uncaughtException', (err) => {
  console.error('⚠️ UNCAUGHT EXCEPTION:', err);
  gracefulShutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('⚠️ UNHANDLED REJECTION at:', promise, 'reason:', reason);
});

// Phase 7, STEP 5: fail fast in production/staging if JWT_SECRET is not a
// real secret, instead of silently signing tokens with a known default.
requireJwtSecret();

const app = express();
app.set('etag', false);
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(compression());

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'ลองเข้าสู่ระบบหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่อีกครั้ง' },
});

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'มีการเรียกใช้งานถี่เกินไป กรุณารอสักครู่แล้วลองใหม่' },
});

// Prevent browsers from serving stale cached GET responses when users click Refresh.
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
});

// Phase 7, STEP 4: CORS whitelist, not open cors(). The origins below are
// the real ones this project actually runs on — confirmed by testing, not
// guessed: Angular's `ng serve` dev server (http://localhost:4200) and the
// production build served from the same origin as the API (relative
// /api calls per frontend/src/environments/environment.ts, so same-origin
// requests need no CORS entry at all). CORS_ORIGINS lets a staging deploy
// add its real origin via env var without another code change.
const defaultOrigins = ['http://localhost:4200', 'http://localhost:4201'];
const configuredOrigins = (process.env.CORS_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
const allowedOrigins = configuredOrigins.length ? configuredOrigins : defaultOrigins;
const isLocalNetworkPortalOrigin = (origin) =>
  /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}):(4200|4201)$/.test(origin);

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin) || (!configuredOrigins.length && isLocalNetworkPortalOrigin(origin))) {
      return callback(null, true);
    }
    callback(null, false);
  },
}));
app.use('/api/auth/login', loginLimiter);
app.use('/api', apiLimiter);
// Allow 50MB base64 payloads only for Excel batch import; cap all other routes at 2MB
app.use('/api/import', express.json({ limit: '50mb' }));
app.use(express.json({ limit: '2mb' }));

// Route registration — one router per domain (Phase 4 refactor). Every URL
// below is either an existing endpoint kept exactly as-is (SQL rewritten
// against SCMS_BRS_DEV's normalized schema) or a new endpoint added for the
// new tables. See routes/*.js for the SQL and PHASE4_REPORT.md for the
// full before/after endpoint list.
app.use('/api', require('./routes/farmers'));
app.use('/api', require('./routes/plots'));
app.use('/api', require('./routes/cultivations'));
app.use('/api', require('./routes/soil'));
app.use('/api', require('./routes/fertilizers'));
app.use('/api', require('./routes/diseases'));
app.use('/api', require('./routes/pests'));
app.use('/api', require('./routes/harvest'));
app.use('/api', require('./routes/suitability'));
app.use('/api', require('./routes/yield'));
app.use('/api', require('./routes/dashboard'));
app.use('/api', require('./routes/reports'));
app.use('/api', require('./routes/auth'));
app.use('/api', require('./routes/users'));
app.use('/api', require('./routes/import'));
app.use('/api', require('./routes/satellite'));
app.use('/api', require('./routes/requisitions'));

app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

// Global error handler — must be registered last (STEP 18). Never leaks a
// stack trace or DB connection details to the client.
app.use(errorHandler);

const PORT = process.env.SCMS_PORT || process.env.PORT || 3000;
server = app.listen(PORT, () => {
  console.log(`🚀 SCMS Backend API running on port ${PORT}`);
});
