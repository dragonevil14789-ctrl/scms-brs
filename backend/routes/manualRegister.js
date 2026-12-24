// backend/routes/manualRegister.js
// ลงทะเบียนเกษตรกรด้วยมือ (รองรับหลายแปลง + ชนิดอ้อย)
const express = require('express');
const sql = require('mssql');
const { poolPromise } = require('../db');
const { authRequired } = require('../middleware/authRequired');
const { requireRole } = require('../middleware/requireRole');
const { asyncHandler } = require('../utils/asyncHandler');
const { normalizeCitizenId, ensureCitizenIdSchema, syncFarmerUserAccount } = require('../utils/citizenId');

const router = express.Router();
const staffOnly = [authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF')];
const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
// วันที่ต้องเป็น ปปปป-ดด-วว และมีอยู่จริงในปฏิทิน (เช่น 2026-02-30 ไม่ผ่าน)
const isIsoDate = (v) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

// ---------- คอลัมน์เบอร์โทรใน FARMERS (ไม่มีจะสร้าง PhoneNumber ให้) ----------
const PHONE_COLUMN_CANDIDATES = ['PhoneNumber', 'Phone', 'PhoneNo', 'Tel', 'Telephone', 'MobilePhone', 'Mobile'];
let farmerPhoneColumnPromise = null;
async function resolveFarmerPhoneColumn(pool) {
  if (!farmerPhoneColumnPromise) {
    farmerPhoneColumnPromise = (async () => {
      const r = await pool.request().query(`
        SELECT name FROM sys.columns
        WHERE object_id = OBJECT_ID('dbo.FARMERS')
          AND name IN ('PhoneNumber','Phone','PhoneNo','Tel','Telephone','MobilePhone','Mobile')
      `);
      const existing = r.recordset.map((x) => x.name);
      const found = PHONE_COLUMN_CANDIDATES.find((c) => existing.includes(c));
      if (found) return found;
      await pool.request().query(`
        IF COL_LENGTH('dbo.FARMERS', 'PhoneNumber') IS NULL
          ALTER TABLE dbo.FARMERS ADD PhoneNumber NVARCHAR(20) NULL;
      `);
      return 'PhoneNumber';
    })().catch((err) => {
      farmerPhoneColumnPromise = null;
      throw err;
    });
  }
  return farmerPhoneColumnPromise;
}

// ---------- GET ตัวเลือกชนิดอ้อย / พันธุ์อ้อย ----------
router.get('/import/manual-register/options', ...staffOnly, asyncHandler(async (req, res) => {
  const pool = await poolPromise;
  let types = [];
  let varieties = [];
  try {
    const t = await pool.request().query(
      'SELECT SugarcaneTypeID AS id, TypeCode AS code, TypeName AS name FROM SUGARCANE_TYPES ORDER BY SugarcaneTypeID'
    );
    types = t.recordset;
  } catch (e) {
    console.warn('Load SUGARCANE_TYPES failed:', e.message);
  }
  try {
    const v = await pool.request().query(
      'SELECT VarietyID AS id, VarietyName AS name FROM SUGARCANE_VARIETIES ORDER BY VarietyName'
    );
    varieties = v.recordset;
  } catch (e) {
    console.warn('Load SUGARCANE_VARIETIES failed:', e.message);
  }
  res.json({ types, varieties });
}));

// ---------- POST ลงทะเบียน ----------
router.post('/import/manual-register', ...staffOnly, asyncHandler(async (req, res) => {
  const b = req.body || {};

  // ข้อมูลเกษตรกร
  const prefix = str(b.prefix);
  const firstName = str(b.firstName);
  const lastName = str(b.lastName);
  const citizenId = String(normalizeCitizenId(b.citizenId) || '').replace(/\D/g, '');
  const phone = str(b.phone).replace(/\D/g, '');
  const quotaCode = str(b.quotaCode);
  const zoneCode = str(b.zoneCode) || null;
  const sectionCode = str(b.sectionCode) || null;
  const routeNo = parseInt(b.routeNo, 10) || null;

  if (!firstName) return res.status(400).json({ error: 'กรุณากรอกชื่อ' });
  if (!lastName) return res.status(400).json({ error: 'กรุณากรอกนามสกุล' });
  if (!/^\d{13}$/.test(citizenId)) return res.status(400).json({ error: 'เลขบัตรประชาชนต้องเป็นตัวเลข 13 หลัก' });
  if (!/^0\d{8,9}$/.test(phone)) return res.status(400).json({ error: 'เบอร์โทรไม่ถูกต้อง (ต้องขึ้นต้นด้วย 0 และมี 9-10 หลัก)' });
  if (!quotaCode) return res.status(400).json({ error: 'กรุณากรอกเลขโควตา' });

  const fullName = `${prefix}${firstName} ${lastName}`.trim();

  // ข้อมูลแปลง (หลายแปลง)
  const rawPlots = Array.isArray(b.plots) ? b.plots : (b.plot ? [b.plot] : []);
  const plots = [];
  const seen = new Set();
  for (let i = 0; i < rawPlots.length; i++) {
    const p = rawPlots[i] || {};
    const label = `แปลงที่ ${i + 1}`;
    const plotCode = str(p.plotCode);
    if (!plotCode) return res.status(400).json({ error: `${label}: กรุณากรอกรหัสแปลง` });
    const key = plotCode.toLowerCase();
    if (seen.has(key)) return res.status(400).json({ error: `${label}: รหัสแปลง ${plotCode} ซ้ำกับแปลงอื่นในฟอร์ม` });
    seen.add(key);
    const areaRai = parseFloat(p.areaRai);
    if (!(areaRai > 0)) return res.status(400).json({ error: `${label}: พื้นที่ต้องมากกว่า 0 ไร่` });
    const plantingDate = str(p.plantingDate);
    if (plantingDate && !isIsoDate(plantingDate)) {
      return res.status(400).json({ error: `${label}: วันที่ปลูกไม่ถูกต้อง (ต้องเป็นรูปแบบ ปปปป-ดด-วว เช่น 2026-11-15)` });
    }
    const typeId = parseInt(p.sugarcaneTypeId, 10);
    const targetYield = parseFloat(p.targetYield) || 15.0;
    plots.push({
      plotCode,
      areaRai,
      sugarcaneTypeId: Number.isFinite(typeId) ? typeId : null,
      varietyName: str(p.varietyName) || 'CSB08-108',
      seasonYear: str(p.seasonYear) || '2568/2569',
      plantingDate: plantingDate || null,
      subdistrict: str(p.subdistrict) || null,
      district: str(p.district) || null,
      province: str(p.province) || 'บุรีรัมย์',
      ownership: str(p.ownership) || 'ตนเอง',
      targetYield,
      targetTons: +(areaRai * targetYield).toFixed(2),
    });
  }

  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);
  const phoneCol = await resolveFarmerPhoneColumn(pool); // มาจาก whitelist เท่านั้น

  // ตรวจข้อมูลซ้ำในระบบ
  const dupQuota = await pool.request().input('quota', quotaCode)
    .query('SELECT TOP 1 FarmerID FROM FARMERS WHERE QuotaCode = @quota');
  if (dupQuota.recordset.length) return res.status(409).json({ error: `เลขโควตา ${quotaCode} มีในระบบแล้ว` });

  const dupCid = await pool.request().input('cid', citizenId)
    .query('SELECT TOP 1 FarmerID FROM FARMERS WHERE CitizenID = @cid');
  if (dupCid.recordset.length) return res.status(409).json({ error: 'เลขบัตรประชาชนนี้ลงทะเบียนไว้แล้ว' });

  const existingPlots = [];
  for (const p of plots) {
    const r = await pool.request().input('plotCode', p.plotCode)
      .query('SELECT TOP 1 PlotID FROM FARM_PLOTS WHERE PlotCode = @plotCode');
    if (r.recordset.length) existingPlots.push(p.plotCode);
  }
  if (existingPlots.length) {
    return res.status(409).json({ error: `รหัสแปลงนี้มีในระบบแล้ว: ${existingPlots.join(', ')}` });
  }

  // บันทึกแบบ Transaction
  let farmerId = null;
  const plotIds = [];
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const fIns = await new sql.Request(tx)
      .input('quota', quotaCode)
      .input('citizenId', citizenId)
      .input('name', fullName)
      .input('zone', zoneCode)
      .input('section', sectionCode)
      .input('route', routeNo)
      .input('phone', phone)
      .query(`
        INSERT INTO FARMERS (QuotaCode, CitizenID, FullName, ZoneCode, SectionCode, RouteNo, ${phoneCol}, CreatedAt)
        OUTPUT INSERTED.FarmerID
        VALUES (@quota, @citizenId, @name, @zone, @section, @route, @phone, SYSUTCDATETIME())
      `);
    farmerId = Number(fIns.recordset[0]?.FarmerID);

    const varietyCache = new Map();
    for (const p of plots) {
      const vKey = p.varietyName.toLowerCase();
      let varietyId = varietyCache.get(vKey);
      if (!varietyId) {
        const vSel = await new sql.Request(tx).input('vname', p.varietyName)
          .query('SELECT TOP 1 VarietyID FROM SUGARCANE_VARIETIES WHERE LOWER(LTRIM(RTRIM(VarietyName))) = LOWER(@vname)');
        varietyId = vSel.recordset[0]?.VarietyID;
        if (!varietyId) {
          const vIns = await new sql.Request(tx).input('vname', p.varietyName)
            .query('INSERT INTO SUGARCANE_VARIETIES (VarietyName) OUTPUT INSERTED.VarietyID AS NewID VALUES (@vname)');
          varietyId = vIns.recordset[0]?.NewID;
        }
        varietyCache.set(vKey, varietyId);
      }

      const pIns = await new sql.Request(tx)
        .input('plotCode', p.plotCode)
        .input('farmerId', farmerId)
        .input('area', p.areaRai)
        .input('subdistrict', p.subdistrict)
        .input('district', p.district)
        .input('province', p.province)
        .input('ownership', p.ownership)
        .query(`
          INSERT INTO FARM_PLOTS (PlotCode, FarmerID, AreaRai, Subdistrict, District, Province, PlotStatus, Ownership, CreatedAt)
          VALUES (@plotCode, @farmerId, @area, @subdistrict, @district, @province, N'แปลงปกติ', @ownership, SYSUTCDATETIME());
          SELECT SCOPE_IDENTITY() AS NewPlotID;
        `);
      const plotId = Number(pIns.recordset[0]?.NewPlotID);
      plotIds.push(plotId);

      await new sql.Request(tx)
        .input('plotId', plotId)
        .input('season', p.seasonYear)
        .input('typeId', p.sugarcaneTypeId)
        .input('varietyId', varietyId)
        .input('plantingDate', p.plantingDate)
        .input('yield', p.targetYield)
        .input('tons', p.targetTons)
        .query(`
          INSERT INTO CULTIVATIONS (PlotID, SeasonYear, SugarcaneTypeID, VarietyID, PlantingDate, TargetYieldPerRai, TargetTons, IsGradeA, CreatedAt)
          VALUES (@plotId, @season, @typeId, @varietyId, @plantingDate, @yield, @tons, 0, SYSUTCDATETIME())
        `);
    }

    await tx.commit();
  } catch (err) {
    try { await tx.rollback(); } catch { /* ignore */ }
    throw err;
  }

  // เปิดบัญชีพอร์ทัลชาวไร่
  let accountSynced = false;
  try {
    await syncFarmerUserAccount(pool, { farmerId, citizenId, fullName });
    accountSynced = true;
  } catch (e) {
    console.warn(`Skipped farmer account sync for ${quotaCode}:`, e.message);
  }

  // บันทึกประวัติ (ถ้ามีตาราง IMPORT_LOGS)
  try {
    const batchId = `MANUAL-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
    await pool.request()
      .input('batchId', batchId)
      .input('filename', `ลงทะเบียนด้วยมือ: ${fullName}`)
      .input('rows', Math.max(1, plots.length))
      .input('insP', plots.length)
      .input('user', req.user?.username || 'Staff')
      .query(`
        IF OBJECT_ID('dbo.IMPORT_LOGS', 'U') IS NOT NULL
        INSERT INTO dbo.IMPORT_LOGS (BatchID, FileName, FileSize, TotalRows, InsertedFarmers, UpdatedFarmers, InsertedPlots, UpdatedPlots, UpsertedCultivations, ImportedBy, Status, CreatedAt)
        VALUES (@batchId, @filename, NULL, @rows, 1, 0, @insP, 0, @insP, @user, 'Success', SYSUTCDATETIME())
      `);
  } catch (e) {
    console.warn('Manual register log failed:', e.message);
  }

  const totalArea = +plots.reduce((s, p) => s + p.areaRai, 0).toFixed(2);
  res.status(201).json({
    success: true,
    farmerId,
    plotIds,
    accountSynced,
    message: `ลงทะเบียน ${fullName} (โควตา ${quotaCode}) เรียบร้อยแล้ว`
      + (plots.length ? ` พร้อม ${plots.length} แปลง รวม ${totalArea} ไร่` : '')
      + (accountSynced ? ' และเปิดบัญชีพอร์ทัลชาวไร่แล้ว' : ''),
  });
}));

module.exports = router;

