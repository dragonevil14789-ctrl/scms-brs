const express = require('express');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../middleware/errorHandler');
const { authRequired } = require('../middleware/authRequired');
const { requirePlotOwnership, assertOwnFarmerOrStaff, BURIRAM_PROVINCE } = require('../middleware/requireRole');
const { predictYield, saveYieldPrediction } = require('../services/yieldPrediction');

const router = express.Router();


// POST /api/yield/predict -> { plotId } -> prediction, persisted to YIELD_PREDICTIONS
router.post('/yield/predict', authRequired, asyncHandler(async (req, res) => {
  const plotId = Number.parseInt(req.body?.plotId, 10);
  if (!Number.isInteger(plotId)) throw new AppError('plotId is required');

  const pool = await poolPromise;
  const plotRes = await pool.request()
    .input('plot_id', plotId)
    .input('buriram', BURIRAM_PROVINCE)
    .query('SELECT PlotID, FarmerID FROM FARM_PLOTS WHERE PlotID = @plot_id AND Province = @buriram');
  if (!plotRes.recordset.length) throw new AppError('Plot not found', 404);
  assertOwnFarmerOrStaff(req.user, plotRes.recordset[0].FarmerID);

  const prediction = await predictYield(plotId);
  if (prediction.notFound) throw new AppError('Plot not found', 404);

  const predictionId = await saveYieldPrediction(plotId, prediction);
  res.status(201).json({ predictionId, ...prediction });
}));

// GET /api/plots/:plot_id/yield-predictions -> history of saved predictions
router.get('/plots/:plot_id/yield-predictions', authRequired, requirePlotOwnership, asyncHandler(async (req, res) => {
  const plotId = Number.parseInt(req.params.plot_id, 10);
  if (!Number.isInteger(plotId)) throw new AppError('Invalid plot id');

  const pool = await poolPromise;
  const result = await pool.request().input('plot_id', plotId).query(`
    SELECT PredictionID, PlotID, CultivationID, SuitabilityAssessmentID, TargetYieldPerRai,
           PredictedYieldPerRai, PredictedTons, ActualYieldPerRai, ActualTons, PredictionMethod, PredictionDate
    FROM YIELD_PREDICTIONS WHERE PlotID = @plot_id ORDER BY PredictionDate DESC, PredictionID DESC
  `);
  res.json(result.recordset);
}));

module.exports = router;
