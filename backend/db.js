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

const poolPromise = new sql.ConnectionPool(config)
  .connect()
  .then((pool) => {
    console.log(`✅ Connected to SQL Server (${useOdbc ? 'ODBC' : 'TDS/Cloud'}): ${targetServer} / ${targetDatabase}`);
    return pool;
  })
  .catch((err) => {
    console.error(`❌ Database connection failed (${targetServer} / ${targetDatabase}):`, err.message);
    process.exit(1);
  });

module.exports = {
  sql,
  poolPromise,
};
