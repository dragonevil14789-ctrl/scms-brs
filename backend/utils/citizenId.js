const bcrypt = require('bcryptjs');

/**
 * Normalize a raw Thai National ID input (removes spaces, dashes, etc.).
 * Returns null if empty.
 */
function normalizeCitizenId(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).replace(/[\s\-]/g, '').trim();
  return cleaned || null;
}

/**
 * Checks whether a normalized string is exactly 13 numeric digits.
 */
function isValidCitizenIdFormat(citizenId) {
  return typeof citizenId === 'string' && /^\d{13}$/.test(citizenId);
}

/**
 * Standard Thai 13-digit National ID checksum (Mod-11).
 * Used as an advisory indicator (not a hard blocker for synthetic test IDs).
 */
function isValidThaiChecksum(citizenId) {
  if (!isValidCitizenIdFormat(citizenId)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(citizenId[i]) * (13 - i);
  }
  const checkDigit = (11 - (sum % 11)) % 10;
  return checkDigit === Number(citizenId[12]);
}

/**
 * Generates a valid Thai checksum digit for a 12-digit prefix.
 */
function withThaiChecksum(prefix12) {
  const digits = String(prefix12).replace(/\D/g, '').padEnd(12, '0').slice(0, 12);
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(digits[i]) * (13 - i);
  }
  const checkDigit = (11 - (sum % 11)) % 10;
  return `${digits}${checkDigit}`;
}

/**
 * Default farmer password rule requested by BRR:
 * Last 5 digits of the 13-digit Citizen ID.
 */
function getDefaultFarmerPassword(citizenId) {
  const normalized = normalizeCitizenId(citizenId);
  if (!isValidCitizenIdFormat(normalized)) return null;
  return normalized.slice(-5);
}

/**
 * Format 13-digit Citizen ID as X-XXXX-XXXXX-XX-X.
 */
function formatCitizenId(citizenId) {
  const n = normalizeCitizenId(citizenId);
  if (!isValidCitizenIdFormat(n)) return citizenId || '';
  return `${n.slice(0, 1)}-${n.slice(1, 5)}-${n.slice(5, 10)}-${n.slice(10, 12)}-${n.slice(12)}`;
}

/**
 * Ensures dbo.FARMERS.CitizenID column and filtered unique index exist
 * without throwing on repeated startups.
 */
let schemaPromise = null;
function ensureCitizenIdSchema(pool) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await pool.request().query(`
        IF COL_LENGTH('dbo.FARMERS', 'CitizenID') IS NULL
          ALTER TABLE dbo.FARMERS ADD CitizenID NVARCHAR(13) NULL;
      `);
      await pool.request().query(`
        IF NOT EXISTS (
          SELECT 1 FROM sys.indexes
          WHERE name = 'UX_FARMERS_CitizenID'
            AND object_id = OBJECT_ID('dbo.FARMERS')
        )
        CREATE UNIQUE NONCLUSTERED INDEX UX_FARMERS_CitizenID
          ON dbo.FARMERS (CitizenID)
          WHERE CitizenID IS NOT NULL;
      `);
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

/**
 * Upserts a FARMER role account in dbo.USERS synced to a farmer's CitizenID:
 *   - Username     = 13-digit CitizenID
 *   - PasswordHash = bcrypt hash of last 5 digits of CitizenID
 *   - RoleID       = FARMER role (RoleCode = 'FARMER')
 *   - FarmerID     = farmerId
 *
 * Returns { userId, username, created, updated }
 */
async function syncFarmerUserAccount(pool, { farmerId, citizenId, fullName, phone = null, isActive = true }) {
  const normalized = normalizeCitizenId(citizenId);
  if (!isValidCitizenIdFormat(normalized)) {
    throw new Error('เลขบัตรประชาชนต้องเป็นตัวเลข 13 หลักเท่านั้น');
  }

  const defaultPassword = getDefaultFarmerPassword(normalized);
  const passwordHash = await bcrypt.hash(defaultPassword, 10);

  // Look up FARMER RoleID dynamically (never assume hardcoded ID)
  const roleRes = await pool.request().query(`SELECT TOP 1 RoleID FROM ROLES WHERE RoleCode = 'FARMER'`);
  if (!roleRes.recordset.length) {
    throw new Error('FARMER role not found in ROLES table');
  }
  const farmerRoleId = Number(roleRes.recordset[0].RoleID);

  // Check if another user (not linked to this farmerId) already uses this Username
  const conflictRes = await pool.request()
    .input('username', normalized)
    .input('farmerId', Number(farmerId))
    .query(`
      SELECT UserID, FarmerID FROM USERS
      WHERE Username = @username AND (FarmerID IS NULL OR FarmerID <> @farmerId)
    `);
  if (conflictRes.recordset.length) {
    const err = new Error('เลขบัตรประชาชนนี้ถูกใช้งานเป็นบัญชีผู้ใช้อื่นในระบบแล้ว');
    err.statusCode = 409;
    throw err;
  }

  // Check if a USERS account already exists for this FarmerID (prefer matching Username or FarmerID)
  const existingRes = await pool.request()
    .input('farmerId', Number(farmerId))
    .input('username', normalized)
    .query(`
      SELECT TOP 1 UserID, Username, IsActive
      FROM USERS
      WHERE FarmerID = @farmerId OR Username = @username
      ORDER BY CASE WHEN Username = @username THEN 0 ELSE 1 END, UserID ASC
    `);

  const safeName = (fullName || `เกษตรกร #${farmerId}`).trim();

  if (existingRes.recordset.length) {
    const userId = Number(existingRes.recordset[0].UserID);
    await pool.request()
      .input('userId', userId)
      .input('username', normalized)
      .input('passwordHash', passwordHash)
      .input('fullName', safeName)
      .input('roleId', farmerRoleId)
      .input('farmerId', Number(farmerId))
      .input('phone', phone)
      .input('isActive', isActive ? 1 : 0)
      .query(`
        UPDATE USERS
        SET Username = @username,
            PasswordHash = @passwordHash,
            FullName = @fullName,
            RoleID = @roleId,
            FarmerID = @farmerId,
            Phone = COALESCE(@phone, Phone),
            IsActive = @isActive,
            UpdatedAt = SYSUTCDATETIME()
        WHERE UserID = @userId
      `);
    return { userId, username: normalized, created: false, updated: true };
  }

  const insertRes = await pool.request()
    .input('username', normalized)
    .input('passwordHash', passwordHash)
    .input('fullName', safeName)
    .input('roleId', farmerRoleId)
    .input('farmerId', Number(farmerId))
    .input('phone', phone)
    .input('isActive', isActive ? 1 : 0)
    .query(`
      INSERT INTO USERS (Username, PasswordHash, FullName, RoleID, FarmerID, Phone, IsActive)
      OUTPUT INSERTED.UserID
      VALUES (@username, @passwordHash, @fullName, @roleId, @farmerId, @phone, @isActive)
    `);
  return { userId: Number(insertRes.recordset[0].UserID), username: normalized, created: true, updated: false };
}

module.exports = {
  normalizeCitizenId,
  isValidCitizenIdFormat,
  isValidThaiChecksum,
  withThaiChecksum,
  getDefaultFarmerPassword,
  formatCitizenId,
  ensureCitizenIdSchema,
  syncFarmerUserAccount,
};
