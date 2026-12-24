const express = require('express');
const xlsx = require('xlsx');
const { sql, poolPromise } = require('../db');
const { authRequired } = require('../middleware/authRequired');
const { requireRole } = require('../middleware/requireRole');
const { asyncHandler } = require('../utils/asyncHandler');
const {
  normalizeCitizenId,
  isValidCitizenIdFormat,
  ensureCitizenIdSchema,
  syncFarmerUserAccount,
} = require('../utils/citizenId');

const router = express.Router();

// Helper to safely ensure IMPORT_LOGS table exists (shared in-flight Promise prevents concurrent DDL races)
let importLogsSchemaPromise = null;
async function ensureImportLogsTable(pool) {
  if (!importLogsSchemaPromise) {
    importLogsSchemaPromise = (async () => {
      await pool.request().query(`
        IF OBJECT_ID('dbo.IMPORT_LOGS', 'U') IS NULL
        CREATE TABLE dbo.IMPORT_LOGS (
            ImportID INT IDENTITY(1,1) PRIMARY KEY,
            BatchID NVARCHAR(50) NOT NULL,
            FileName NVARCHAR(255) NOT NULL,
            FileSize INT NULL,
            TotalRows INT NOT NULL,
            InsertedFarmers INT DEFAULT 0,
            UpdatedFarmers INT DEFAULT 0,
            InsertedPlots INT DEFAULT 0,
            UpdatedPlots INT DEFAULT 0,
            UpsertedCultivations INT DEFAULT 0,
            ImportedBy NVARCHAR(100) NULL,
            Status NVARCHAR(50) DEFAULT 'Success',
            CreatedAt DATETIME2(0) DEFAULT SYSUTCDATETIME()
        );
      `);
    })().catch((err) => {
      importLogsSchemaPromise = null;
      throw err;
    });
  }
  return importLogsSchemaPromise;
}

// Column aliases mapping
const ALIASES = {
  quota_code: ['เลขโควตา', 'โควตา', 'quotacode', 'quota_code', 'quota', 'รหัสโควตา'],
  citizen_id: ['เลขบัตรประชาชน', 'บัตรประชาชน', 'รหัสบัตรประชาชน', 'เลขประจำตัวประชาชน', 'citizenid', 'citizen_id', 'national_id', 'idcard', 'id_card'],
  full_name: ['ชื่อเกษตรกร', 'ชื่อ', 'ชื่อ-สกุล', 'fullname', 'full_name', 'farmer_name', 'ชื่อชาวไร่'],
  plot_code: ['เลขแปลงintech', 'รหัสแปลง', 'เลขแปลง', 'plotcode', 'plot_code', 'intech_code'],
  zone_code: ['โซน', 'zone', 'zonecode', 'zone_code', 'เขต'],
  section_code: ['ส่วน', 'section', 'sectioncode', 'section_code', 'สาย'],
  route_no: ['รูท', 'route', 'routeno', 'route_no', 'เส้นทาง'],
  area_rai: ['พื้นที่ (ไร่)', 'พื้นที่', 'เนื้อที่', 'arearai', 'area_rai', 'area', 'พื้นที่ไร่'],
  subdistrict: ['ตำบล', 'subdistrict', 'sub_district', 'ต.'],
  district: ['อำเภอ', 'district', 'อ.'],
  province: ['จังหวัด', 'province', 'จ.'],
  variety_name: ['ชื่อพันธุ์', 'พันธุ์', 'พันธุ์อ้อย', 'varietyname', 'variety_name', 'variety'],
  planting_date: ['วันปลูก', 'plantingdate', 'planting_date', 'วันที่ปลูก'],
  season_year: ['ปีฤดูการผลิต', 'ปี', 'seasonyear', 'season_year', 'season', 'ฤดูการผลิต'],
  target_yield: ['เป้าหมายyield (ตัน/ไร่)', 'เป้าหมายyield', 'targetyield', 'target_yield', 'เป้าหมายผลผลิต'],
  target_tons: ['เป้าหมายปริมาณตัน', 'เป้าหมายตัน', 'targettons', 'target_tons', 'ตันเป้าหมาย'],
  cut_group: ['กลุ่มตัด', 'cutgroup', 'cut_group'],
  plot_status: ['สถานะแปลง', 'สถานะ', 'plotstatus', 'plot_status'],
  ownership: ['กรรมสิทธิ์', 'ownership'],
  latitude: ['lat', 'latitude', 'ละติจูด'],
  longitude: ['long', 'longitude', 'ลองจิจูด'],
  distance_km: ['ระยะห่างจากโรงงาน (กม.)', 'ระยะห่างจากโรงงาน', 'distancekm', 'distance_km'],
  ph_value: ['ph', 'ค่าph', 'กรดด่าง', 'ph_value'],
  organic_matter: ['om', 'อินทรียวัตถุ', 'om_pct', 'organic_matter', 'om%'],
  nitrogen: ['n', 'ไนโตรเจน', 'nitrogen', 'n_ppm'],
  phosphorus: ['p', 'ฟอสฟอรัส', 'phosphorus', 'p_ppm'],
  potassium: ['k', 'โพแทสเซียม', 'potassium', 'k_ppm']
};

function normalizeHeaders(rawRow) {
  const norm = {};
  const rawKeys = Object.keys(rawRow);

  for (const [targetKey, aliasList] of Object.entries(ALIASES)) {
    for (const rawKey of rawKeys) {
      const cleanKey = String(rawKey).trim().toLowerCase().replace(/\s+/g, '');
      const matched = aliasList.some(alias => {
        const cleanAlias = alias.toLowerCase().replace(/\s+/g, '');
        // ชื่อย่อ 1-2 ตัวอักษร (n, p, k, ph, om) ต้องตรงทั้งคำ เช่น "N" หรือ "N (ppm)"
        // ไม่อย่างนั้น "n" จะไปตรงกับ "เลขแปลงintech" หรือ "Long" แล้วได้ค่าดินปลอม
        if (/^[a-z]{1,2}$/.test(cleanAlias)) {
          return cleanKey === cleanAlias
            || (cleanKey.startsWith(cleanAlias) && !/[a-z0-9_]/.test(cleanKey[cleanAlias.length]));
        }
        return cleanKey === cleanAlias || cleanKey.includes(cleanAlias);
      });
      if (matched && rawRow[rawKey] !== undefined) {
        norm[targetKey] = rawRow[rawKey];
        break;
      }
    }
  }

  return norm;
}

function parseExcelDate(val) {
  if (!val) return null;
  if (typeof val === 'number') {
    // Excel serial date number
    const date = new Date(Math.round((val - 25569) * 86400 * 1000));
    return isNaN(date.getTime()) ? null : date.toISOString().split('T')[0];
  }
  if (typeof val === 'string') {
    const s = val.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.substring(0, 10);
    // DD/MM/YYYY or DD-MM-YYYY
    const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (dmy) {
      let yr = parseInt(dmy[3], 10);
      if (yr > 2400) yr -= 543; // Buddhist era to CE
      return `${yr}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    }
  }
  return null;
}

// ── GET /api/import/template ──────────────────────────────────────────────
router.get('/import/template', (req, res) => {
  const format = String(req.query.format || 'xlsx').toLowerCase();

  const sampleData = [
    {
      'เลขโควตา': '0000344789',
      'เลขบัตรประชาชน': '1310100998877',
      'ชื่อเกษตรกร': 'นางสาวยุพิน จำปาศรี',
      'เลขแปลงintech': '03-0000344789-9001',
      'โซน': '03',
      'ส่วน': 'P5',
      'รูท': 5,
      'พื้นที่ (ไร่)': 15.96,
      'ตำบล': 'หัวฝาย',
      'อำเภอ': 'แคนดง',
      'จังหวัด': 'บุรีรัมย์',
      'ชื่อพันธุ์': 'CSB08-108',
      'วันปลูก': '2025-11-15',
      'ปีฤดูการผลิต': '2568/2569',
      'เป้าหมายyield (ตัน/ไร่)': 15.0,
      'เป้าหมายปริมาณตัน': 239.4,
      'กลุ่มตัด': '031308',
      'สถานะแปลง': 'แปลงปกติ',
      'กรรมสิทธิ์': 'เช่า',
      'Lat': 15.281477,
      'Long': 103.186908,
      'ระยะห่างจากโรงงาน (กม.)': 13.62
    },
    {
      'เลขโควตา': '0000173264',
      'เลขบัตรประชาชน': '1310100887766',
      'ชื่อเกษตรกร': 'นายสุภัทร โพธิ์ทอง',
      'เลขแปลงintech': '02-0000173264-9004',
      'โซน': '02',
      'ส่วน': 'P3',
      'รูท': 2,
      'พื้นที่ (ไร่)': 8.00,
      'ตำบล': 'คูเมือง',
      'อำเภอ': 'คูเมือง',
      'จังหวัด': 'บุรีรัมย์',
      'ชื่อพันธุ์': 'ขอนแก่น 3',
      'วันปลูก': '2025-11-20',
      'ปีฤดูการผลิต': '2568/2569',
      'เป้าหมายyield (ตัน/ไร่)': 15.0,
      'เป้าหมายปริมาณตัน': 120.0,
      'กลุ่มตัด': '020307',
      'สถานะแปลง': 'แปลงปกติ',
      'กรรมสิทธิ์': 'ตนเอง',
      'Lat': 15.26512,
      'Long': 103.1754,
      'ระยะห่างจากโรงงาน (กม.)': 11.20
    }
  ];

  const ws = xlsx.utils.json_to_sheet(sampleData);

  if (format === 'csv') {
    // Generate CSV with UTF-8 BOM so Excel/Notepad handles Thai characters properly
    const csvContent = xlsx.utils.sheet_to_csv(ws);
    const bom = '\uFEFF';
    res.setHeader('Content-Disposition', 'attachment; filename="SCMS_BRS_Batch_Import_Template.csv"');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    return res.send(Buffer.from(bom + csvContent, 'utf-8'));
  }

  // Set nice column widths for Excel
  ws['!cols'] = [
    { wch: 14 }, { wch: 24 }, { wch: 22 }, { wch: 8 }, { wch: 8 },
    { wch: 8 }, { wch: 14 }, { wch: 14 }, { wch: 14 }, { wch: 14 },
    { wch: 16 }, { wch: 14 }, { wch: 16 }, { wch: 22 }, { wch: 18 },
    { wch: 12 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 12 },
    { wch: 24 }
  ];

  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, 'ข้อมูลแปลงอ้อย');

  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="SCMS_BRS_Batch_Import_Template.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// ── POST /api/import/preview ─────────────────────────────────────────────
router.post('/import/preview', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const { base64, sheetName } = req.body;
  if (!base64) {
    return res.status(400).json({ error: 'กรุณาอัปโหลดไฟล์ Excel' });
  }

  const buffer = Buffer.from(base64, 'base64');
  const wb = xlsx.read(buffer, { type: 'buffer' });
  const sheetNames = wb.SheetNames;
  if (!sheetNames || sheetNames.length === 0) {
    return res.status(400).json({ error: 'ไม่พบ Sheet ในไฟล์ Excel' });
  }

  const activeSheet = sheetName && sheetNames.includes(sheetName) ? sheetName : sheetNames[0];
  const ws = wb.Sheets[activeSheet];
  const rawRows = xlsx.utils.sheet_to_json(ws);

  if (!rawRows || rawRows.length === 0) {
    return res.json({
      sheets: sheetNames,
      activeSheet,
      totalRows: 0,
      previewRows: [],
      validation: { validCount: 0, invalidCount: 0, uniqueFarmers: 0, uniquePlots: 0, totalAreaRai: 0 }
    });
  }

  const uniqueFarmers = new Set();
  const uniquePlots = new Set();
  let totalArea = 0;
  let validCount = 0;
  let invalidCount = 0;

  const previewRows = [];
  const maxPreview = Math.min(rawRows.length, 10);

  rawRows.forEach((row, idx) => {
    const norm = normalizeHeaders(row);
    const plotCode = norm.plot_code ? String(norm.plot_code).trim() : null;
    const quotaCode = norm.quota_code ? String(norm.quota_code).trim() : null;
    const area = parseFloat(norm.area_rai) || 0;

    const isValid = Boolean(plotCode && quotaCode);
    if (isValid) {
      validCount++;
      uniqueFarmers.add(quotaCode);
      uniquePlots.add(plotCode);
      totalArea += area;
    } else {
      invalidCount++;
    }

    if (idx < maxPreview) {
      previewRows.push({
        rowNumber: idx + 1,
        quota_code: quotaCode || '(ไม่ระบุ)',
        full_name: norm.full_name || '(ไม่ระบุ)',
        plot_code: plotCode || '(ไม่ระบุ)',
        area_rai: area,
        zone_code: norm.zone_code || '-',
        subdistrict: norm.subdistrict || '-',
        district: norm.district || '-',
        variety_name: norm.variety_name || 'CSB08-108',
        target_tons: parseFloat(norm.target_tons) || (area * 15),
        season_year: norm.season_year || '2568/2569',
        isValid,
        issues: !plotCode ? 'ขาดรหัสแปลง' : (!quotaCode ? 'ขาดรหัสโควตา' : null)
      });
    }
  });

  res.json({
    sheets: sheetNames,
    activeSheet,
    totalRows: rawRows.length,
    previewRows,
    validation: {
      validCount,
      invalidCount,
      uniqueFarmers: uniqueFarmers.size,
      uniquePlots: uniquePlots.size,
      totalAreaRai: +(totalArea.toFixed(2))
    }
  });
}));

// ── POST /api/import/execute ─────────────────────────────────────────────
router.post('/import/execute', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const { base64, filename, sheetName, mode = 'upsert', defaultSeasonYear = '2568/2569' } = req.body;
  if (!base64) {
    return res.status(400).json({ error: 'กรุณาอัปโหลดไฟล์ Excel' });
  }

  const pool = await poolPromise;
  await ensureImportLogsTable(pool);
  await ensureCitizenIdSchema(pool);

  const buffer = Buffer.from(base64, 'base64');
  const wb = xlsx.read(buffer, { type: 'buffer' });
  const sheetNames = wb.SheetNames;
  const activeSheet = sheetName && sheetNames.includes(sheetName) ? sheetName : sheetNames[0];
  const ws = wb.Sheets[activeSheet];
  const rawRows = xlsx.utils.sheet_to_json(ws);

  if (!rawRows || rawRows.length === 0) {
    return res.status(400).json({ error: 'ไฟล์ Excel ไม่มีข้อมูลสำหรับการนำเข้า' });
  }

  const batchId = `BATCH-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
  const currentUser = req.user?.username || 'Staff';

  let insertedFarmers = 0;
  let updatedFarmers = 0;
  let syncedFarmerAccounts = 0;
  let insertedPlots = 0;
  let updatedPlots = 0;
  let upsertedCultivations = 0;

  // นำเข้าทั้งไฟล์ใน transaction เดียว ถ้ามีแถวใดผิดจะย้อนกลับทั้งหมด ไม่บันทึกค้างครึ่งไฟล์
  const tx = new sql.Transaction(pool);
  await tx.begin();
  const db = { request: () => new sql.Request(tx) };
  try {
    // Cache varieties to minimize queries
    const varietyCache = new Map();
    const vResult = await db.request().query('SELECT VarietyID, VarietyName FROM SUGARCANE_VARIETIES');
    vResult.recordset.forEach(v => {
      varietyCache.set(v.VarietyName.trim().toLowerCase(), v.VarietyID);
    });

    // Group farmers by QuotaCode
    const farmersMap = new Map();
    const plotsList = [];

    for (const row of rawRows) {
      const norm = normalizeHeaders(row);
      const quotaCode = norm.quota_code ? String(norm.quota_code).trim() : null;
      const plotCode = norm.plot_code ? String(norm.plot_code).trim() : null;

      if (!quotaCode || !plotCode) continue;

      if (!farmersMap.has(quotaCode)) {
        const normalizedCid = normalizeCitizenId(norm.citizen_id);
        farmersMap.set(quotaCode, {
          quotaCode,
          citizenId: isValidCitizenIdFormat(normalizedCid) ? normalizedCid : null,
          fullName: norm.full_name ? String(norm.full_name).trim() : 'เกษตรกรชาวไร่',
          zoneCode: norm.zone_code ? String(norm.zone_code).trim() : null,
          sectionCode: norm.section_code ? String(norm.section_code).trim() : null,
          routeNo: parseInt(norm.route_no, 10) || null
        });
      }

      plotsList.push({
        plotCode,
        quotaCode,
        ownership: norm.ownership ? String(norm.ownership).trim() : 'ตนเอง',
        subdistrict: norm.subdistrict ? String(norm.subdistrict).trim() : 'คูเมือง',
        district: norm.district ? String(norm.district).trim() : 'คูเมือง',
        province: norm.province ? String(norm.province).trim() : 'บุรีรัมย์',
        latitude: parseFloat(norm.latitude) || null,
        longitude: parseFloat(norm.longitude) || null,
        distanceKm: parseFloat(norm.distance_km) || null,
        areaRai: parseFloat(norm.area_rai) || 0,
        plotStatus: norm.plot_status ? String(norm.plot_status).trim() : 'แปลงปกติ',
        varietyName: norm.variety_name ? String(norm.variety_name).trim() : 'CSB08-108',
        plantingDate: parseExcelDate(norm.planting_date),
        seasonYear: norm.season_year ? String(norm.season_year).trim() : defaultSeasonYear,
        targetYield: parseFloat(norm.target_yield) || 15.0,
        targetTons: parseFloat(norm.target_tons) || ((parseFloat(norm.area_rai) || 0) * 15.0),
        cutGroup: norm.cut_group ? String(norm.cut_group).trim() : null,
        ph_value: norm.ph_value,
        organic_matter: norm.organic_matter,
        nitrogen: norm.nitrogen,
        phosphorus: norm.phosphorus,
        potassium: norm.potassium
      });
    }

    // 1. Process FARMERS (+ optional CitizenID & auto-sync FARMER login account)
    for (const farmer of farmersMap.values()) {
      const checkF = await db.request()
        .input('quota', farmer.quotaCode)
        .query('SELECT FarmerID FROM FARMERS WHERE QuotaCode = @quota');

      let activeFarmerId = null;

      // Only apply CitizenID if not already claimed by a different farmer
      let safeCitizenId = farmer.citizenId;
      if (safeCitizenId) {
        const existingCid = await db.request()
          .input('cid', safeCitizenId)
          .input('quota', farmer.quotaCode)
          .query('SELECT TOP 1 FarmerID FROM FARMERS WHERE CitizenID = @cid AND QuotaCode <> @quota');
        if (existingCid.recordset.length > 0) {
          safeCitizenId = null;
        }
      }

      if (checkF.recordset.length > 0) {
        activeFarmerId = Number(checkF.recordset[0].FarmerID);
        if (mode === 'upsert') {
          await db.request()
            .input('quota', farmer.quotaCode)
            .input('citizenId', safeCitizenId)
            .input('name', farmer.fullName)
            .input('zone', farmer.zoneCode)
            .input('section', farmer.sectionCode)
            .input('route', farmer.routeNo)
            .query(`
              UPDATE FARMERS
              SET FullName = COALESCE(@name, FullName),
                  CitizenID = COALESCE(@citizenId, CitizenID),
                  ZoneCode = COALESCE(@zone, ZoneCode),
                  SectionCode = COALESCE(@section, SectionCode),
                  RouteNo = COALESCE(@route, RouteNo),
                  UpdatedAt = SYSUTCDATETIME()
              WHERE QuotaCode = @quota
            `);
          updatedFarmers++;
        }
      } else {
        const insRes = await db.request()
          .input('quota', farmer.quotaCode)
          .input('citizenId', safeCitizenId)
          .input('name', farmer.fullName)
          .input('zone', farmer.zoneCode)
          .input('section', farmer.sectionCode)
          .input('route', farmer.routeNo)
          .query(`
            INSERT INTO FARMERS (QuotaCode, CitizenID, FullName, ZoneCode, SectionCode, RouteNo, CreatedAt)
            OUTPUT INSERTED.FarmerID
            VALUES (@quota, @citizenId, @name, @zone, @section, @route, SYSUTCDATETIME())
          `);
        activeFarmerId = Number(insRes.recordset[0]?.FarmerID);
        insertedFarmers++;
      }

      if (activeFarmerId && safeCitizenId) {
        try {
          await syncFarmerUserAccount(db, {
            farmerId: activeFarmerId,
            citizenId: safeCitizenId,
            fullName: farmer.fullName,
          });
          syncedFarmerAccounts++;
        } catch (e) {
          console.warn(`Skipped farmer account sync for ${farmer.quotaCode}:`, e.message);
        }
      }
    }

    // Reload Farmer IDs mapping
    const fMapResult = await db.request().query('SELECT FarmerID, QuotaCode FROM FARMERS');
    const farmerIdMap = new Map();
    fMapResult.recordset.forEach(f => farmerIdMap.set(f.QuotaCode, f.FarmerID));

    // 2. Process PLOTS & CULTIVATIONS
    for (const plot of plotsList) {
      const farmerId = farmerIdMap.get(plot.quotaCode);
      if (!farmerId) continue;

      // Check Variety
      let varietyId = varietyCache.get(plot.varietyName.toLowerCase());
      if (!varietyId) {
        const vIns = await db.request()
          .input('vname', plot.varietyName)
          .query(`
            INSERT INTO SUGARCANE_VARIETIES (VarietyName)
            OUTPUT INSERTED.VarietyID AS NewID
            VALUES (@vname);
          `);
        varietyId = vIns.recordset[0]?.NewID;
        if (varietyId) varietyCache.set(plot.varietyName.toLowerCase(), varietyId);
      }

      const checkP = await db.request()
        .input('plotCode', plot.plotCode)
        .query('SELECT PlotID FROM FARM_PLOTS WHERE PlotCode = @plotCode');

      let currentPlotId = null;

      if (checkP.recordset.length > 0) {
        currentPlotId = checkP.recordset[0].PlotID;
        if (mode === 'upsert') {
          await db.request()
            .input('plotId', currentPlotId)
            .input('area', plot.areaRai)
            .input('subdistrict', plot.subdistrict)
            .input('district', plot.district)
            .input('province', plot.province)
            .input('lat', plot.latitude)
            .input('long', plot.longitude)
            .input('dist', plot.distanceKm)
            .input('status', plot.plotStatus)
            .input('ownership', plot.ownership)
            .query(`
              UPDATE FARM_PLOTS
              SET AreaRai = @area,
                  Subdistrict = COALESCE(@subdistrict, Subdistrict),
                  District = COALESCE(@district, District),
                  Province = COALESCE(@province, Province),
                  Latitude = COALESCE(@lat, Latitude),
                  Longitude = COALESCE(@long, Longitude),
                  DistanceFromFactoryKm = COALESCE(@dist, DistanceFromFactoryKm),
                  PlotStatus = COALESCE(@status, PlotStatus),
                  Ownership = COALESCE(@ownership, Ownership),
                  UpdatedAt = SYSUTCDATETIME()
              WHERE PlotID = @plotId
            `);
          updatedPlots++;
        }
      } else {
        const insP = await db.request()
          .input('plotCode', plot.plotCode)
          .input('farmerId', farmerId)
          .input('area', plot.areaRai)
          .input('subdistrict', plot.subdistrict)
          .input('district', plot.district)
          .input('province', plot.province)
          .input('lat', plot.latitude)
          .input('long', plot.longitude)
          .input('dist', plot.distanceKm)
          .input('status', plot.plotStatus)
          .input('ownership', plot.ownership)
          .query(`
            INSERT INTO FARM_PLOTS (PlotCode, FarmerID, AreaRai, Subdistrict, District, Province, Latitude, Longitude, DistanceFromFactoryKm, PlotStatus, Ownership, CreatedAt)
            VALUES (@plotCode, @farmerId, @area, @subdistrict, @district, @province, @lat, @long, @dist, @status, @ownership, SYSUTCDATETIME());
            SELECT SCOPE_IDENTITY() AS NewPlotID;
          `);
        currentPlotId = insP.recordset[0]?.NewPlotID;
        insertedPlots++;
      }

      // Process CULTIVATION for this plot & season
      if (currentPlotId) {
        const checkC = await db.request()
          .input('plotId', currentPlotId)
          .input('season', plot.seasonYear)
          .query('SELECT CultivationID FROM CULTIVATIONS WHERE PlotID = @plotId AND SeasonYear = @season');

        if (checkC.recordset.length > 0) {
          if (mode === 'upsert') {
            await db.request()
              .input('plotId', currentPlotId)
              .input('season', plot.seasonYear)
              .input('varietyId', varietyId)
              .input('plantingDate', plot.plantingDate)
              .input('yield', plot.targetYield)
              .input('tons', plot.targetTons)
              .input('cutGroup', plot.cutGroup)
              .query(`
                UPDATE CULTIVATIONS
                SET VarietyID = COALESCE(@varietyId, VarietyID),
                    PlantingDate = COALESCE(@plantingDate, PlantingDate),
                    TargetYieldPerRai = @yield,
                    TargetTons = @tons,
                    CutGroup = COALESCE(@cutGroup, CutGroup),
                    UpdatedAt = SYSUTCDATETIME()
                WHERE PlotID = @plotId AND SeasonYear = @season
              `);
            upsertedCultivations++;
          }
        } else {
          await db.request()
            .input('plotId', currentPlotId)
            .input('season', plot.seasonYear)
            .input('varietyId', varietyId)
            .input('plantingDate', plot.plantingDate)
            .input('yield', plot.targetYield)
            .input('tons', plot.targetTons)
            .input('cutGroup', plot.cutGroup)
            .query(`
              INSERT INTO CULTIVATIONS (PlotID, SeasonYear, VarietyID, PlantingDate, TargetYieldPerRai, TargetTons, CutGroup, IsGradeA, CreatedAt)
              VALUES (@plotId, @season, @varietyId, @plantingDate, @yield, @tons, @cutGroup, 0, SYSUTCDATETIME())
            `);
          upsertedCultivations++;
        }

        // If soil chemistry values are provided in the Excel row, record to SOIL_TESTS
        if (currentPlotId && (plot.ph_value !== undefined || plot.organic_matter !== undefined || plot.nitrogen !== undefined || plot.phosphorus !== undefined || plot.potassium !== undefined)) {
          const ph = parseFloat(plot.ph_value);
          const om = parseFloat(plot.organic_matter);
          const n = parseFloat(plot.nitrogen);
          const p = parseFloat(plot.phosphorus);
          const k = parseFloat(plot.potassium);
          if (!isNaN(ph) || !isNaN(om) || !isNaN(n) || !isNaN(p) || !isNaN(k)) {
            await db.request()
              .input('plotId', currentPlotId)
              .input('ph', isNaN(ph) ? null : ph)
              .input('om', isNaN(om) ? null : om)
              .input('n', isNaN(n) ? null : n)
              .input('p', isNaN(p) ? null : p)
              .input('k', isNaN(k) ? null : k)
              .query(`
                INSERT INTO SOIL_TESTS (PlotID, PH, OM, NitrogenN, PhosphorusP, PotassiumK, Source)
                VALUES (@plotId, @ph, @om, @n, @p, @k, N'Excel Batch Import')
              `);
          }
        }
      }
    }

    // 3. Log into IMPORT_LOGS
    await db.request()
      .input('batchId', batchId)
      .input('filename', filename || 'imported_batch.xlsx')
      .input('filesize', buffer.length)
      .input('totalRows', rawRows.length)
      .input('insF', insertedFarmers)
      .input('updF', updatedFarmers)
      .input('insP', insertedPlots)
      .input('updP', updatedPlots)
      .input('updC', upsertedCultivations)
      .input('user', currentUser)
      .query(`
        INSERT INTO dbo.IMPORT_LOGS (BatchID, FileName, FileSize, TotalRows, InsertedFarmers, UpdatedFarmers, InsertedPlots, UpdatedPlots, UpsertedCultivations, ImportedBy, Status, CreatedAt)
        VALUES (@batchId, @filename, @filesize, @totalRows, @insF, @updF, @insP, @updP, @updC, @user, 'Success', SYSUTCDATETIME())
      `);

    await tx.commit();
  } catch (err) {
    try { await tx.rollback(); } catch { /* transaction ถูกยกเลิกไปแล้ว */ }
    throw err;
  }

  res.json({
    success: true,
    batchId,
    filename: filename || 'batch.xlsx',
    totalRows: rawRows.length,
    insertedFarmers,
    updatedFarmers,
    syncedFarmerAccounts,
    insertedPlots,
    updatedPlots,
    upsertedCultivations,
    message: `นำเข้าข้อมูลเรียบร้อยแล้ว: เกษตรกร (เพิ่ม ${insertedFarmers} / อัปเดต ${updatedFarmers}${syncedFarmerAccounts ? ` / เปิดบัญชีบัตรประชาชน ${syncedFarmerAccounts} ราย` : ''}), แปลงอ้อย (เพิ่ม ${insertedPlots} / อัปเดต ${updatedPlots}), แผนเพาะปลูก ${upsertedCultivations} รายการ`
  });
}));

// ── GET /api/import/history ──────────────────────────────────────────────
router.get('/import/history', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const pool = await poolPromise;
  await ensureImportLogsTable(pool);
  await ensureCitizenIdSchema(pool);

  const result = await pool.request().query(`
    SELECT TOP 20
      ImportID AS import_id,
      BatchID AS batch_id,
      FileName AS file_name,
      FileSize AS file_size,
      TotalRows AS total_rows,
      InsertedFarmers AS inserted_farmers,
      UpdatedFarmers AS updated_farmers,
      InsertedPlots AS inserted_plots,
      UpdatedPlots AS updated_plots,
      UpsertedCultivations AS upserted_cultivations,
      ImportedBy AS imported_by,
      Status AS status,
      CreatedAt AS created_at
    FROM dbo.IMPORT_LOGS
    ORDER BY CreatedAt DESC
  `);

  res.json(result.recordset);
}));



// ลงทะเบียนเกษตรกรด้วยมือ (หลายแปลง)
router.use(require('./manualRegister'));

module.exports = router;
