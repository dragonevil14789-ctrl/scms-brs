const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../middleware/errorHandler');
const { JWT_SECRET, authRequired } = require('../middleware/authRequired');
const {
  normalizeCitizenId,
  isValidCitizenIdFormat,
  getDefaultFarmerPassword,
  ensureCitizenIdSchema,
  syncFarmerUserAccount,
} = require('../utils/citizenId');

const router = express.Router();

// POST /api/auth/login — supports both:
//   1) Staff / Admin / Manager / existing USERS accounts (Username + Password)
//   2) Registered BRR Sugarcane Farmers (Username = 13-digit CitizenID,
//      Password = last 5 digits of CitizenID; accepts dashes/spaces in ID)
router.post('/auth/login', asyncHandler(async (req, res) => {
  const rawUsername = String(req.body?.username ?? '').trim();
  const password = String(req.body?.password ?? '').trim();
  const portal = String(req.body?.portal ?? '').trim().toLowerCase(); // optional: 'staff' | 'farmer'
  if (!rawUsername || !password) {
    throw new AppError('กรุณากรอกชื่อผู้ใช้และรหัสผ่าน', 400);
  }

  // If input looks like a formatted Thai National ID (e.g. 1-3101-00123-45-2), normalize to 13 digits
  const maybeCitizenId = normalizeCitizenId(rawUsername);
  const lookupUsername = isValidCitizenIdFormat(maybeCitizenId) ? maybeCitizenId : rawUsername;

  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);

  const result = await pool.request().input('username', lookupUsername).query(`
    SELECT u.UserID, u.Username, u.PasswordHash, u.FullName, u.IsActive, u.FarmerID,
           r.RoleCode, r.RoleName,
           f.QuotaCode, f.CitizenID
    FROM USERS u
    JOIN ROLES r ON r.RoleID = u.RoleID
    LEFT JOIN FARMERS f ON f.FarmerID = u.FarmerID
    WHERE u.Username = @username
  `);

  let user = result.recordset[0];

  // Auto-provision fallback: if the 13-digit CitizenID is registered in dbo.FARMERS
  // (e.g. directly synced from BRR master data) and password matches last 5 digits,
  // automatically create their FARMER login record in dbo.USERS and proceed.
  if (!user && isValidCitizenIdFormat(lookupUsername)) {
    const farmerRes = await pool.request()
      .input('citizenId', lookupUsername)
      .query(`
        SELECT TOP 1 FarmerID, QuotaCode, FullName, CitizenID
        FROM FARMERS
        WHERE CitizenID = @citizenId
      `);

    const farmer = farmerRes.recordset[0];
    if (farmer && password === getDefaultFarmerPassword(farmer.CitizenID)) {
      const synced = await syncFarmerUserAccount(pool, {
        farmerId: Number(farmer.FarmerID),
        citizenId: farmer.CitizenID,
        fullName: farmer.FullName,
      });

      const reloadRes = await pool.request().input('userId', synced.userId).query(`
        SELECT u.UserID, u.Username, u.PasswordHash, u.FullName, u.IsActive, u.FarmerID,
               r.RoleCode, r.RoleName,
               f.QuotaCode, f.CitizenID
        FROM USERS u
        JOIN ROLES r ON r.RoleID = u.RoleID
        LEFT JOIN FARMERS f ON f.FarmerID = u.FarmerID
        WHERE u.UserID = @userId
      `);
      user = reloadRes.recordset[0];
    }
  }

  const passwordMatch = user && user.IsActive
    ? await bcrypt.compare(password, user.PasswordHash)
    : false;
  if (!passwordMatch) {
    throw new AppError('Invalid username or password', 401);
  }

  // Portal isolation enforcement:
  //   - Staff Portal (port 4200) only allows ADMIN / MANAGER / STAFF
  //   - Farmer Portal (port 4201) only allows FARMER
  if (portal === 'staff' && user.RoleCode === 'FARMER') {
    throw new AppError('บัญชีนี้เป็นบัญชีเกษตรกร กรุณาเข้าสู่ระบบที่พอร์ทัลชาวไร่อ้อย (พอร์ต 4201)', 403);
  }
  if (portal === 'farmer' && user.RoleCode !== 'FARMER') {
    throw new AppError('บัญชีนี้เป็นบัญชีเจ้าหน้าที่โรงงาน กรุณาเข้าสู่ระบบที่พอร์ทัลเจ้าหน้าที่ (พอร์ต 4200)', 403);
  }

  const token = jwt.sign(
    {
      userId: user.UserID,
      username: user.Username,
      roleCode: user.RoleCode,
      farmerId: user.FarmerID,
    },
    JWT_SECRET,
    { expiresIn: '8h' }
  );

  res.json({
    token,
    user: {
      userId: user.UserID,
      username: user.Username,
      fullName: user.FullName,
      role: user.RoleCode,
      roleName: user.RoleName,
      farmerId: user.FarmerID ?? null,
      quotaCode: user.QuotaCode ?? null,
      citizenId: user.CitizenID ?? null,
    },
  });
}));

// GET /api/auth/me — sanity-check endpoint for a token, used by tests and
// frontend session bootstrap.
router.get('/auth/me', authRequired, asyncHandler(async (req, res) => {
  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);
  const result = await pool.request().input('id', req.user.userId).query(`
    SELECT u.UserID, u.Username, u.FullName, u.Email, u.Phone, u.FarmerID,
           r.RoleCode, r.RoleName,
           f.QuotaCode, f.CitizenID
    FROM USERS u
    JOIN ROLES r ON r.RoleID = u.RoleID
    LEFT JOIN FARMERS f ON f.FarmerID = u.FarmerID
    WHERE u.UserID = @id
  `);
  if (!result.recordset.length) throw new AppError('User not found', 404);
  res.json(result.recordset[0]);
}));

module.exports = router;
