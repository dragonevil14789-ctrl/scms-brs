const express = require('express');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../middleware/errorHandler');
const { authRequired } = require('../middleware/authRequired');
const { requireRole, assertOwnFarmerOrStaff, requirePlotOwnership, BURIRAM_PROVINCE } = require('../middleware/requireRole');

const router = express.Router();

const mapPlotLimit = 50000;

// GET /api/plots/map -> real plot coordinates for the map page
// Phase 7, STEP 1: ADMIN/MANAGER/STAFF see every plot; FARMER is
// server-side restricted to FARM_PLOTS.FarmerID = their own USERS.FarmerID
// (verified real FK relationship: USERS.FarmerID -> FARMERS.FarmerID ->
// FARM_PLOTS.FarmerID). This filter is applied unconditionally from
// req.user — never from a query/body parameter — so it cannot be
// bypassed by a FARMER manipulating zone/caneType/any other query string.
router.get('/plots/map', authRequired, asyncHandler(async (req, res) => {
  const zone = String(req.query.zone || '').trim();
  const district = String(req.query.district || '').trim();
  const subdistrict = String(req.query.subdistrict || '').trim();
  const caneType = String(req.query.caneType || '').trim();
  const limit = Math.min(mapPlotLimit, Math.max(1, Number.parseInt(req.query.limit, 10) || mapPlotLimit));

  if (req.user.roleCode === 'FARMER' && !req.user.farmerId) {
    throw new AppError('Your account is not linked to a farmer record', 403);
  }

  const pool = await poolPromise;
  const request = pool.request().input('limit', limit).input('buriram', BURIRAM_PROVINCE);
  // Phase 15: Buriram-only data scope, applied unconditionally from a
  // fixed constant — never from req.query — so it cannot be widened or
  // bypassed by any client-supplied parameter.
  const filters = ['p.Province = @buriram', 'p.Latitude IS NOT NULL', 'p.Longitude IS NOT NULL', 'p.Latitude BETWEEN 5 AND 21', 'p.Longitude BETWEEN 97 AND 106'];
  if (req.user.roleCode === 'FARMER') {
    request.input('ownFarmerId', req.user.farmerId);
    filters.push('p.FarmerID = @ownFarmerId');
  }
  if (zone) {
    request.input('zone', zone);
    filters.push('f.ZoneCode = @zone');
  }
  // Phase 16: district/subdistrict are real data filters here too — same
  // definition as the Dashboard's cascade (District under Zone, Subdistrict
  // under the Zone+District intersection), so the two pages never disagree
  // on what a given combination means.
  if (district) {
    request.input('district', district);
    filters.push('p.District = @district');
  }
  if (subdistrict) {
    request.input('subdistrict', subdistrict);
    filters.push('p.Subdistrict = @subdistrict');
  }
  if (caneType) {
    request.input('caneType', caneType);
    filters.push('(st.TypeCode = @caneType OR st.TypeName = @caneType)');
  }
  const minLat = Number(req.query.minLat);
  const maxLat = Number(req.query.maxLat);
  const minLng = Number(req.query.minLng);
  const maxLng = Number(req.query.maxLng);
  if (Number.isFinite(minLat) && Number.isFinite(maxLat) && Number.isFinite(minLng) && Number.isFinite(maxLng)) {
    request.input('minLat', minLat).input('maxLat', maxLat).input('minLng', minLng).input('maxLng', maxLng);
    filters.push('p.Latitude BETWEEN @minLat AND @maxLat AND p.Longitude BETWEEN @minLng AND @maxLng');
  }

  const result = await request.query(`
    SELECT TOP (@limit)
      p.PlotID AS plot_id, p.PlotCode AS plot_code, p.Latitude AS lat, p.Longitude AS lng,
      p.AreaRai AS area_rai, p.PlotStatus AS plot_status,
      st.TypeCode AS cane_type, st.TypeName AS cane_type_name, v.VarietyName AS variety_name,
      lc.SeasonYear AS season_year, lc.TargetTons AS target_tons, y.ActualTons AS actual_tons,
      f.FullName AS full_name, f.QuotaCode AS quota_code, f.ZoneCode AS zone_code, f.SectionCode AS section_code
    FROM FARM_PLOTS p
    JOIN FARMERS f ON f.FarmerID = p.FarmerID
    OUTER APPLY (SELECT TOP 1 c.SugarcaneTypeID, c.VarietyID, c.SeasonYear, c.TargetTons FROM CULTIVATIONS c WHERE c.PlotID = p.PlotID ORDER BY c.SeasonYear DESC, c.CultivationID DESC) lc
    LEFT JOIN SUGARCANE_TYPES st ON st.SugarcaneTypeID = lc.SugarcaneTypeID
    LEFT JOIN SUGARCANE_VARIETIES v ON v.VarietyID = lc.VarietyID
    OUTER APPLY (SELECT TOP 1 ActualTons FROM YIELD_HISTORY yh WHERE yh.PlotID = p.PlotID ORDER BY yh.SeasonYear DESC, yh.YieldHistoryID DESC) y
    WHERE ${filters.join(' AND ')}
    ORDER BY p.PlotID
  `);
  res.json({ data: result.recordset, total: result.recordset.length, capped: result.recordset.length === limit });
}));

function requirePlotId(req) {
  const plotId = Number.parseInt(req.params.plot_id, 10);
  if (!Number.isInteger(plotId)) throw new AppError('Invalid plot id');
  return plotId;
}

// GET /api/plots/:plot_id — aggregate Plot Detail endpoint (Phase 6).
// No new table or column is introduced here — every field below is a
// direct read from an existing Phase 1-3 table, using the exact same
// queries already proven in soil.js/fertilizers.js/diseases.js/pests.js/
// harvest.js/yield.js/suitability.js/plots.js (financials/crop-losses),
// run in parallel and assembled into one response so the Plot Detail page
// does not need 10 separate round trips.
router.get('/plots/:plot_id', authRequired, asyncHandler(async (req, res) => {
  const plotId = requirePlotId(req);
  const pool = await poolPromise;

  const plotRes = await pool.request().input('plot_id', plotId).query(`
    SELECT p.PlotID, p.PlotCode, p.FarmerID, p.Ownership, p.Village, p.Subdistrict, p.District, p.Province,
           p.Latitude, p.Longitude, p.DistanceFromFactoryKm, p.ElevationLevel, p.ElevationName,
           p.AreaRai, p.RemainingAreaRai, p.DamagedAreaRai, p.PlotStatus,
           f.FarmerID AS Farmer_FarmerID, f.QuotaCode AS Farmer_QuotaCode, f.FullName AS Farmer_FullName,
           f.ZoneCode AS Farmer_ZoneCode, f.SectionCode AS Farmer_SectionCode, f.RouteNo AS Farmer_RouteNo
    FROM FARM_PLOTS p
    JOIN FARMERS f ON f.FarmerID = p.FarmerID
    WHERE p.PlotID = @plot_id
  `);
  if (!plotRes.recordset.length) throw new AppError('Plot not found', 404);
  const row = plotRes.recordset[0];
  // Phase 15: Buriram-only data scope — a plot without a confirmed Buriram
  // province is treated as not existing in this system for every role,
  // same rule as GET /plots/map and the shared requirePlotOwnership
  // middleware used by every other plot-scoped sub-resource route.
  if (row.Province !== BURIRAM_PROVINCE) throw new AppError('Plot not found', 404);
  assertOwnFarmerOrStaff(req.user, row.FarmerID);

  const [
    cultivationRes, soilTestsRes, soilManagementRes, fertilizersRes,
    diseasesRes, pestsRes, harvestsRes, yieldHistoryRes, yieldPredictionsRes,
    suitabilityRes, cropLossesRes, financialsRes,
  ] = await Promise.all([
    pool.request().input('plot_id', plotId).query(`
      SELECT TOP 1 c.*, st.TypeName AS SugarcaneTypeName, v.VarietyName
      FROM CULTIVATIONS c
      LEFT JOIN SUGARCANE_TYPES st ON st.SugarcaneTypeID = c.SugarcaneTypeID
      LEFT JOIN SUGARCANE_VARIETIES v ON v.VarietyID = c.VarietyID
      WHERE c.PlotID = @plot_id ORDER BY c.SeasonYear DESC, c.CultivationID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT * FROM SOIL_TESTS WHERE PlotID = @plot_id ORDER BY TestDate DESC, SoilTestID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT * FROM SOIL_MANAGEMENT WHERE PlotID = @plot_id ORDER BY SoilManagementID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT fa.ApplicationID, fa.RoundNo, fa.ApplicationDate, fa.Rate, fa.Unit, fa.Notes,
             f.FertilizerID, f.FertilizerName, f.FertilizerType, f.Formula
      FROM FERTILIZER_APPLICATIONS fa
      JOIN FERTILIZERS f ON f.FertilizerID = fa.FertilizerID
      WHERE fa.PlotID = @plot_id ORDER BY fa.ApplicationDate DESC, fa.ApplicationID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT pda.AssessmentID, pda.AssessmentDate, pda.InfectionPct, pda.ManagementStatus, pda.HasDisease,
             d.DiseaseID, d.DiseaseName
      FROM PLOT_DISEASE_ASSESSMENTS pda
      LEFT JOIN PLANT_DISEASES d ON d.DiseaseID = pda.DiseaseID
      WHERE pda.PlotID = @plot_id ORDER BY pda.AssessmentDate DESC, pda.AssessmentID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT ppa.AssessmentID, ppa.AssessmentDate, ppa.InfestationPct, ppa.ParasitismPct, ppa.ManagementStatus, ppa.HasPest,
             pe.PestID, pe.PestName
      FROM PLOT_PEST_ASSESSMENTS ppa
      LEFT JOIN PESTS pe ON pe.PestID = ppa.PestID
      WHERE ppa.PlotID = @plot_id ORDER BY ppa.AssessmentDate DESC, ppa.AssessmentID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT * FROM HARVEST_RECORDS WHERE PlotID = @plot_id ORDER BY HarvestID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT * FROM YIELD_HISTORY WHERE PlotID = @plot_id ORDER BY SeasonYear DESC, YieldHistoryID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT * FROM YIELD_PREDICTIONS WHERE PlotID = @plot_id ORDER BY PredictionDate DESC, PredictionID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT * FROM SUITABILITY_ASSESSMENTS WHERE PlotID = @plot_id ORDER BY AssessmentDate DESC, AssessmentID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT * FROM CROP_LOSSES WHERE PlotID = @plot_id ORDER BY CropLossID DESC
    `),
    pool.request().input('plot_id', plotId).query(`
      SELECT * FROM PLOT_FINANCIALS WHERE PlotID = @plot_id ORDER BY FinanceID DESC
    `),
  ]);

  // Recommendations belong to a suitability assessment — return only those for
  // the latest assessment so Plot Detail never mixes stale historical recommendations.
  let recommendations = [];
  if (suitabilityRes.recordset.length) {
    const latestAssessmentId = Number(suitabilityRes.recordset[0].AssessmentID);
    const recRes = await pool.request()
      .input('assessmentId', latestAssessmentId)
      .query(`
        SELECT * FROM RECOMMENDATIONS WHERE SuitabilityAssessmentID = @assessmentId ORDER BY Priority
      `);
    recommendations = recRes.recordset;
  }

  res.json({
    plot: {
      PlotID: row.PlotID, PlotCode: row.PlotCode, Ownership: row.Ownership,
      Village: row.Village, Subdistrict: row.Subdistrict, District: row.District, Province: row.Province,
      Latitude: row.Latitude, Longitude: row.Longitude, DistanceFromFactoryKm: row.DistanceFromFactoryKm,
      ElevationLevel: row.ElevationLevel, ElevationName: row.ElevationName,
      AreaRai: row.AreaRai, RemainingAreaRai: row.RemainingAreaRai, DamagedAreaRai: row.DamagedAreaRai,
      PlotStatus: row.PlotStatus,
      farmer: {
        FarmerID: row.Farmer_FarmerID, QuotaCode: row.Farmer_QuotaCode, FullName: row.Farmer_FullName,
        ZoneCode: row.Farmer_ZoneCode, SectionCode: row.Farmer_SectionCode, RouteNo: row.Farmer_RouteNo,
      },
    },
    cultivation: cultivationRes.recordset[0] || null,
    soilTests: soilTestsRes.recordset,
    soilManagement: soilManagementRes.recordset,
    fertilizers: fertilizersRes.recordset,
    diseases: diseasesRes.recordset,
    pests: pestsRes.recordset,
    harvests: harvestsRes.recordset,
    yieldHistory: yieldHistoryRes.recordset,
    yieldPredictions: yieldPredictionsRes.recordset,
    suitabilityAssessments: suitabilityRes.recordset,
    recommendations,
    cropLosses: cropLossesRes.recordset,
    financials: financialsRes.recordset,
  });
}));

// GET /api/plots/:plot_id/financials (STEP 13)
router.get('/plots/:plot_id/financials', authRequired, requirePlotOwnership, asyncHandler(async (req, res) => {
  const plotId = requirePlotId(req);
  const pool = await poolPromise;
  const result = await pool.request().input('plot_id', plotId).query(`
    SELECT FinanceID, PlotID, SubsidyApproved, RentApproved, ChemFertCost, OrgFertCost, PesticideCost, DolomiteCost, EquipmentCost, CreatedAt
    FROM PLOT_FINANCIALS WHERE PlotID = @plot_id ORDER BY FinanceID DESC
  `);
  res.json(result.recordset);
}));

// POST /api/plots/:plot_id/financials
router.post('/plots/:plot_id/financials', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const plotId = requirePlotId(req);
  const { subsidyApproved, rentApproved, chemFertCost, orgFertCost, pesticideCost, dolomiteCost, equipmentCost } = req.body || {};

  const pool = await poolPromise;
  const plotExists = await pool.request().input('plot_id', plotId).input('buriram', BURIRAM_PROVINCE).query('SELECT 1 FROM FARM_PLOTS WHERE PlotID = @plot_id AND Province = @buriram');
  if (!plotExists.recordset.length) throw new AppError('Plot not found', 404);

  const result = await pool.request()
    .input('plot_id', plotId)
    .input('subsidyApproved', subsidyApproved ?? null)
    .input('rentApproved', rentApproved ?? null)
    .input('chemFertCost', chemFertCost ?? null)
    .input('orgFertCost', orgFertCost ?? null)
    .input('pesticideCost', pesticideCost ?? null)
    .input('dolomiteCost', dolomiteCost ?? null)
    .input('equipmentCost', equipmentCost ?? null)
    .query(`
      INSERT INTO PLOT_FINANCIALS (PlotID, SubsidyApproved, RentApproved, ChemFertCost, OrgFertCost, PesticideCost, DolomiteCost, EquipmentCost)
      OUTPUT INSERTED.*
      VALUES (@plot_id, @subsidyApproved, @rentApproved, @chemFertCost, @orgFertCost, @pesticideCost, @dolomiteCost, @equipmentCost)
    `);
  res.status(201).json(result.recordset[0]);
}));

// GET /api/plots/:plot_id/crop-losses (STEP 14)
// Crop-loss type codes (1-7) have no name of their own in this table per
// the current schema/instructions — the code is returned with DamageName
// NULL rather than an invented label. (Phase 3.5 review found a strong,
// evidence-based code->label correlation in the raw Excel data itself —
// see database/reports/CROP_LOSS_MAPPING.json — but applying that mapping
// requires a schema/data decision out of scope for this phase.)
router.get('/plots/:plot_id/crop-losses', authRequired, requirePlotOwnership, asyncHandler(async (req, res) => {
  const plotId = requirePlotId(req);
  const pool = await poolPromise;
  const result = await pool.request().input('plot_id', plotId).query(`
    SELECT CropLossID, PlotID, CropLossTypeCode, DamageName, DamagedAreaRai, DamagePercentage, Notes, CreatedAt
    FROM CROP_LOSSES WHERE PlotID = @plot_id ORDER BY CropLossID DESC
  `);
  res.json(result.recordset);
}));

// POST /api/plots/:plot_id/crop-losses
router.post('/plots/:plot_id/crop-losses', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const plotId = requirePlotId(req);
  const { cropLossTypeCode, damageName, damagedAreaRai, damagePercentage, notes } = req.body || {};

  const pool = await poolPromise;
  const plotExists = await pool.request().input('plot_id', plotId).input('buriram', BURIRAM_PROVINCE).query('SELECT 1 FROM FARM_PLOTS WHERE PlotID = @plot_id AND Province = @buriram');
  if (!plotExists.recordset.length) throw new AppError('Plot not found', 404);

  const result = await pool.request()
    .input('plot_id', plotId)
    .input('cropLossTypeCode', cropLossTypeCode ?? null)
    .input('damageName', damageName ?? null)
    .input('damagedAreaRai', damagedAreaRai ?? null)
    .input('damagePercentage', damagePercentage ?? null)
    .input('notes', notes ?? null)
    .query(`
      INSERT INTO CROP_LOSSES (PlotID, CropLossTypeCode, DamageName, DamagedAreaRai, DamagePercentage, Notes)
      OUTPUT INSERTED.*
      VALUES (@plot_id, @cropLossTypeCode, @damageName, @damagedAreaRai, @damagePercentage, @notes)
    `);
  res.status(201).json(result.recordset[0]);
}));

module.exports = router;
