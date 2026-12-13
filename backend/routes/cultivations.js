const express = require('express');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../middleware/errorHandler');
const { authRequired } = require('../middleware/authRequired');
const { requireRole, requirePlotOwnership, assertOwnFarmerOrStaff, BURIRAM_PROVINCE } = require('../middleware/requireRole');

const router = express.Router();


const CULTIVATION_SELECT = `
  SELECT
    c.CultivationID, c.PlotID, c.SeasonYear, c.PlantingDate, c.CaneAgeDays, c.PlantingDoneFlag,
    c.CutGroup, c.QueueType, c.GroupLeaderQuotaCode, c.GroupLeaderName, c.CareGroup,
    c.TargetYieldPerRai, c.TargetTons, c.GerminationPct, c.IsGradeA, c.MillingStatus,
    c.CutStatusFarmer, c.CutStatusNss, c.CreatedAt, c.UpdatedAt,
    st.SugarcaneTypeID, st.TypeCode, st.TypeName,
    v.VarietyID, v.VarietyName
  FROM CULTIVATIONS c
  LEFT JOIN SUGARCANE_TYPES st ON st.SugarcaneTypeID = c.SugarcaneTypeID
  LEFT JOIN SUGARCANE_VARIETIES v ON v.VarietyID = c.VarietyID
`;

// GET /api/plots/:plot_id/cultivations
router.get('/plots/:plot_id/cultivations', authRequired, requirePlotOwnership, asyncHandler(async (req, res) => {
  const plotId = Number.parseInt(req.params.plot_id, 10);
  if (!Number.isInteger(plotId)) throw new AppError('Invalid plot id');

  const pool = await poolPromise;
  const result = await pool.request().input('plot_id', plotId).query(`
    ${CULTIVATION_SELECT}
    WHERE c.PlotID = @plot_id
    ORDER BY c.SeasonYear DESC, c.CultivationID DESC
  `);
  res.json(result.recordset);
}));

// GET /api/cultivations/:cultivation_id
router.get('/cultivations/:cultivation_id', authRequired, asyncHandler(async (req, res) => {
  const cultivationId = Number.parseInt(req.params.cultivation_id, 10);
  if (!Number.isInteger(cultivationId)) throw new AppError('Invalid cultivation id');

  const pool = await poolPromise;
  const result = await pool.request().input('cultivation_id', cultivationId).query(`
    ${CULTIVATION_SELECT}
    WHERE c.CultivationID = @cultivation_id
  `);
  if (!result.recordset.length) throw new AppError('Cultivation not found', 404);

  const plotRes = await pool.request().input('plot_id', result.recordset[0].PlotID)
    .query('SELECT FarmerID, Province FROM FARM_PLOTS WHERE PlotID = @plot_id');
  if (plotRes.recordset.length) {
    // Phase 15: this route is reached by CultivationID, not PlotID, so it
    // never went through requirePlotOwnership's Buriram check — enforce it
    // here directly, same rule as every other plot-scoped route.
    if (plotRes.recordset[0].Province !== BURIRAM_PROVINCE) throw new AppError('Cultivation not found', 404);
    assertOwnFarmerOrStaff(req.user, plotRes.recordset[0].FarmerID);
  }

  res.json(result.recordset[0]);
}));

// POST /api/cultivations
router.post('/cultivations', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const {
    plotId, seasonYear, sugarcaneTypeId, varietyId, plantingDate, caneAgeDays,
    targetYieldPerRai, targetTons, isGradeA,
  } = req.body || {};
  if (!plotId) throw new AppError('plotId is required');

  const pool = await poolPromise;
  const plotExists = await pool.request().input('plot_id', plotId).input('buriram', BURIRAM_PROVINCE).query('SELECT 1 FROM FARM_PLOTS WHERE PlotID = @plot_id AND Province = @buriram');
  if (!plotExists.recordset.length) throw new AppError('Plot not found', 404);

  const result = await pool.request()
    .input('plot_id', plotId)
    .input('seasonYear', seasonYear ?? null)
    .input('sugarcaneTypeId', sugarcaneTypeId ?? null)
    .input('varietyId', varietyId ?? null)
    .input('plantingDate', plantingDate ?? null)
    .input('caneAgeDays', caneAgeDays ?? null)
    .input('targetYieldPerRai', targetYieldPerRai ?? null)
    .input('targetTons', targetTons ?? null)
    .input('isGradeA', isGradeA ? 1 : 0)
    .query(`
      INSERT INTO CULTIVATIONS (PlotID, SeasonYear, SugarcaneTypeID, VarietyID, PlantingDate, CaneAgeDays, TargetYieldPerRai, TargetTons, IsGradeA)
      OUTPUT INSERTED.CultivationID
      VALUES (@plot_id, @seasonYear, @sugarcaneTypeId, @varietyId, @plantingDate, @caneAgeDays, @targetYieldPerRai, @targetTons, @isGradeA)
    `);
  res.status(201).json({ cultivationId: result.recordset[0].CultivationID });
}));

// PUT /api/cultivations/:cultivation_id
router.put('/cultivations/:cultivation_id', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const cultivationId = Number.parseInt(req.params.cultivation_id, 10);
  if (!Number.isInteger(cultivationId)) throw new AppError('Invalid cultivation id');

  const pool = await poolPromise;
  const existing = await pool.request().input('id', cultivationId).query('SELECT 1 FROM CULTIVATIONS WHERE CultivationID = @id');
  if (!existing.recordset.length) throw new AppError('Cultivation not found', 404);

  const {
    seasonYear, sugarcaneTypeId, varietyId, plantingDate, caneAgeDays,
    targetYieldPerRai, targetTons, isGradeA, millingStatus,
  } = req.body || {};

  await pool.request()
    .input('id', cultivationId)
    .input('seasonYear', seasonYear ?? null)
    .input('sugarcaneTypeId', sugarcaneTypeId ?? null)
    .input('varietyId', varietyId ?? null)
    .input('plantingDate', plantingDate ?? null)
    .input('caneAgeDays', caneAgeDays ?? null)
    .input('targetYieldPerRai', targetYieldPerRai ?? null)
    .input('targetTons', targetTons ?? null)
    .input('isGradeA', isGradeA ? 1 : 0)
    .input('millingStatus', millingStatus ?? null)
    .query(`
      UPDATE CULTIVATIONS SET
        SeasonYear = @seasonYear, SugarcaneTypeID = @sugarcaneTypeId, VarietyID = @varietyId,
        PlantingDate = @plantingDate, CaneAgeDays = @caneAgeDays,
        TargetYieldPerRai = @targetYieldPerRai, TargetTons = @targetTons,
        IsGradeA = @isGradeA, MillingStatus = @millingStatus, UpdatedAt = SYSUTCDATETIME()
      WHERE CultivationID = @id
    `);
  res.json({ updated: true });
}));

module.exports = router;
