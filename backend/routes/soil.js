const express = require('express');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../middleware/errorHandler');
const { authRequired } = require('../middleware/authRequired');
const { requireRole, requirePlotOwnership, BURIRAM_PROVINCE } = require('../middleware/requireRole');

const router = express.Router();

// ── BURIRAM SOIL SERIES DATA DICTIONARY (LDD AGRI-MAP) ─────────────────────
const BURIRAM_SOIL_SERIES = [
  {
    id: 'Suk',
    seriesName: 'ชุดดินสตึก (Satuk Series: Suk)',
    soilGroup: 'กลุ่มชุดดินที่ 40',
    texture: 'ดินร่วนปนทรายลึกมาก (Sandy Loam)',
    matchKeywords: ['โนนขวาง', 'บ้านด่าน', 'วังเหนือ', 'คูเมือง', 'แคนดง', 'สตึก', 'พุทไธสง', 'ชุมแสง', 'นาโพธิ์'],
    description: 'ดินร่วนปนทรายลึกมาก พบบ่อยที่สุดในเขตส่งเสริมอำเภอบ้านด่าน (ต.โนนขวาง, ต.วังเหนือ, ต.บ้านด่าน) และแคนดง คูเมือง สตึก การระบายน้ำดี',
    defaults: {
      ph_value: 5.8,
      organic_matter: 1.15,
      nitrogen: 15,
      phosphorus: 12,
      potassium: 45
    },
    recommendationHint: 'ดินร่วนปนทรายอุ้มน้ำปานกลาง แนะนำเสริมอินทรียวัตถุ (กากตะกอนหม้อกรอง Filter Cake หรือปุ๋ยคอก 2 ตัน/ไร่) เพื่อเพิ่มความชื้น',
    source: 'กรมพัฒนาที่ดิน (LDD Agri-Map: ชุดดินสตึก)'
  },
  {
    id: 'Br',
    seriesName: 'ชุดดินบุรีรัมย์ (Buriram Series: Br)',
    soilGroup: 'กลุ่มชุดดินที่ 1',
    texture: 'ดินเหนียวสีคล้ำลึกมาก (ดินภูเขาไฟ)',
    matchKeywords: ['เมือง', 'เมืองบุรีรัมย์', 'ปราสาท', 'ประโคนชัย', 'พลับพลาชัย', 'เฉลิมพระเกียรติ', 'ห้วยราช'],
    description: 'ดินเหนียวสีคล้ำลึกมาก เกิดจากการผุพังของหินบะซอลต์ภูเขาไฟ พบแถบ อ.เมืองบุรีรัมย์, ต.ปราสาท, อ.ประโคนชัย ธาตุอาหารและความสมบูรณ์สูง',
    defaults: {
      ph_value: 6.8,
      organic_matter: 1.85,
      nitrogen: 22,
      phosphorus: 18,
      potassium: 65
    },
    recommendationHint: 'ดินมีความสมบูรณ์สูง เหมาะกับการทำแปลงพันธุ์และการสะสมน้ำตาล (CCS สูง) ระวังการระบายน้ำช่วงฝนชุก ควรยกร่องแปลงให้ชัดเจน',
    source: 'กรมพัฒนาที่ดิน (LDD Agri-Map: ชุดดินบุรีรัมย์)'
  },
  {
    id: 'Wn',
    seriesName: 'ชุดดินวาริน (Warin Series: Wn)',
    soilGroup: 'กลุ่มชุดดินที่ 40',
    texture: 'ดินร่วนปนทรายสีน้ำตาลปนแดง',
    matchKeywords: ['กระสัง', 'ลำดวน', 'ห้วยสำราญ', 'ลำปลายมาศ', 'หนองหงส์', 'ชำนิ'],
    description: 'ดินร่วนปนทรายสีน้ำตาลปนแดง พบบ่อยในแถบ อ.กระสัง (ต.ลำดวน, ต.ห้วยสำราญ) และลำปลายมาศ ความอุดมสมบูรณ์ปานกลางค่อนข้างต่ำ',
    defaults: {
      ph_value: 5.5,
      organic_matter: 0.95,
      nitrogen: 12,
      phosphorus: 10,
      potassium: 35
    },
    recommendationHint: 'แนะนำใส่ปุ๋ยเคมีสูตร 20-5-20 หรือ 15-7-18 แบ่งใส่ 2 ครั้ง พร้อมรองก้นหลุมด้วยโดโลไมท์ปรับสภาพกรด',
    source: 'กรมพัฒนาที่ดิน (LDD Agri-Map: ชุดดินวาริน)'
  },
  {
    id: 'Ci',
    seriesName: 'ชุดดินโชคชัย (Chok Chai Series: Ci)',
    soilGroup: 'กลุ่มชุดดินที่ 35',
    texture: 'ดินเหนียวสีแดงลึกมาก',
    matchKeywords: ['นางรอง', 'ปะคำ', 'ละหานทราย', 'โนนสุวรรณ'],
    description: 'ดินเหนียวสีน้ำตาลปนแดงลึกมาก เกิดจากหินบะซอลต์ โครงสร้างดินดี ระบายน้ำปานกลาง',
    defaults: {
      ph_value: 6.2,
      organic_matter: 1.50,
      nitrogen: 18,
      phosphorus: 15,
      potassium: 50
    },
    recommendationHint: 'เหมาะกับการปลูกอ้อยตอ (Ratoon) อายุยาว ใส่ปุ๋ยเคมีตามค่าผลผลิตเป้าหมาย 15 ตัน/ไร่',
    source: 'กรมพัฒนาที่ดิน (LDD Agri-Map: ชุดดินโชคชัย)'
  }
];

// GET /api/soil/buriram-series -> smart match by subdistrict & district
router.get('/soil/buriram-series', (req, res) => {
  const district = (req.query.district || '').trim();
  const subdistrict = (req.query.subdistrict || '').trim();

  let matchedSeries = null;

  // 1. Try matching by subdistrict first (most accurate)
  if (subdistrict) {
    matchedSeries = BURIRAM_SOIL_SERIES.find(s =>
      s.matchKeywords.some(kw => subdistrict.includes(kw) || kw.includes(subdistrict))
    ) || null;
  }
  // 2. If subdistrict did not match, fall back to matching by district
  if (!matchedSeries && district) {
    matchedSeries = BURIRAM_SOIL_SERIES.find(s =>
      s.matchKeywords.some(kw => district.includes(kw) || kw.includes(district))
    ) || null;
  }
  // 3. Final fallback: Suk (Satuk series)
  if (!matchedSeries) {
    matchedSeries = BURIRAM_SOIL_SERIES[0];
  }

  const locationLabel = [
    subdistrict ? `ต.${subdistrict}` : '',
    district ? `อ.${district}` : ''
  ].filter(Boolean).join(' ') || 'จังหวัดบุรีรัมย์';

  res.json({
    suggestedId: matchedSeries.id,
    matchedSeries,
    locationLabel,
    seriesList: BURIRAM_SOIL_SERIES
  });
});


function requirePlotId(req) {
  const plotId = Number.parseInt(req.params.plot_id, 10);
  if (!Number.isInteger(plotId)) throw new AppError('Invalid plot id');
  return plotId;
}

// ── SOIL_TESTS (STEP 7) ──────────────────────────────────────────────────
// The source Excel has no pH/OM/N/P/K data (confirmed in Phase 1's audit) —
// this endpoint only ever returns what's actually been recorded (Farmer
// Wizard entry or lab data later), never a fabricated value.

// GET /api/plots/:plot_id/soil -> latest soil test
router.get('/plots/:plot_id/soil', authRequired, requirePlotOwnership, asyncHandler(async (req, res) => {
  const plotId = requirePlotId(req);
  const pool = await poolPromise;
  const result = await pool.request().input('plot_id', plotId).query(`
    SELECT TOP 1 SoilTestID, PlotID, CultivationID, TestDate, PH, OM, NitrogenN, PhosphorusP, PotassiumK,
           MoisturePct, SampleDepthCm, Notes, Source, CreatedAt, UpdatedAt
    FROM SOIL_TESTS WHERE PlotID = @plot_id ORDER BY TestDate DESC, SoilTestID DESC
  `);
  res.json(result.recordset[0] || null);
}));

// GET /api/plots/:plot_id/soil/history -> full soil test history
router.get('/plots/:plot_id/soil/history', authRequired, requirePlotOwnership, asyncHandler(async (req, res) => {
  const plotId = requirePlotId(req);
  const pool = await poolPromise;
  const result = await pool.request().input('plot_id', plotId).query(`
    SELECT SoilTestID, PlotID, CultivationID, TestDate, PH, OM, NitrogenN, PhosphorusP, PotassiumK,
           MoisturePct, SampleDepthCm, Notes, Source, CreatedAt
    FROM SOIL_TESTS WHERE PlotID = @plot_id ORDER BY TestDate DESC, SoilTestID DESC
  `);
  res.json(result.recordset);
}));

// POST /api/plots/:plot_id/soil -> record a new soil test
router.post('/plots/:plot_id/soil', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const plotId = requirePlotId(req);
  const { cultivationId, testDate, ph, om, nitrogenN, phosphorusP, potassiumK, moisturePct, sampleDepthCm, notes, source } = req.body || {};

  const pool = await poolPromise;
  const plotExists = await pool.request().input('plot_id', plotId).input('buriram', BURIRAM_PROVINCE).query('SELECT 1 FROM FARM_PLOTS WHERE PlotID = @plot_id AND Province = @buriram');
  if (!plotExists.recordset.length) throw new AppError('Plot not found', 404);

  const result = await pool.request()
    .input('plot_id', plotId)
    .input('cultivationId', cultivationId ?? null)
    .input('testDate', testDate || new Date().toISOString().split('T')[0])
    .input('ph', ph ?? null)
    .input('om', om ?? null)
    .input('nitrogenN', nitrogenN ?? null)
    .input('phosphorusP', phosphorusP ?? null)
    .input('potassiumK', potassiumK ?? null)
    .input('moisturePct', moisturePct ?? null)
    .input('sampleDepthCm', sampleDepthCm ?? null)
    .input('notes', notes ?? null)
    .input('source', source || 'Farmer Wizard Manual Entry')
    .query(`
      INSERT INTO SOIL_TESTS (PlotID, CultivationID, TestDate, PH, OM, NitrogenN, PhosphorusP, PotassiumK, MoisturePct, SampleDepthCm, Notes, Source)
      OUTPUT INSERTED.*
      VALUES (@plot_id, @cultivationId, @testDate, @ph, @om, @nitrogenN, @phosphorusP, @potassiumK, @moisturePct, @sampleDepthCm, @notes, @source)
    `);
  res.status(201).json(result.recordset[0]);
}));

// ── SOIL_MANAGEMENT (STEP 8) ──────────────────────────────────────────────

// GET /api/plots/:plot_id/soil-management
router.get('/plots/:plot_id/soil-management', authRequired, requirePlotOwnership, asyncHandler(async (req, res) => {
  const plotId = requirePlotId(req);
  const pool = await poolPromise;
  const result = await pool.request().input('plot_id', plotId).query(`
    SELECT SoilManagementID, PlotID, UseDryHerbicide, DeepTillageDone, DeepTillageDepthCm,
           OrganicFertilizerApplied, OrganicFertilizerType, OrganicFertilizerRate, OrganicFertilizerDate,
           DolomiteApplied, DolomiteRate, DolomiteDate, DrainageManaged, RowSpacingManaged, RowSpacing,
           EarthingUpDone, StoolSplitDone, StoolSplitFertilizerRate, WeedStatus, CreatedAt, UpdatedAt
    FROM SOIL_MANAGEMENT WHERE PlotID = @plot_id ORDER BY SoilManagementID DESC
  `);
  res.json(result.recordset);
}));

// POST /api/plots/:plot_id/soil-management
router.post('/plots/:plot_id/soil-management', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const plotId = requirePlotId(req);
  const b = req.body || {};

  const pool = await poolPromise;
  const plotExists = await pool.request().input('plot_id', plotId).input('buriram', BURIRAM_PROVINCE).query('SELECT 1 FROM FARM_PLOTS WHERE PlotID = @plot_id AND Province = @buriram');
  if (!plotExists.recordset.length) throw new AppError('Plot not found', 404);

  const result = await pool.request()
    .input('plot_id', plotId)
    .input('useDryHerbicide', b.useDryHerbicide ?? null)
    .input('deepTillageDone', b.deepTillageDone ?? null)
    .input('deepTillageDepthCm', b.deepTillageDepthCm ?? null)
    .input('organicFertilizerApplied', b.organicFertilizerApplied ?? null)
    .input('organicFertilizerType', b.organicFertilizerType ?? null)
    .input('organicFertilizerRate', b.organicFertilizerRate ?? null)
    .input('organicFertilizerDate', b.organicFertilizerDate ?? null)
    .input('dolomiteApplied', b.dolomiteApplied ?? null)
    .input('dolomiteRate', b.dolomiteRate ?? null)
    .input('dolomiteDate', b.dolomiteDate ?? null)
    .input('drainageManaged', b.drainageManaged ?? null)
    .input('rowSpacingManaged', b.rowSpacingManaged ?? null)
    .input('rowSpacing', b.rowSpacing ?? null)
    .input('earthingUpDone', b.earthingUpDone ?? null)
    .input('stoolSplitDone', b.stoolSplitDone ?? null)
    .input('stoolSplitFertilizerRate', b.stoolSplitFertilizerRate ?? null)
    .input('weedStatus', b.weedStatus ?? null)
    .query(`
      INSERT INTO SOIL_MANAGEMENT (
        PlotID, UseDryHerbicide, DeepTillageDone, DeepTillageDepthCm,
        OrganicFertilizerApplied, OrganicFertilizerType, OrganicFertilizerRate, OrganicFertilizerDate,
        DolomiteApplied, DolomiteRate, DolomiteDate, DrainageManaged, RowSpacingManaged, RowSpacing,
        EarthingUpDone, StoolSplitDone, StoolSplitFertilizerRate, WeedStatus
      )
      OUTPUT INSERTED.*
      VALUES (
        @plot_id, @useDryHerbicide, @deepTillageDone, @deepTillageDepthCm,
        @organicFertilizerApplied, @organicFertilizerType, @organicFertilizerRate, @organicFertilizerDate,
        @dolomiteApplied, @dolomiteRate, @dolomiteDate, @drainageManaged, @rowSpacingManaged, @rowSpacing,
        @earthingUpDone, @stoolSplitDone, @stoolSplitFertilizerRate, @weedStatus
      )
    `);
  res.status(201).json(result.recordset[0]);
}));

module.exports = router;
