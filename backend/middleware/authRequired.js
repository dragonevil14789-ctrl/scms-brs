const jwt = require('jsonwebtoken');

const DEV_DEFAULT_SECRET = 'dev-secret-change-me';
const JWT_SECRET = (process.env.JWT_SECRET || '').trim() || DEV_DEFAULT_SECRET;
const MIN_PROD_SECRET_LENGTH = 32;

/**
 * Phase 7, STEP 5 (hardened in Phase 1 audit fix): called once at server startup
 * after dotenv is loaded. Rejects missing, default, or short (<32 char) secrets
 * in production/staging so tokens cannot be forged offline.
 */
function requireJwtSecret() {
  const env = (process.env.NODE_ENV || 'development').toLowerCase();
  const configured = (process.env.JWT_SECRET || '').trim();
  const isProdOrStaging = env === 'production' || env === 'staging';
  const isWeakOrDefault = !configured || configured === DEV_DEFAULT_SECRET;

  if (isProdOrStaging && (isWeakOrDefault || configured.length < MIN_PROD_SECRET_LENGTH)) {
    throw new Error(
      `Refusing to start: NODE_ENV=${env} requires a real JWT_SECRET (at least ${MIN_PROD_SECRET_LENGTH} chars, ` +
      `not "${DEV_DEFAULT_SECRET}"). Generate one with: ` +
      `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`
    );
  }
  if (isWeakOrDefault) {
    console.warn(`⚠️  JWT_SECRET is not set or uses the development default. Set a strong JWT_SECRET in backend/.env before deploying.`);
  }
}

/**
 * Verifies a Bearer JWT (pinned to HS256) and attaches user claims to req.user.
 */
function authRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Authentication required' });

  try {
    req.user = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }
}

module.exports = { authRequired, JWT_SECRET, requireJwtSecret };
