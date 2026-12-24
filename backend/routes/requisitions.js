const express = require('express');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../middleware/errorHandler');
const { authRequired } = require('../middleware/authRequired');
const { requireRole, BURIRAM_PROVINCE } = require('../middleware/requireRole');
const { ensureRequisitionSchema, userMatchesZone } = require('../utils/requisitionSchema');
const { isSmtpConfigured, sendRequisitionAlertEmails } = require('../utils/mailer');

const router = express.Router();

const CANE_PRICE_PER_TON = 1000;

function parseAmount(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(String(raw).replace(/,/g, '').trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

function sanitizeItems(rawItems, { allowAmount = true } = {}) {
  if (!Array.isArray(rawItems)) return [];
  return rawItems
    .slice(0, 100)
    .map((it) => ({
      name: String(it?.name || '').trim().slice(0, 160),
      qty: String(it?.qty ?? '').trim().slice(0, 60),
      unit: String(it?.unit || '').trim().slice(0, 40),
      note: String(it?.note || '').trim().slice(0, 200),
      amount: allowAmount ? parseAmount(it?.amount) : null,
    }))
    .filter((it) => it.name.length > 0);
}

function computeItemsTotal(items) {
  const sum = (items || []).reduce((acc, it) => acc + (Number(it?.amount) || 0), 0);
  return Math.round(sum * 100) / 100;
}

function parseItemsJson(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// POST /api/requisitions -> Farmer creates a fertilizer/material requisition request from an assessed plot
router.post('/requisitions', authRequired, asyncHandler(async (req, res) => {
  const { plotId, assessmentId, items, farmerNote, isUrgent } = req.body || {};
  const parsedPlotId = Number.parseInt(plotId, 10);
  const parsedAssessmentId = assessmentId ? Number.parseInt(assessmentId, 10) : null;
  // Farmers cannot set approved amounts; staff assign pricing on review/pricing endpoints
  const cleanItems = sanitizeItems(items, { allowAmount: false });

  if (!Number.isInteger(parsedPlotId)) {
    throw new AppError('กรุณาระบุแปลงอ้อยที่ต้องการขอเบิก', 400);
  }
  if (cleanItems.length === 0) {
    throw new AppError('กรุณาระบุรายการปุ๋ยหรือวัสดุอย่างน้อย 1 รายการ', 400);
  }

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  const plotRes = await pool.request()
    .input('plotId', parsedPlotId)
    .input('buriram', BURIRAM_PROVINCE)
    .query(`
      SELECT p.PlotID, p.PlotCode, p.AreaRai, p.Subdistrict, p.District, p.FarmerID,
             f.FullName AS FarmerName, f.QuotaCode, f.ZoneCode
      FROM FARM_PLOTS p
      JOIN FARMERS f ON f.FarmerID = p.FarmerID
      WHERE p.PlotID = @plotId AND p.Province = @buriram
    `);

  if (!plotRes.recordset.length) {
    throw new AppError('ไม่พบแปลงอ้อยในระบบ', 404);
  }
  const plot = plotRes.recordset[0];

  if (req.user.roleCode === 'FARMER' && Number(plot.FarmerID) !== Number(req.user.farmerId)) {
    throw new AppError('คุณสามารถส่งคำขอได้เฉพาะแปลงของตนเองเท่านั้น', 403);
  }

  // Optional suitability info for the email summary — must belong to the same plot
  let suitabilityLevel = null;
  let totalScore = null;
  if (Number.isInteger(parsedAssessmentId)) {
    const saRes = await pool.request()
      .input('aid', parsedAssessmentId)
      .input('plotId', plot.PlotID)
      .query('SELECT SuitabilityLevel, TotalScore FROM SUITABILITY_ASSESSMENTS WHERE AssessmentID = @aid AND PlotID = @plotId');
    if (!saRes.recordset.length) {
      throw new AppError('ไม่พบผลประเมินดินที่ตรงกับแปลงอ้อยนี้', 400);
    }
    suitabilityLevel = saRes.recordset[0].SuitabilityLevel;
    totalScore = saRes.recordset[0].TotalScore;
  }

  const urgentFlag = Boolean(isUrgent);
  const cleanNote = farmerNote ? String(farmerNote).trim().slice(0, 500) : null;
  const itemsJson = JSON.stringify(cleanItems);

  const insRes = await pool.request()
    .input('assessmentId', Number.isInteger(parsedAssessmentId) ? parsedAssessmentId : null)
    .input('plotId', plot.PlotID)
    .input('farmerId', plot.FarmerID)
    .input('zoneCode', plot.ZoneCode || null)
    .input('subdistrict', plot.Subdistrict || null)
    .input('district', plot.District || null)
    .input('itemsJson', itemsJson)
    .input('farmerNote', cleanNote)
    .input('isUrgent', urgentFlag)
    .query(`
      INSERT INTO MATERIAL_REQUISITIONS (
        AssessmentID, PlotID, FarmerID, ZoneCode, Subdistrict, District,
        ItemsJson, FarmerNote, IsUrgent, Status, CreatedAt, UpdatedAt
      )
      OUTPUT INSERTED.RequisitionID
      VALUES (
        @assessmentId, @plotId, @farmerId, @zoneCode, @subdistrict, @district,
        @itemsJson, @farmerNote, @isUrgent, 'PENDING', SYSUTCDATETIME(), SYSUTCDATETIME()
      )
    `);

  const requisitionId = Number(insRes.recordset[0].RequisitionID);

  // Route notifications & emails strictly to active admins responsible for this zone (or All Zones)
  const adminsRes = await pool.request().query(`
    SELECT u.UserID, u.Username, u.FullName, u.Email, u.ReceiveEmailAlerts, u.EmailUrgentOnly, u.AssignedZones
    FROM USERS u
    JOIN ROLES r ON r.RoleID = u.RoleID
    WHERE r.RoleCode <> 'FARMER' AND u.IsActive = 1
  `);

  const allAdmins = adminsRes.recordset || [];
  let zoneMatchedAdmins = allAdmins.filter((a) => userMatchesZone(a.AssignedZones, plot.ZoneCode));
  // Safety fallback: if no admin matched that zone, notify admins with All Zones or all active admins
  if (!zoneMatchedAdmins.length) {
    zoneMatchedAdmins = allAdmins;
  }

  const notifTitle = `คำขอเบิกปุ๋ย · โซน ${plot.ZoneCode || '-'}`;
  const notifMsg = `${plot.FarmerName} (โควตา ${plot.QuotaCode || '-'})`;

  // Batch-insert in-app bell notifications for all matched admins in 1 SQL round-trip
  if (zoneMatchedAdmins.length > 0) {
    const notifReq = pool.request()
      .input('reqId', requisitionId)
      .input('zoneCode', plot.ZoneCode || null)
      .input('title', notifTitle.slice(0, 200))
      .input('message', notifMsg.slice(0, 500))
      .input('isUrgent', urgentFlag);
    const valuesClauses = zoneMatchedAdmins.map((admin, idx) => {
      const paramName = `uid${idx}`;
      notifReq.input(paramName, Number(admin.UserID));
      return `(@${paramName}, @reqId, @zoneCode, @title, @message, @isUrgent, 0, SYSUTCDATETIME())`;
    });
    await notifReq.query(`
      INSERT INTO STAFF_NOTIFICATIONS (TargetUserID, RequisitionID, ZoneCode, Title, Message, IsUrgent, IsRead, CreatedAt)
      VALUES ${valuesClauses.join(', ')}
    `);
  }

  // Send real emails only to matched admins who enabled ReceiveEmailAlerts (and match urgent-only preference)
  const emailTargets = zoneMatchedAdmins.filter((a) => {
    if (!a.ReceiveEmailAlerts) return false;
    if (!a.Email || !String(a.Email).includes('@')) return false;
    if (a.EmailUrgentOnly && !urgentFlag) return false;
    return true;
  });

  const initialEmailStatus = !emailTargets.length
    ? 'NO_RECIPIENTS'
    : (isSmtpConfigured() ? 'QUEUED' : 'SKIPPED_NO_SMTP');

  await pool.request()
    .input('id', requisitionId)
    .input('emailStatus', initialEmailStatus)
    .input('emailCount', 0)
    .query(`
      UPDATE MATERIAL_REQUISITIONS
      SET EmailDeliveryStatus = @emailStatus, EmailRecipientCount = @emailCount
      WHERE RequisitionID = @id
    `);

  // Dispatch SMTP asynchronously so slow/unreachable mail servers never block the HTTP response
  if (initialEmailStatus === 'QUEUED') {
    const emailPayload = {
      requisitionId,
      farmerName: plot.FarmerName,
      quotaCode: plot.QuotaCode,
      plotCode: plot.PlotCode,
      areaRai: plot.AreaRai,
      zoneCode: plot.ZoneCode,
      subdistrict: plot.Subdistrict,
      district: plot.District,
      suitabilityLevel,
      totalScore,
      items: cleanItems,
      farmerNote: cleanNote,
      isUrgent: urgentFlag,
    };
    setImmediate(async () => {
      try {
        const emailResult = await sendRequisitionAlertEmails(emailTargets, emailPayload);
        const bgPool = await poolPromise;
        await bgPool.request()
          .input('id', requisitionId)
          .input('emailStatus', emailResult.status)
          .input('emailCount', emailResult.sentCount)
          .query(`
            UPDATE MATERIAL_REQUISITIONS
            SET EmailDeliveryStatus = @emailStatus, EmailRecipientCount = @emailCount
            WHERE RequisitionID = @id
          `);
      } catch (bgErr) {
        console.error('[mailer] Background email dispatch error:', bgErr?.message || bgErr);
      }
    });
  }

  res.status(201).json({
    RequisitionID: requisitionId,
    AssessmentID: parsedAssessmentId,
    PlotID: plot.PlotID,
    PlotCode: plot.PlotCode,
    ZoneCode: plot.ZoneCode,
    Items: cleanItems,
    FarmerNote: cleanNote,
    IsUrgent: urgentFlag,
    Status: 'PENDING',
    NotifiedAdminCount: zoneMatchedAdmins.length,
    EmailDeliveryStatus: initialEmailStatus,
    EmailRecipientCount: 0,
    EmailTargetCount: emailTargets.length,
  });
}));

// GET /api/requisitions/my -> Farmer's own requisition requests
router.get('/requisitions/my', authRequired, asyncHandler(async (req, res) => {
  const farmerId = req.user.roleCode === 'FARMER'
    ? Number(req.user.farmerId)
    : Number.parseInt(req.query.farmerId, 10);

  if (!Number.isInteger(farmerId)) return res.json([]);

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  const result = await pool.request()
    .input('farmerId', farmerId)
    .query(`
      SELECT r.*, p.PlotCode, p.AreaRai
      FROM MATERIAL_REQUISITIONS r
      JOIN FARM_PLOTS p ON p.PlotID = r.PlotID
      WHERE r.FarmerID = @farmerId
      ORDER BY r.CreatedAt DESC, r.RequisitionID DESC
    `);

  res.json((result.recordset || []).map((row) => ({
    ...row,
    Items: parseItemsJson(row.ItemsJson),
  })));
}));

// PATCH /api/requisitions/:id -> Farmer edits their own PENDING requisition before approval
router.patch('/requisitions/:id', authRequired, asyncHandler(async (req, res) => {
  const reqId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(reqId)) throw new AppError('Invalid requisition id', 400);

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  const check = await pool.request().input('id', reqId).query(
    'SELECT * FROM MATERIAL_REQUISITIONS WHERE RequisitionID = @id'
  );
  if (!check.recordset.length) throw new AppError('ไม่พบคำขอเบิกวัสดุนี้', 404);
  const existing = check.recordset[0];

  if (req.user.roleCode === 'FARMER' && Number(existing.FarmerID) !== Number(req.user.farmerId)) {
    throw new AppError('คุณสามารถแก้ไขได้เฉพาะคำขอของตนเองเท่านั้น', 403);
  }
  if (existing.Status !== 'PENDING') {
    throw new AppError('ไม่สามารถแก้ไขคำขอที่เจ้าหน้าที่พิจารณาแล้วได้', 409);
  }

  const { items, farmerNote, isUrgent } = req.body || {};
  const cleanItems = items !== undefined
    ? sanitizeItems(items, { allowAmount: false })
    : parseItemsJson(existing.ItemsJson);
  if (cleanItems.length === 0) {
    throw new AppError('กรุณาระบุรายการปุ๋ยหรือวัสดุอย่างน้อย 1 รายการ', 400);
  }

  const nextNote = farmerNote !== undefined ? (String(farmerNote).trim().slice(0, 500) || null) : existing.FarmerNote;
  const nextUrgent = isUrgent !== undefined ? Boolean(isUrgent) : Boolean(existing.IsUrgent);

  await pool.request()
    .input('id', reqId)
    .input('itemsJson', JSON.stringify(cleanItems))
    .input('farmerNote', nextNote)
    .input('isUrgent', nextUrgent)
    .query(`
      UPDATE MATERIAL_REQUISITIONS
      SET ItemsJson = @itemsJson, FarmerNote = @farmerNote, IsUrgent = @isUrgent, UpdatedAt = SYSUTCDATETIME()
      WHERE RequisitionID = @id
    `);

  // Keep unread notification urgency synced without adding verbose item details
  await pool.request()
    .input('reqId', reqId)
    .input('isUrgent', nextUrgent)
    .query(`
      UPDATE STAFF_NOTIFICATIONS
      SET IsUrgent = @isUrgent
      WHERE RequisitionID = @reqId AND IsRead = 0
    `);

  res.json({
    ...existing,
    Items: cleanItems,
    FarmerNote: nextNote,
    IsUrgent: nextUrgent,
  });
}));

// DELETE /api/requisitions/:id -> Farmer cancels/deletes PENDING requisition (or Admin deletes any)
router.delete('/requisitions/:id', authRequired, asyncHandler(async (req, res) => {
  const reqId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(reqId)) throw new AppError('Invalid requisition id', 400);

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  const check = await pool.request().input('id', reqId).query(
    'SELECT RequisitionID, FarmerID, Status FROM MATERIAL_REQUISITIONS WHERE RequisitionID = @id'
  );
  if (!check.recordset.length) throw new AppError('ไม่พบคำขอเบิกวัสดุนี้', 404);
  const existing = check.recordset[0];

  if (req.user.roleCode === 'FARMER') {
    if (Number(existing.FarmerID) !== Number(req.user.farmerId)) {
      throw new AppError('คุณสามารถยกเลิกได้เฉพาะคำขอของตนเองเท่านั้น', 403);
    }
    if (existing.Status !== 'PENDING') {
      throw new AppError('ไม่สามารถยกเลิกคำขอที่เจ้าหน้าที่พิจารณาแล้วได้', 409);
    }
  }

  await pool.request().input('id', reqId).query(`
    DELETE FROM STAFF_NOTIFICATIONS WHERE RequisitionID = @id;
    DELETE FROM MATERIAL_REQUISITIONS WHERE RequisitionID = @id;
  `);

  res.json({ deleted: true, requisitionId: reqId });
}));

// GET /api/requisitions -> Staff/Admin view grouped/filtered by Zone & Status
router.get('/requisitions', authRequired, asyncHandler(async (req, res) => {
  if (req.user.roleCode === 'FARMER') {
    throw new AppError('เฉพาะเจ้าหน้าที่โรงงานเท่านั้น', 403);
  }

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  const status = String(req.query.status || '').trim().toUpperCase();
  const zone = String(req.query.zone || '').trim();
  const search = String(req.query.search || '').trim();
  const urgentOnly = req.query.urgentOnly === '1' || req.query.urgentOnly === 'true';
  const myZonesOnly = req.query.myZonesOnly === '1' || req.query.myZonesOnly === 'true';

  const meRes = await pool.request().input('uid', Number(req.user.userId)).query(
    'SELECT AssignedZones FROM USERS WHERE UserID = @uid'
  );
  const myAssignedZones = meRes.recordset[0]?.AssignedZones || null;

  const whereParts = ['p.Province = @buriram'];
  const listReq = pool.request().input('buriram', BURIRAM_PROVINCE);

  if (['PENDING', 'APPROVED', 'PICKED_UP', 'REJECTED'].includes(status)) {
    whereParts.push('r.Status = @status');
    listReq.input('status', status);
  }
  if (zone) {
    whereParts.push('r.ZoneCode = @zone');
    listReq.input('zone', zone);
  }
  if (urgentOnly) {
    whereParts.push('r.IsUrgent = 1');
  }
  if (search) {
    whereParts.push(`(
      f.FullName LIKE @search OR
      f.QuotaCode LIKE @search OR
      p.PlotCode LIKE @search OR
      r.Subdistrict LIKE @search OR
      r.ZoneCode LIKE @search
    )`);
    listReq.input('search', `%${search}%`);
  }

  if (myZonesOnly && myAssignedZones) {
    const assignedList = myAssignedZones
      .split(',')
      .map((z) => z.trim())
      .filter(Boolean);
    if (assignedList.length > 0) {
      const zParams = assignedList.map((z, idx) => {
        const pName = `myZone${idx}`;
        listReq.input(pName, z);
        return `@${pName}`;
      });
      whereParts.push(`(r.ZoneCode IS NULL OR r.ZoneCode IN (${zParams.join(', ')}))`);
    }
  }

  const [listRes, summaryRes, zonesRes] = await Promise.all([
    listReq.query(`
      SELECT TOP 200
        r.*,
        p.PlotCode,
        p.AreaRai,
        f.FullName AS FarmerName,
        f.QuotaCode,
        fu.Phone AS FarmerPhone,
        sa.SuitabilityLevel,
        sa.TotalScore,
        st.PH, st.OM, st.NitrogenN, st.PhosphorusP, st.PotassiumK,
        COALESCE(yp.PredictedTons, lc.TargetTons, hr.ActualInputTons, p.AreaRai * 10.0) AS ExpectedTons
      FROM MATERIAL_REQUISITIONS r
      JOIN FARM_PLOTS p ON p.PlotID = r.PlotID
      JOIN FARMERS f ON f.FarmerID = r.FarmerID
      OUTER APPLY (
        SELECT TOP 1 Phone
        FROM USERS u
        WHERE u.FarmerID = f.FarmerID AND u.Phone IS NOT NULL
        ORDER BY u.UserID DESC
      ) fu
      LEFT JOIN SUITABILITY_ASSESSMENTS sa ON sa.AssessmentID = r.AssessmentID
      OUTER APPLY (
        SELECT TOP 1 PredictedTons
        FROM YIELD_PREDICTIONS y
        WHERE y.PlotID = r.PlotID
        ORDER BY y.PredictionID DESC
      ) yp
      OUTER APPLY (
        SELECT TOP 1 TargetTons
        FROM CULTIVATIONS c
        WHERE c.PlotID = r.PlotID
        ORDER BY c.SeasonYear DESC, c.CultivationID DESC
      ) lc
      OUTER APPLY (
        SELECT TOP 1 ActualInputTons
        FROM HARVEST_RECORDS h
        WHERE h.PlotID = r.PlotID
        ORDER BY h.HarvestID DESC
      ) hr
      OUTER APPLY (
        SELECT TOP 1 PH, OM, NitrogenN, PhosphorusP, PotassiumK
        FROM SOIL_TESTS s
        WHERE s.PlotID = r.PlotID
        ORDER BY s.CreatedAt DESC, s.SoilTestID DESC
      ) st
      WHERE ${whereParts.join(' AND ')}
      ORDER BY
        CASE r.Status
          WHEN 'PENDING' THEN 0
          WHEN 'APPROVED' THEN 1
          WHEN 'PICKED_UP' THEN 2
          ELSE 3
        END ASC,
        r.IsUrgent DESC,
        r.CreatedAt DESC
    `),
    pool.request().input('buriram', BURIRAM_PROVINCE).query(`
      SELECT
        COUNT(*) AS Total,
        SUM(CASE WHEN r.Status = 'PENDING' THEN 1 ELSE 0 END) AS PendingCount,
        SUM(CASE WHEN r.Status = 'PENDING' AND r.IsUrgent = 1 THEN 1 ELSE 0 END) AS UrgentPendingCount,
        SUM(CASE WHEN r.Status = 'APPROVED' THEN 1 ELSE 0 END) AS ApprovedCount,
        SUM(CASE WHEN r.Status = 'PICKED_UP' THEN 1 ELSE 0 END) AS PickedUpCount,
        SUM(CASE WHEN r.Status = 'REJECTED' THEN 1 ELSE 0 END) AS RejectedCount,
        SUM(CASE WHEN r.Status IN ('APPROVED', 'PICKED_UP') THEN COALESCE(r.TotalApprovedAmount, 0) ELSE 0 END) AS TotalApprovedAmount,
        SUM(CASE WHEN r.Status = 'PICKED_UP' THEN COALESCE(r.TotalApprovedAmount, 0) ELSE 0 END) AS TotalPickedUpAmount,
        SUM(CASE WHEN r.Status = 'APPROVED' THEN COALESCE(r.TotalApprovedAmount, 0) ELSE 0 END) AS TotalAwaitingPickupAmount
      FROM MATERIAL_REQUISITIONS r
      JOIN FARM_PLOTS p ON p.PlotID = r.PlotID
      WHERE p.Province = @buriram
    `),
    pool.request().input('buriram', BURIRAM_PROVINCE).query(`
      SELECT DISTINCT r.ZoneCode
      FROM MATERIAL_REQUISITIONS r
      JOIN FARM_PLOTS p ON p.PlotID = r.PlotID
      WHERE p.Province = @buriram AND r.ZoneCode IS NOT NULL AND LTRIM(RTRIM(r.ZoneCode)) <> ''
      ORDER BY r.ZoneCode
    `),
  ]);

  const rows = (listRes.recordset || []).map((row) => {
    const { ItemsJson, ...rest } = row;
    const items = parseItemsJson(ItemsJson);
    const expectedTons = Math.round((Number(row.ExpectedTons) || 0) * 10) / 10;
    const expectedRevenue = Math.round(expectedTons * CANE_PRICE_PER_TON);
    return {
      ...rest,
      TotalApprovedAmount: Number(row.TotalApprovedAmount || 0),
      ExpectedTons: expectedTons,
      ExpectedRevenue: expectedRevenue,
      Items: items,
    };
  });

  const s = summaryRes.recordset[0] || {};
  res.json({
    summary: {
      total: Number(s.Total || 0),
      pendingCount: Number(s.PendingCount || 0),
      urgentPendingCount: Number(s.UrgentPendingCount || 0),
      approvedCount: Number(s.ApprovedCount || 0),
      pickedUpCount: Number(s.PickedUpCount || 0),
      rejectedCount: Number(s.RejectedCount || 0),
      totalApprovedAmount: Number(s.TotalApprovedAmount || 0),
      totalPickedUpAmount: Number(s.TotalPickedUpAmount || 0),
      totalAwaitingPickupAmount: Number(s.TotalAwaitingPickupAmount || 0),
    },
    zones: (zonesRes.recordset || []).map((z) => z.ZoneCode),
    myAssignedZones,
    data: rows,
  });
}));

// GET /api/requisitions/dashboard-summary -> Executive budget & farmer ROI overview for /dashboard
router.get('/requisitions/dashboard-summary', authRequired, asyncHandler(async (req, res) => {
  if (req.user.roleCode === 'FARMER') {
    throw new AppError('เฉพาะเจ้าหน้าที่โรงงานเท่านั้น', 403);
  }

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  const whereParts = ['p.Province = @buriram'];
  const qReq = pool.request().input('buriram', BURIRAM_PROVINCE);
  if (req.query.zone) { whereParts.push('r.ZoneCode = @zone'); qReq.input('zone', String(req.query.zone)); }
  if (req.query.district) { whereParts.push('p.District = @district'); qReq.input('district', String(req.query.district)); }
  if (req.query.subdistrict) { whereParts.push('p.Subdistrict = @subdistrict'); qReq.input('subdistrict', String(req.query.subdistrict)); }
  if (req.query.section) { whereParts.push('f.SectionCode = @section'); qReq.input('section', String(req.query.section)); }

  const rowsRes = await qReq.query(`
    SELECT
      r.RequisitionID, r.FarmerID, r.PlotID, r.ZoneCode, r.Status,
      COALESCE(r.TotalApprovedAmount, 0) AS TotalApprovedAmount,
      r.CreatedAt, r.PickedUpAt,
      f.FullName AS FarmerName, f.QuotaCode,
      p.AreaRai,
      COALESCE(yp.PredictedTons, lc.TargetTons, hr.ActualInputTons, p.AreaRai * 10.0) AS ExpectedTons
    FROM MATERIAL_REQUISITIONS r
    JOIN FARM_PLOTS p ON p.PlotID = r.PlotID
    JOIN FARMERS f ON f.FarmerID = r.FarmerID
    OUTER APPLY (
      SELECT TOP 1 PredictedTons FROM YIELD_PREDICTIONS y WHERE y.PlotID = r.PlotID ORDER BY y.PredictionID DESC
    ) yp
    OUTER APPLY (
      SELECT TOP 1 TargetTons FROM CULTIVATIONS c WHERE c.PlotID = r.PlotID ORDER BY c.SeasonYear DESC, c.CultivationID DESC
    ) lc
    OUTER APPLY (
      SELECT TOP 1 ActualInputTons FROM HARVEST_RECORDS h WHERE h.PlotID = r.PlotID ORDER BY h.HarvestID DESC
    ) hr
    WHERE ${whereParts.join(' AND ')}
  `);

  const rows = rowsRes.recordset || [];
  let pendingCount = 0;
  let approvedCount = 0;
  let pickedUpCount = 0;
  let rejectedCount = 0;
  let totalApprovedBudget = 0;
  let disbursedBudget = 0;
  let awaitingPickupBudget = 0;

  const zoneMap = new Map();
  const farmerMap = new Map();
  const seenPlotRevenue = new Map(); // avoid double-counting same plot revenue across multiple requests

  for (const r of rows) {
    const amt = Number(r.TotalApprovedAmount || 0);
    const tons = Number(r.ExpectedTons || 0);
    const rev = tons * CANE_PRICE_PER_TON;
    const isCommitted = r.Status === 'APPROVED' || r.Status === 'PICKED_UP';

    if (r.Status === 'PENDING') pendingCount++;
    else if (r.Status === 'APPROVED') { approvedCount++; awaitingPickupBudget += amt; totalApprovedBudget += amt; }
    else if (r.Status === 'PICKED_UP') { pickedUpCount++; disbursedBudget += amt; totalApprovedBudget += amt; }
    else if (r.Status === 'REJECTED') rejectedCount++;

    if (isCommitted) {
      const zKey = r.ZoneCode || 'ไม่ระบุโซน';
      if (!zoneMap.has(zKey)) {
        zoneMap.set(zKey, {
          ZoneCode: zKey,
          RequestCount: 0,
          ApprovedBudget: 0,
          DisbursedBudget: 0,
          AwaitingBudget: 0,
          ExpectedRevenue: 0,
          plotIds: new Set(),
        });
      }
      const zg = zoneMap.get(zKey);
      zg.RequestCount++;
      zg.ApprovedBudget += amt;
      if (r.Status === 'PICKED_UP') zg.DisbursedBudget += amt;
      else zg.AwaitingBudget += amt;
      if (!zg.plotIds.has(r.PlotID)) {
        zg.plotIds.add(r.PlotID);
        zg.ExpectedRevenue += rev;
      }

      const fKey = Number(r.FarmerID);
      if (!farmerMap.has(fKey)) {
        farmerMap.set(fKey, {
          FarmerID: fKey,
          FarmerName: r.FarmerName,
          QuotaCode: r.QuotaCode,
          ZoneCode: r.ZoneCode || '-',
          RequestCount: 0,
          ApprovedCount: 0,
          PickedUpCount: 0,
          TotalBudgetOut: 0,
          DisbursedAmount: 0,
          AwaitingAmount: 0,
          ExpectedTons: 0,
          ExpectedRevenue: 0,
          plotIds: new Set(),
        });
      }
      const fg = farmerMap.get(fKey);
      fg.RequestCount++;
      if (r.Status === 'PICKED_UP') { fg.PickedUpCount++; fg.DisbursedAmount += amt; }
      else { fg.ApprovedCount++; fg.AwaitingAmount += amt; }
      fg.TotalBudgetOut += amt;
      if (!fg.plotIds.has(r.PlotID)) {
        fg.plotIds.add(r.PlotID);
        fg.ExpectedTons += tons;
        fg.ExpectedRevenue += rev;
      }

      if (!seenPlotRevenue.has(r.PlotID)) {
        seenPlotRevenue.set(r.PlotID, rev);
      }
    }
  }

  let totalExpectedRevenue = 0;
  for (const rev of seenPlotRevenue.values()) totalExpectedRevenue += rev;

  const avgCostToRevenuePct =
    totalExpectedRevenue > 0
      ? Math.round((totalApprovedBudget / totalExpectedRevenue) * 1000) / 10
      : null;

  const byZone = Array.from(zoneMap.values())
    .map(({ plotIds, ...z }) => ({
      ...z,
      ApprovedBudget: Math.round(z.ApprovedBudget),
      DisbursedBudget: Math.round(z.DisbursedBudget),
      AwaitingBudget: Math.round(z.AwaitingBudget),
      ExpectedRevenue: Math.round(z.ExpectedRevenue),
      CostRatioPct: z.ExpectedRevenue > 0 ? Math.round((z.ApprovedBudget / z.ExpectedRevenue) * 1000) / 10 : null,
    }))
    .sort((a, b) => b.ApprovedBudget - a.ApprovedBudget);

  const byFarmer = Array.from(farmerMap.values())
    .map(({ plotIds, ...fg }) => {
      const budget = Math.round(fg.TotalBudgetOut);
      const rev = Math.round(fg.ExpectedRevenue);
      const ratio = rev > 0 ? Math.round((budget / rev) * 1000) / 10 : null;
      let verdict = 'รอระบุยอด';
      let verdictTone = 'neutral';
      if (budget > 0) {
        if (ratio === null || ratio <= 25) { verdict = 'คุ้มทุนดี'; verdictTone = 'good'; }
        else if (ratio <= 45) { verdict = 'อยู่ในเกณฑ์'; verdictTone = 'ok'; }
        else if (ratio <= 65) { verdict = 'ควรติดตาม'; verdictTone = 'warn'; }
        else { verdict = 'เสี่ยงเกินงบ'; verdictTone = 'danger'; }
      }
      return {
        ...fg,
        TotalBudgetOut: budget,
        DisbursedAmount: Math.round(fg.DisbursedAmount),
        AwaitingAmount: Math.round(fg.AwaitingAmount),
        ExpectedTons: Math.round(fg.ExpectedTons * 10) / 10,
        ExpectedRevenue: rev,
        NetMargin: rev - budget,
        CostRatioPct: ratio,
        Verdict: verdict,
        VerdictTone: verdictTone,
      };
    })
    .sort((a, b) => b.TotalBudgetOut - a.TotalBudgetOut);

  res.json({
    summary: {
      totalRequests: rows.length,
      pendingCount,
      approvedCount,
      pickedUpCount,
      rejectedCount,
      totalApprovedBudget: Math.round(totalApprovedBudget),
      disbursedBudget: Math.round(disbursedBudget),
      awaitingPickupBudget: Math.round(awaitingPickupBudget),
      totalExpectedRevenue: Math.round(totalExpectedRevenue),
      netExpectedMargin: Math.round(totalExpectedRevenue - totalApprovedBudget),
      avgCostToRevenuePct,
    },
    byZone,
    byFarmer,
  });
}));

// PATCH /api/requisitions/:id/review -> Admin approves or rejects a requisition
router.patch('/requisitions/:id/review', authRequired, asyncHandler(async (req, res) => {
  if (req.user.roleCode === 'FARMER') {
    throw new AppError('เฉพาะเจ้าหน้าที่โรงงานเท่านั้นที่อนุมัติคำขอได้', 403);
  }

  const reqId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(reqId)) throw new AppError('Invalid requisition id', 400);

  const nextStatus = String(req.body?.status || '').trim().toUpperCase();
  if (!['APPROVED', 'REJECTED'].includes(nextStatus)) {
    throw new AppError('สถานะการพิจารณาต้องเป็น APPROVED หรือ REJECTED เท่านั้น', 400);
  }
  const adminNote = req.body?.adminNote ? String(req.body.adminNote).trim().slice(0, 500) : null;

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  const check = await pool.request().input('id', reqId).query(
    'SELECT RequisitionID, ItemsJson FROM MATERIAL_REQUISITIONS WHERE RequisitionID = @id'
  );
  if (!check.recordset.length) throw new AppError('ไม่พบคำขอเบิกวัสดุนี้', 404);

  const incomingItems = Array.isArray(req.body?.items)
    ? sanitizeItems(req.body.items)
    : parseItemsJson(check.recordset[0].ItemsJson);

  let totalApprovedAmount = 0;
  if (nextStatus === 'APPROVED') {
    const computedSum = computeItemsTotal(incomingItems);
    const explicitTotal = parseAmount(req.body?.totalApprovedAmount);
    totalApprovedAmount = computedSum > 0 ? computedSum : (explicitTotal ?? 0);
  }

  const reviewerRes = await pool.request().input('uid', Number(req.user.userId)).query(
    'SELECT FullName, Username FROM USERS WHERE UserID = @uid'
  );
  const reviewerName = reviewerRes.recordset[0]?.FullName || reviewerRes.recordset[0]?.Username || 'ผู้ดูแลระบบ';

  await pool.request()
    .input('id', reqId)
    .input('status', nextStatus)
    .input('adminNote', adminNote)
    .input('itemsJson', JSON.stringify(incomingItems))
    .input('totalApprovedAmount', totalApprovedAmount)
    .input('reviewerId', Number(req.user.userId))
    .input('reviewerName', reviewerName)
    .query(`
      UPDATE MATERIAL_REQUISITIONS
      SET Status = @status,
          AdminNote = @adminNote,
          ItemsJson = @itemsJson,
          TotalApprovedAmount = @totalApprovedAmount,
          ReviewedByUserID = @reviewerId,
          ReviewedByName = @reviewerName,
          ReviewedAt = SYSUTCDATETIME(),
          UpdatedAt = SYSUTCDATETIME()
      WHERE RequisitionID = @id;

      UPDATE STAFF_NOTIFICATIONS
      SET IsRead = 1
      WHERE RequisitionID = @id;
    `);

  res.json({
    requisitionId: reqId,
    status: nextStatus,
    adminNote,
    items: incomingItems,
    totalApprovedAmount,
    reviewedByName: reviewerName,
  });
}));

// PATCH /api/requisitions/:id/pricing -> Admin enters/updates per-item Baht prices on an existing request
router.patch('/requisitions/:id/pricing', authRequired, asyncHandler(async (req, res) => {
  if (req.user.roleCode === 'FARMER') {
    throw new AppError('เฉพาะเจ้าหน้าที่โรงงานเท่านั้นที่ระบุยอดเงินได้', 403);
  }

  const reqId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(reqId)) throw new AppError('Invalid requisition id', 400);

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  const check = await pool.request().input('id', reqId).query(
    'SELECT RequisitionID, ItemsJson FROM MATERIAL_REQUISITIONS WHERE RequisitionID = @id'
  );
  if (!check.recordset.length) throw new AppError('ไม่พบคำขอเบิกวัสดุนี้', 404);

  const cleanItems = sanitizeItems(req.body?.items);
  if (!cleanItems.length) throw new AppError('กรุณาระบุรายการปุ๋ย/วัสดุอย่างน้อย 1 รายการ', 400);

  const computedSum = computeItemsTotal(cleanItems);
  const explicitTotal = parseAmount(req.body?.totalApprovedAmount);
  const totalApprovedAmount = computedSum > 0 ? computedSum : (explicitTotal ?? 0);

  await pool.request()
    .input('id', reqId)
    .input('itemsJson', JSON.stringify(cleanItems))
    .input('totalApprovedAmount', totalApprovedAmount)
    .query(`
      UPDATE MATERIAL_REQUISITIONS
      SET ItemsJson = @itemsJson,
          TotalApprovedAmount = @totalApprovedAmount,
          UpdatedAt = SYSUTCDATETIME()
      WHERE RequisitionID = @id
    `);

  res.json({
    requisitionId: reqId,
    items: cleanItems,
    totalApprovedAmount,
  });
}));

// PATCH /api/requisitions/:id/pickup -> Admin marks an APPROVED requisition as PICKED_UP (or reverts back to APPROVED)
router.patch('/requisitions/:id/pickup', authRequired, asyncHandler(async (req, res) => {
  if (req.user.roleCode === 'FARMER') {
    throw new AppError('เฉพาะเจ้าหน้าที่โรงงานเท่านั้นที่บันทึกการรับปุ๋ยได้', 403);
  }

  const reqId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(reqId)) throw new AppError('Invalid requisition id', 400);

  const pickedUp = req.body?.pickedUp !== false; // default true

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  const check = await pool.request().input('id', reqId).query(
    'SELECT RequisitionID, Status FROM MATERIAL_REQUISITIONS WHERE RequisitionID = @id'
  );
  if (!check.recordset.length) throw new AppError('ไม่พบคำขอเบิกวัสดุนี้', 404);

  const currentStatus = check.recordset[0].Status;
  if (pickedUp && currentStatus !== 'APPROVED' && currentStatus !== 'PICKED_UP') {
    throw new AppError('สามารถบันทึกเข้ารับของได้เฉพาะคำขอที่อนุมัติแล้วเท่านั้น', 409);
  }
  if (!pickedUp && currentStatus !== 'PICKED_UP') {
    throw new AppError('ย้อนสถานะได้เฉพาะคำขอที่บันทึกรับของแล้วเท่านั้น', 409);
  }

  const staffRes = await pool.request().input('uid', Number(req.user.userId)).query(
    'SELECT FullName, Username FROM USERS WHERE UserID = @uid'
  );
  const staffName = staffRes.recordset[0]?.FullName || staffRes.recordset[0]?.Username || 'ผู้ดูแลระบบ';

  if (pickedUp) {
    await pool.request()
      .input('id', reqId)
      .input('staffId', Number(req.user.userId))
      .input('staffName', staffName)
      .query(`
        UPDATE MATERIAL_REQUISITIONS
        SET Status = 'PICKED_UP',
            PickedUpAt = SYSUTCDATETIME(),
            PickedUpByUserID = @staffId,
            PickedUpByName = @staffName,
            UpdatedAt = SYSUTCDATETIME()
        WHERE RequisitionID = @id
      `);

    return res.json({
      requisitionId: reqId,
      status: 'PICKED_UP',
      pickedUpByName: staffName,
    });
  }

  await pool.request()
    .input('id', reqId)
    .query(`
      UPDATE MATERIAL_REQUISITIONS
      SET Status = 'APPROVED',
          PickedUpAt = NULL,
          PickedUpByUserID = NULL,
          PickedUpByName = NULL,
          UpdatedAt = SYSUTCDATETIME()
      WHERE RequisitionID = @id
    `);

  res.json({
    requisitionId: reqId,
    status: 'APPROVED',
    pickedUpByName: null,
  });
}));

// GET /api/notifications -> Notification bell items for the logged-in Admin/Staff
router.get('/notifications', authRequired, asyncHandler(async (req, res) => {
  if (req.user.roleCode === 'FARMER') {
    return res.json({ unreadCount: 0, pendingRequisitions: 0, items: [] });
  }

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  const uid = Number(req.user.userId);
  const [itemsRes, unreadRes, pendingRes] = await Promise.all([
    pool.request().input('uid', uid).query(`
      SELECT TOP 25
        n.*,
        r.Status AS RequisitionStatus,
        f.FullName AS FarmerName,
        f.QuotaCode
      FROM STAFF_NOTIFICATIONS n
      LEFT JOIN MATERIAL_REQUISITIONS r ON r.RequisitionID = n.RequisitionID
      LEFT JOIN FARMERS f ON f.FarmerID = r.FarmerID
      WHERE n.TargetUserID = @uid OR n.TargetUserID IS NULL
      ORDER BY n.IsRead ASC, n.IsUrgent DESC, n.CreatedAt DESC, n.NotificationID DESC
    `),
    pool.request().input('uid', uid).query(`
      SELECT COUNT(*) AS cnt
      FROM STAFF_NOTIFICATIONS
      WHERE (TargetUserID = @uid OR TargetUserID IS NULL) AND IsRead = 0
    `),
    pool.request().query(`
      SELECT COUNT(*) AS cnt FROM MATERIAL_REQUISITIONS WHERE Status = 'PENDING'
    `),
  ]);

  res.json({
    unreadCount: Number(unreadRes.recordset[0]?.cnt || 0),
    pendingRequisitions: Number(pendingRes.recordset[0]?.cnt || 0),
    items: itemsRes.recordset || [],
  });
}));

// PATCH /api/notifications/:id/read -> Mark one notification as read
router.patch('/notifications/:id/read', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) throw new AppError('Invalid notification id', 400);

  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  await pool.request()
    .input('id', id)
    .input('uid', Number(req.user.userId))
    .query(`
      UPDATE STAFF_NOTIFICATIONS
      SET IsRead = 1
      WHERE NotificationID = @id AND (TargetUserID = @uid OR TargetUserID IS NULL)
    `);

  res.json({ ok: true });
}));

// POST /api/notifications/read-all -> Mark all notifications as read for current Admin
router.post('/notifications/read-all', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const pool = await poolPromise;
  await ensureRequisitionSchema(pool);

  await pool.request()
    .input('uid', Number(req.user.userId))
    .query(`
      UPDATE STAFF_NOTIFICATIONS
      SET IsRead = 1
      WHERE (TargetUserID = @uid OR TargetUserID IS NULL) AND IsRead = 0
    `);

  res.json({ ok: true });
}));

module.exports = router;
