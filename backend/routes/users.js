const express = require('express');
const bcrypt = require('bcryptjs');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../middleware/errorHandler');
const { authRequired } = require('../middleware/authRequired');
const { requireRole } = require('../middleware/requireRole');
const {
  ensureCitizenIdSchema,
  getDefaultFarmerPassword,
  isValidCitizenIdFormat,
} = require('../utils/citizenId');
const {
  ensureRequisitionSchema,
  normalizeAssignedZones,
} = require('../utils/requisitionSchema');
const { isSmtpConfigured } = require('../utils/mailer');
const { BURIRAM_PROVINCE } = require('../middleware/requireRole');

const router = express.Router();

// Phase 18: Admin / User Management. Every route here is ADMIN-only — this
// is account administration (role assignment, enable/disable login), not
// business data, so MANAGER/STAFF/FARMER get the same 403 as an
// unauthenticated caller would from requireRole.

// GET /api/users — internal factory accounts (ADMIN/MANAGER/STAFF) by default.
// Farmer CitizenID accounts stay in dbo.USERS + dbo.FARMERS for Port 4201 login
// and are managed via /farmers unless ?includeFarmers=1 is explicitly requested.
router.get('/users', authRequired, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);
  await ensureRequisitionSchema(pool);
  const includeFarmers = req.query.includeFarmers === '1' || req.query.includeFarmers === 'true';
  const whereClause = includeFarmers ? '' : "WHERE r.RoleCode <> 'FARMER'";
  const result = await pool.request().query(`
    SELECT u.UserID, u.Username, u.FullName, u.Email, u.Phone, u.IsActive,
           u.ReceiveEmailAlerts, u.EmailUrgentOnly, u.AssignedZones,
           u.FarmerID, u.CreatedAt, u.UpdatedAt, r.RoleID, r.RoleCode, r.RoleName,
           f.QuotaCode, f.CitizenID
    FROM USERS u
    JOIN ROLES r ON r.RoleID = u.RoleID
    LEFT JOIN FARMERS f ON f.FarmerID = u.FarmerID
    ${whereClause}
    ORDER BY u.UserID
  `);
  res.json(result.recordset);
}));

// GET /api/users/meta -> distinct Buriram ZoneCodes + SMTP email readiness for Settings UI
router.get('/users/meta', authRequired, requireRole('ADMIN'), asyncHandler(async (_req, res) => {
  const pool = await poolPromise;
  const zonesRes = await pool.request().input('buriram', BURIRAM_PROVINCE).query(`
    SELECT DISTINCT f.ZoneCode
    FROM FARMERS f
    JOIN FARM_PLOTS p ON p.FarmerID = f.FarmerID
    WHERE p.Province = @buriram AND f.ZoneCode IS NOT NULL AND LTRIM(RTRIM(f.ZoneCode)) <> ''
    ORDER BY f.ZoneCode
  `);
  res.json({
    zones: (zonesRes.recordset || []).map((z) => String(z.ZoneCode).trim()),
    smtpConfigured: isSmtpConfigured(),
  });
}));

// POST /api/users — create a new internal staff/manager/admin account (ADMIN only).
router.post('/users', authRequired, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const {
    username,
    password,
    fullName,
    email,
    phone,
    roleId,
    receiveEmailAlerts,
    emailUrgentOnly,
    assignedZones,
  } = req.body || {};
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '');
  const cleanName = String(fullName || '').trim();
  const parsedRoleId = Number.parseInt(roleId, 10);

  if (!cleanUser || cleanUser.length < 3) {
    throw new AppError('กรุณาระบุชื่อผู้ใช้อย่างน้อย 3 ตัวอักษร', 400);
  }
  if (!cleanPass || cleanPass.length < 4) {
    throw new AppError('กรุณาระบุรหัสผ่านอย่างน้อย 4 ตัวอักษร', 400);
  }
  if (!cleanName) {
    throw new AppError('กรุณาระบุชื่อ-นามสกุลผู้ใช้งาน', 400);
  }
  if (!Number.isInteger(parsedRoleId)) {
    throw new AppError('กรุณาเลือกบทบาท (Role)', 400);
  }

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);
  const roleRes = await pool.request().input('roleId', parsedRoleId).query(
    'SELECT RoleID, RoleCode, RoleName FROM ROLES WHERE RoleID = @roleId'
  );
  if (!roleRes.recordset.length) throw new AppError('ไม่พบบทบาทที่เลือก', 400);
  if (roleRes.recordset[0].RoleCode === 'FARMER') {
    throw new AppError('บัญชีชาวไร่กรุณาจัดการผ่านหน้าทะเบียนเกษตรกร (เลขบัตรประชาชน)', 400);
  }

  const dupRes = await pool.request().input('username', cleanUser).query(
    'SELECT UserID FROM USERS WHERE Username = @username'
  );
  if (dupRes.recordset.length) {
    throw new AppError(`ชื่อผู้ใช้ "${cleanUser}" มีอยู่ในระบบแล้ว`, 409);
  }

  const passwordHash = await bcrypt.hash(cleanPass, 10);
  const nextReceiveEmail = receiveEmailAlerts !== undefined ? Boolean(receiveEmailAlerts) : true;
  const nextUrgentOnly = emailUrgentOnly !== undefined ? Boolean(emailUrgentOnly) : false;
  const nextAssignedZones = normalizeAssignedZones(assignedZones);

  const insertRes = await pool.request()
    .input('username', cleanUser)
    .input('passwordHash', passwordHash)
    .input('fullName', cleanName)
    .input('email', email ? String(email).trim() : null)
    .input('phone', phone ? String(phone).trim() : null)
    .input('roleId', parsedRoleId)
    .input('receiveEmailAlerts', nextReceiveEmail)
    .input('emailUrgentOnly', nextUrgentOnly)
    .input('assignedZones', nextAssignedZones)
    .query(`
      INSERT INTO USERS (
        Username, PasswordHash, FullName, Email, Phone, RoleID, IsActive,
        ReceiveEmailAlerts, EmailUrgentOnly, AssignedZones, CreatedAt, UpdatedAt
      )
      OUTPUT INSERTED.UserID
      VALUES (
        @username, @passwordHash, @fullName, @email, @phone, @roleId, 1,
        @receiveEmailAlerts, @emailUrgentOnly, @assignedZones, SYSUTCDATETIME(), SYSUTCDATETIME()
      )
    `);

  const newId = insertRes.recordset[0].UserID;
  const created = await pool.request().input('id', newId).query(`
    SELECT u.UserID, u.Username, u.FullName, u.Email, u.Phone, u.IsActive,
           u.ReceiveEmailAlerts, u.EmailUrgentOnly, u.AssignedZones,
           u.FarmerID, u.CreatedAt, u.UpdatedAt, r.RoleID, r.RoleCode, r.RoleName
    FROM USERS u
    JOIN ROLES r ON r.RoleID = u.RoleID
    WHERE u.UserID = @id
  `);
  res.status(201).json(created.recordset[0]);
}));

// DELETE /api/users/:id — delete an internal user account (cannot delete self or last active ADMIN)
router.delete('/users/:id', authRequired, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const userId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(userId)) throw new AppError('Invalid user id', 400);
  if (Number(userId) === Number(req.user.userId)) {
    throw new AppError('ไม่สามารถลบบัญชีของตนเองได้', 403);
  }

  const pool = await poolPromise;
  const existing = await pool.request().input('id', userId).query(`
    SELECT u.UserID, u.Username, u.IsActive, r.RoleCode
    FROM USERS u
    JOIN ROLES r ON r.RoleID = u.RoleID
    WHERE u.UserID = @id
  `);
  if (!existing.recordset.length) throw new AppError('ไม่พบบัญชีผู้ใช้งานนี้', 404);
  const target = existing.recordset[0];

  if (target.RoleCode === 'ADMIN' && target.IsActive) {
    const otherAdmins = await pool.request().input('id', userId).query(`
      SELECT COUNT(*) AS cnt FROM USERS u JOIN ROLES r ON r.RoleID = u.RoleID
      WHERE r.RoleCode = 'ADMIN' AND u.IsActive = 1 AND u.UserID <> @id
    `);
    if (otherAdmins.recordset[0].cnt === 0) {
      throw new AppError('ไม่สามารถลบผู้ดูแลระบบคนสุดท้ายได้', 409);
    }
  }

  await pool.request().input('id', userId).query('DELETE FROM USERS WHERE UserID = @id');
  res.json({ deleted: true, userId, username: target.Username });
}));

// GET /api/roles — real ROLES table, used to populate the role picker so
// the frontend never hardcodes role options.
router.get('/roles', authRequired, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const pool = await poolPromise;
  const result = await pool.request().query('SELECT RoleID, RoleCode, RoleName FROM ROLES ORDER BY RoleID');
  res.json(result.recordset);
}));

// PATCH /api/users/:id — update profile (fullName, email, phone, optional password) and/or role/status.
// Self-editing profile fields (fullName, email, phone, password) is allowed;
// changing own role or disabling own account / last active ADMIN is prevented.
router.patch('/users/:id', authRequired, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const userId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(userId)) throw new AppError('Invalid user id');

  const isSelf = Number(userId) === Number(req.user.userId);
  const {
    roleId,
    isActive,
    fullName,
    email,
    phone,
    password,
    receiveEmailAlerts,
    emailUrgentOnly,
    assignedZones,
  } = req.body || {};

  if (
    roleId === undefined &&
    isActive === undefined &&
    fullName === undefined &&
    email === undefined &&
    phone === undefined &&
    password === undefined &&
    receiveEmailAlerts === undefined &&
    emailUrgentOnly === undefined &&
    assignedZones === undefined
  ) {
    throw new AppError('กรุณาระบุข้อมูลที่ต้องการแก้ไข', 400);
  }

  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);
  await ensureRequisitionSchema(pool);

  const existing = await pool.request().input('id', userId).query(
    'SELECT UserID, Username, FullName, Email, Phone, RoleID, IsActive, ReceiveEmailAlerts, EmailUrgentOnly, AssignedZones FROM USERS WHERE UserID = @id'
  );
  if (!existing.recordset.length) throw new AppError('User not found', 404);
  const current = existing.recordset[0];

  let nextRoleId = current.RoleID;
  if (roleId !== undefined && Number(roleId) !== Number(current.RoleID)) {
    if (isSelf) {
      throw new AppError('ไม่สามารถเปลี่ยนบทบาทของบัญชีที่กำลังใช้งานอยู่ได้', 403);
    }
    const roleCheck = await pool.request().input('roleId', roleId).query(
      'SELECT RoleID, RoleCode FROM ROLES WHERE RoleID = @roleId'
    );
    if (!roleCheck.recordset.length) throw new AppError('Unknown roleId');
    nextRoleId = roleCheck.recordset[0].RoleID;
  }

  let nextIsActive = current.IsActive;
  if (isActive !== undefined && Boolean(isActive) !== Boolean(current.IsActive)) {
    if (isSelf && !isActive) {
      throw new AppError('ไม่สามารถปิดใช้งานบัญชีของตนเองได้', 403);
    }
    nextIsActive = !!isActive;
  }

  // Guard against removing the last active ADMIN account
  const wasAdmin = String(current.RoleID) === '1';
  const willStayAdmin = String(nextRoleId) === '1' && nextIsActive;
  if (wasAdmin && current.IsActive && !willStayAdmin) {
    const otherActiveAdmins = await pool.request().input('id', userId).query(
      "SELECT COUNT(*) AS cnt FROM USERS u JOIN ROLES r ON r.RoleID = u.RoleID WHERE r.RoleCode = 'ADMIN' AND u.IsActive = 1 AND u.UserID <> @id"
    );
    if (otherActiveAdmins.recordset[0].cnt === 0) {
      throw new AppError('ไม่สามารถปิดใช้งานผู้ดูแลระบบคนสุดท้ายได้', 409);
    }
  }

  const nextFullName = fullName !== undefined ? String(fullName).trim() : current.FullName;
  if (!nextFullName) throw new AppError('กรุณาระบุชื่อ-นามสกุล', 400);
  const nextEmail = email !== undefined ? (String(email).trim() || null) : current.Email;
  const nextPhone = phone !== undefined ? (String(phone).trim() || null) : current.Phone;
  const nextReceiveEmail = receiveEmailAlerts !== undefined ? Boolean(receiveEmailAlerts) : Boolean(current.ReceiveEmailAlerts);
  const nextUrgentOnly = emailUrgentOnly !== undefined ? Boolean(emailUrgentOnly) : Boolean(current.EmailUrgentOnly);
  const nextAssignedZones = assignedZones !== undefined ? normalizeAssignedZones(assignedZones) : current.AssignedZones;

  const cleanPass = password !== undefined ? String(password) : '';
  if (cleanPass && cleanPass.length < 4) {
    throw new AppError('รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร', 400);
  }

  const updReq = pool.request()
    .input('id', userId)
    .input('roleId', nextRoleId)
    .input('isActive', nextIsActive)
    .input('fullName', nextFullName)
    .input('email', nextEmail)
    .input('phone', nextPhone)
    .input('receiveEmailAlerts', nextReceiveEmail)
    .input('emailUrgentOnly', nextUrgentOnly)
    .input('assignedZones', nextAssignedZones);

  if (cleanPass) {
    const passwordHash = await bcrypt.hash(cleanPass, 10);
    updReq.input('passwordHash', passwordHash);
    await updReq.query(`
      UPDATE USERS
      SET FullName = @fullName, Email = @email, Phone = @phone,
          RoleID = @roleId, IsActive = @isActive, PasswordHash = @passwordHash,
          ReceiveEmailAlerts = @receiveEmailAlerts, EmailUrgentOnly = @emailUrgentOnly,
          AssignedZones = @assignedZones,
          UpdatedAt = SYSUTCDATETIME()
      WHERE UserID = @id
    `);
  } else {
    await updReq.query(`
      UPDATE USERS
      SET FullName = @fullName, Email = @email, Phone = @phone,
          RoleID = @roleId, IsActive = @isActive,
          ReceiveEmailAlerts = @receiveEmailAlerts, EmailUrgentOnly = @emailUrgentOnly,
          AssignedZones = @assignedZones,
          UpdatedAt = SYSUTCDATETIME()
      WHERE UserID = @id
    `);
  }

  const updated = await pool.request().input('id', userId).query(`
    SELECT u.UserID, u.Username, u.FullName, u.Email, u.Phone, u.IsActive,
           u.ReceiveEmailAlerts, u.EmailUrgentOnly, u.AssignedZones,
           u.FarmerID, u.CreatedAt, u.UpdatedAt, r.RoleID, r.RoleCode, r.RoleName,
           f.QuotaCode, f.CitizenID
    FROM USERS u
    JOIN ROLES r ON r.RoleID = u.RoleID
    LEFT JOIN FARMERS f ON f.FarmerID = u.FarmerID
    WHERE u.UserID = @id
  `);
  res.json(updated.recordset[0]);
}));

// POST /api/users/:id/reset-farmer-password — resets a FARMER user's password
// back to the last 5 digits of their registered 13-digit CitizenID.
router.post('/users/:id/reset-farmer-password', authRequired, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const userId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(userId)) throw new AppError('Invalid user id', 400);

  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);

  const userRes = await pool.request().input('id', userId).query(`
    SELECT u.UserID, u.Username, u.FarmerID, f.CitizenID, r.RoleCode
    FROM USERS u
    JOIN ROLES r ON r.RoleID = u.RoleID
    LEFT JOIN FARMERS f ON f.FarmerID = u.FarmerID
    WHERE u.UserID = @id
  `);
  if (!userRes.recordset.length) throw new AppError('User not found', 404);
  const target = userRes.recordset[0];

  const citizenId = target.CitizenID || (isValidCitizenIdFormat(target.Username) ? target.Username : null);
  if (!citizenId) {
    throw new AppError('บัญชีนี้ยังไม่ได้ผูกกับเลขบัตรประชาชน 13 หลัก', 400);
  }

  const last5 = getDefaultFarmerPassword(citizenId);
  const passwordHash = await bcrypt.hash(last5, 10);

  await pool.request()
    .input('id', userId)
    .input('username', citizenId)
    .input('passwordHash', passwordHash)
    .query(`
      UPDATE USERS
      SET Username = @username, PasswordHash = @passwordHash, UpdatedAt = SYSUTCDATETIME()
      WHERE UserID = @id
    `);

  res.json({
    userId,
    username: citizenId,
    defaultPasswordLast5: last5,
    message: 'รีเซ็ตรหัสผ่านเป็นเลขท้าย 5 หลักของบัตรประชาชนเรียบร้อยแล้ว',
  });
}));

module.exports = router;
