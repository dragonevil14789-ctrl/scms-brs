const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

/**
 * Dual-mode SQL Server connector:
 *  - Local Windows Integrated Auth (DB_TRUSTED_CONNECTION=true, default):
 *    uses `mssql/msnodesqlv8` + ODBC Driver 18 for SQL Server.
 *  - SQL Auth / Cloud (Azure SQL, Linux deploy, DB_TRUSTED_CONNECTION=false):
 *    uses pure-JS `mssql` (tedious) so no ODBC driver is required on friends'
 *    machines or Linux cloud hosts (Render, Railway, Cloud Run, etc.).
 *
 * Connection target defaults to local SCMS_BRS_DEV when env vars are unset.
 */
const rawConnectionString = process.env.DB_CONNECTION_STRING || '';
const useOdbc = rawConnectionString
  ? /driver\s*=/i.test(rawConnectionString)
  : (process.env.DB_TRUSTED_CONNECTION || 'true').toLowerCase() !== 'false' || !process.env.DB_USER;

const sql = useOdbc ? require('mssql/msnodesqlv8') : require('mssql');

function parseServerAndPort(rawServer) {
  const cleaned = String(rawServer || 'localhost').trim();
  const [host, portStr] = cleaned.split(',');
  const parsedPort = Number.parseInt(portStr, 10);
  return {
    server: host.trim(),
    port: Number.isInteger(parsedPort) ? parsedPort : Number.parseInt(process.env.DB_PORT || '1433', 10),
  };
}

function buildConfig() {
  if (rawConnectionString) {
    return useOdbc ? { connectionString: rawConnectionString } : rawConnectionString;
  }

  const database = process.env.DB_DATABASE || 'SCMS_BRS_DEV';

  if (useOdbc) {
    const driver = process.env.DB_DRIVER || 'ODBC Driver 18 for SQL Server';
    const server = process.env.DB_SERVER || 'localhost';
    return {
      connectionString: `Driver={${driver}};Server=${server};Database=${database};Trusted_Connection=yes;TrustServerCertificate=yes;`,
    };
  }

  const { server, port } = parseServerAndPort(process.env.DB_SERVER || 'localhost');
  const isAzure = /\.database\.windows\.net$/i.test(server);
  const encrypt = process.env.DB_ENCRYPT !== undefined
    ? process.env.DB_ENCRYPT.toLowerCase() === 'true'
    : true;
  const trustServerCertificate = process.env.DB_TRUST_CERT !== undefined
    ? process.env.DB_TRUST_CERT.toLowerCase() === 'true'
    : !isAzure;

  return {
    server,
    port,
    database,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || '',
    connectionTimeout: Number(process.env.DB_CONNECT_TIMEOUT_MS || 45000),
    requestTimeout: Number(process.env.DB_REQUEST_TIMEOUT_MS || 60000),
    pool: {
      max: 10,
      min: 0,
      idleTimeoutMillis: 30000,
    },
    options: {
      encrypt,
      trustServerCertificate,
      enableArithAbort: true,
    },
  };
}

const config = buildConfig();
const targetDatabase = process.env.DB_DATABASE || 'SCMS_BRS_DEV';
const targetServer = process.env.DB_SERVER || 'localhost';

// Transient / Azure SQL Serverless auto-resume error numbers & codes
const RETRYABLE_SQL_NUMBERS = new Set([40613, 40501, 40197, 10928, 10929, 49918, 49919, 49920]);
const RETRYABLE_CODES = new Set(['ETIMEOUT', 'ESOCKET', 'ECONNCLOSED', 'ECONNRESET', 'EPIPE', 'ENOTFOUND']);

function isTransientDbError(err) {
  if (!err) return false;
  const num = err.number ?? err.originalError?.info?.number;
  if (num !== undefined && RETRYABLE_SQL_NUMBERS.has(Number(num))) return true;
  if (err.code && RETRYABLE_CODES.has(String(err.code))) return true;
  const msg = String(err.message || '');
  return /not currently available|auto-paused|timeout|connection is closed|failed to connect/i.test(msg);
}

let activePool = null;
let connectingPromise = null;
let isShuttingDown = false;

async function connectWithRetry(maxAttempts = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (isShuttingDown) throw new Error('Database pool is shutting down');
    const pool = new sql.ConnectionPool(config);
    pool.on('error', (err) => {
      console.error(`⚠️ SQL pool error (${targetServer} / ${targetDatabase}):`, err?.message || err);
      if (activePool === pool) {
        activePool = null;
      }
    });
    try {
      await pool.connect();
      console.log(`✅ Connected to SQL Server (${useOdbc ? 'ODBC' : 'TDS/Cloud'}): ${targetServer} / ${targetDatabase}`);
      activePool = pool;
      return pool;
    } catch (err) {
      lastErr = err;
      try { await pool.close(); } catch { /* ignore cleanup error */ }
      const shouldRetry = attempt < maxAttempts && isTransientDbError(err);
      if (!shouldRetry) break;
      const delayMs = Math.min(3000 * Math.pow(2, attempt - 1), 15000);
      console.warn(
        `⏳ SQL Server connect attempt ${attempt}/${maxAttempts} failed (${err.message}); retrying in ${delayMs / 1000}s...`
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  console.error(`❌ Database connection failed (${targetServer} / ${targetDatabase}):`, lastErr?.message || lastErr);
  throw lastErr;
}

/**
 * Returns a healthy connected SQL pool, lazily reconnecting with exponential
 * backoff if Azure SQL Serverless auto-paused or the connection dropped.
 */
function getPool() {
  if (activePool && activePool.connected) {
    return Promise.resolve(activePool);
  }
  if (!connectingPromise) {
    connectingPromise = connectWithRetry().finally(() => {
      connectingPromise = null;
    });
  }
  return connectingPromise;
}

async function closePool() {
  isShuttingDown = true;
  const poolToClose = activePool;
  activePool = null;
  if (poolToClose) {
    try {
      await poolToClose.close();
      console.log('🔌 Closed SQL Server connection pool cleanly.');
    } catch (err) {
      console.error('⚠️ Error closing SQL pool:', err?.message || err);
    }
  }
}

// Backward-compatible thenable so existing `await poolPromise` in all routes
// always delegates to getPool() (enabling auto-reconnect after idle/cold-start).
const poolPromise = {
  then(onFulfilled, onRejected) {
    return getPool().then(onFulfilled, onRejected);
  },
  catch(onRejected) {
    return getPool().catch(onRejected);
  },
  finally(onFinally) {
    return getPool().finally(onFinally);
  },
};

// Non-fatal startup warm-up (logs readiness without crashing if serverless DB is cold)
getPool().catch(() => {
  console.warn('⚠️ Initial SQL warm-up did not complete yet; will automatically reconnect on next request.');
});

module.exports = {
  sql,
  poolPromise,
  getPool,
  closePool,
};
