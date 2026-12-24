const express = require('express');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../middleware/errorHandler');
const { authRequired } = require('../middleware/authRequired');
const { requirePlotOwnership, BURIRAM_PROVINCE } = require('../middleware/requireRole');
const { evaluateSuitability } = require('../services/suitabilityEngine');
const { predictYield, saveYieldPrediction } = require('../services/yieldPrediction');
const { matchVarieties } = require('../utils/soil/varieties');

const router = express.Router();

// ช่วงค่าดินที่รับได้ ตรงกับ CHECK ของตาราง SOIL_TESTS
const SOIL_INPUT_RULES = [
  ['ph_value', 'pH', 0, 14],
  ['organic_matter', 'อินทรียวัตถุ', 0, Infinity],
  ['nitrogen', 'ไนโตรเจน', 0, Infinity],
  ['phosphorus', 'ฟอสฟอรัส', 0, Infinity],
  ['potassium', 'โพแทสเซียม', 0, Infinity],
];

/** ตรวจค่าดินก่อนประเมิน: ต้องเป็นตัวเลขในช่วงที่กำหนด และต้องมีค่าที่ใช้ประเมินได้อย่างน้อย 1 ค่า */
function validateSoilInput(body) {
  const isBlank = (v) => v === undefined || v === null || String(v).trim() === '';
  for (const [key, label, min, max] of SOIL_INPUT_RULES) {
    if (isBlank(body[key])) continue;
    const value = Number(body[key]);
    if (!Number.isFinite(value)) throw new AppError(`ค่า ${label} ต้องเป็นตัวเลข`, 400);
    if (value < min || value > max) {
      throw new AppError(max === Infinity ? `ค่า ${label} ต้องไม่ติดลบ` : `ค่า ${label} ต้องอยู่ระหว่าง ${min}-${max}`, 400);
    }
  }
  if (['ph_value', 'organic_matter', 'phosphorus', 'potassium'].every((key) => isBlank(body[key]))) {
    throw new AppError('กรุณากรอกค่าดินอย่างน้อย 1 ค่าก่อนประเมิน', 400);
  }
}

const CANE_PRICE_PER_TON = 1000; // unchanged from the original wizard economics (not a suitability threshold)

// GET /api/plots/:plot_id/suitability -> latest assessment + its recommendations
router.get('/plots/:plot_id/suitability', authRequired, requirePlotOwnership, asyncHandler(async (req, res) => {
  const plotId = Number.parseInt(req.params.plot_id, 10);
  if (!Number.isInteger(plotId)) throw new AppError('Invalid plot id');

  const pool = await poolPromise;
  const assessmentRes = await pool.request().input('plot_id', plotId).query(`
    SELECT TOP 1 * FROM SUITABILITY_ASSESSMENTS WHERE PlotID = @plot_id ORDER BY AssessmentDate DESC, AssessmentID DESC
  `);
  if (!assessmentRes.recordset.length) return res.json(null);

  const assessment = assessmentRes.recordset[0];
  const recommendationsRes = await pool.request().input('id', assessment.AssessmentID).query(`
    SELECT * FROM RECOMMENDATIONS WHERE SuitabilityAssessmentID = @id ORDER BY Priority
  `);
  res.json({ assessment, recommendations: recommendationsRes.recordset });
}));

// GET /api/suitability/staff-feed -> recent suitability assessments across Buriram farmers for Staff Monitoring Center
router.get('/suitability/staff-feed', authRequired, asyncHandler(async (req, res) => {
  if (req.user.roleCode === 'FARMER') {
    throw new AppError('เฉพาะเจ้าหน้าที่โรงงานเท่านั้นที่เข้าถึงข้อมูลรวมได้', 403);
  }

  const search = String(req.query.search || '').trim();
  const level = String(req.query.level || '').trim().toUpperCase();
  const zone = String(req.query.zone || '').trim();
  const limit = Math.min(300, Math.max(10, Number.parseInt(req.query.limit, 10) || 150));

  const pool = await poolPromise;

  const whereParts = ['p.Province = @buriram'];
  const listReq = pool.request().input('buriram', BURIRAM_PROVINCE).input('limit', limit);

  if (['S1', 'S2', 'S3', 'N'].includes(level)) {
    whereParts.push('sa.SuitabilityLevel = @level');
    listReq.input('level', level);
  }
  if (zone) {
    whereParts.push('f.ZoneCode = @zone');
    listReq.input('zone', zone);
  }
  if (search) {
    whereParts.push(`(
      f.FullName LIKE @search OR
      f.QuotaCode LIKE @search OR
      p.PlotCode LIKE @search OR
      p.Subdistrict LIKE @search OR
      p.District LIKE @search
    )`);
    listReq.input('search', `%${search}%`);
  }

  const whereSql = whereParts.join(' AND ');

  const [listRes, summaryRes, zonesRes] = await Promise.all([
    listReq.query(`
      SELECT TOP (@limit)
        sa.AssessmentID,
        sa.PlotID,
        p.PlotCode,
        p.AreaRai,
        p.Subdistrict,
        p.District,
        f.FarmerID,
        f.FullName AS FarmerName,
        f.QuotaCode,
        f.ZoneCode,
        f.SectionCode,
        sa.SuitabilityLevel,
        sa.TotalScore,
        sa.AssessmentDate,
        sa.CreatedAt,
        st.PH,
        st.OM,
        st.NitrogenN,
        st.PhosphorusP,
        st.PotassiumK,
        st.Source AS SoilSource,
        yp.PredictedYieldPerRai,
        yp.PredictedTons
      FROM SUITABILITY_ASSESSMENTS sa
      JOIN FARM_PLOTS p ON p.PlotID = sa.PlotID
      JOIN FARMERS f ON f.FarmerID = p.FarmerID
      OUTER APPLY (
        SELECT TOP 1 PH, OM, NitrogenN, PhosphorusP, PotassiumK, Source
        FROM SOIL_TESTS s
        WHERE s.PlotID = sa.PlotID AND s.CreatedAt <= DATEADD(MINUTE, 5, sa.CreatedAt)
        ORDER BY s.CreatedAt DESC, s.SoilTestID DESC
      ) st
      OUTER APPLY (
        SELECT TOP 1 PredictedYieldPerRai, PredictedTons
        FROM YIELD_PREDICTIONS y
        WHERE y.SuitabilityAssessmentID = sa.AssessmentID
        ORDER BY y.PredictionID DESC
      ) yp
      WHERE ${whereSql}
      ORDER BY sa.CreatedAt DESC, sa.AssessmentID DESC
    `),
    pool.request().input('buriram', BURIRAM_PROVINCE).query(`
      SELECT
        COUNT(*) AS TotalAssessments,
        COUNT(DISTINCT sa.PlotID) AS UniquePlots,
        COUNT(DISTINCT p.FarmerID) AS UniqueFarmers,
        SUM(CASE WHEN sa.SuitabilityLevel IN ('S1', 'S2') THEN 1 ELSE 0 END) AS GoodCount,
        SUM(CASE WHEN sa.SuitabilityLevel IN ('S3', 'N') THEN 1 ELSE 0 END) AS NeedsActionCount,
        ISNULL(SUM(p.AreaRai), 0) AS TotalAreaRai
      FROM SUITABILITY_ASSESSMENTS sa
      JOIN FARM_PLOTS p ON p.PlotID = sa.PlotID
      WHERE p.Province = @buriram
    `),
    pool.request().input('buriram', BURIRAM_PROVINCE).query(`
      SELECT DISTINCT f.ZoneCode
      FROM SUITABILITY_ASSESSMENTS sa
      JOIN FARM_PLOTS p ON p.PlotID = sa.PlotID
      JOIN FARMERS f ON f.FarmerID = p.FarmerID
      WHERE p.Province = @buriram AND f.ZoneCode IS NOT NULL AND LTRIM(RTRIM(f.ZoneCode)) <> ''
      ORDER BY f.ZoneCode
    `),
  ]);

  const rows = listRes.recordset || [];
  const ids = rows.map(r => Number(r.AssessmentID)).filter(Number.isInteger);
  const recMap = new Map();

  if (ids.length) {
    const recRes = await pool.request().query(`
      SELECT SuitabilityAssessmentID, RecommendationType, RecommendationText, Priority
      FROM RECOMMENDATIONS
      WHERE SuitabilityAssessmentID IN (${ids.join(',')})
      ORDER BY Priority ASC, RecommendationID ASC
    `);
    for (const r of recRes.recordset) {
      const key = Number(r.SuitabilityAssessmentID);
      if (!recMap.has(key)) recMap.set(key, []);
      recMap.get(key).push({
        type: r.RecommendationType,
        text: r.RecommendationText,
        priority: r.Priority,
      });
    }
  }

  const s = summaryRes.recordset[0] || {};
  res.json({
    summary: {
      totalAssessments: Number(s.TotalAssessments || 0),
      uniquePlots: Number(s.UniquePlots || 0),
      uniqueFarmers: Number(s.UniqueFarmers || 0),
      goodCount: Number(s.GoodCount || 0),
      needsActionCount: Number(s.NeedsActionCount || 0),
      totalAreaRai: Math.round(Number(s.TotalAreaRai || 0) * 100) / 100,
    },
    zones: (zonesRes.recordset || []).map(z => z.ZoneCode),
    data: rows.map(row => ({
      ...row,
      recommendations: recMap.get(Number(row.AssessmentID)) || [],
    })),
  });
}));

// GET /api/suitability/my-history -> suitability assessment history for the logged-in farmer's own plots
router.get('/suitability/my-history', authRequired, asyncHandler(async (req, res) => {
  const farmerId = req.user.roleCode === 'FARMER'
    ? Number(req.user.farmerId)
    : Number.parseInt(req.query.farmerId, 10);

  if (!Number.isInteger(farmerId)) {
    return res.json([]);
  }

  const pool = await poolPromise;
  const result = await pool.request()
    .input('farmerId', farmerId)
    .input('buriram', BURIRAM_PROVINCE)
    .query(`
      SELECT TOP 100
        sa.AssessmentID,
        sa.PlotID,
        p.PlotCode,
        p.AreaRai,
        p.Subdistrict,
        p.District,
        sa.SuitabilityLevel,
        sa.TotalScore,
        sa.AssessmentDate,
        sa.CreatedAt,
        st.PH,
        st.OM,
        st.NitrogenN,
        st.PhosphorusP,
        st.PotassiumK,
        st.Source AS SoilSource,
        yp.PredictedYieldPerRai,
        yp.PredictedTons
      FROM SUITABILITY_ASSESSMENTS sa
      JOIN FARM_PLOTS p ON p.PlotID = sa.PlotID AND p.Province = @buriram
      OUTER APPLY (
        SELECT TOP 1 PH, OM, NitrogenN, PhosphorusP, PotassiumK, Source
        FROM SOIL_TESTS s
        WHERE s.PlotID = sa.PlotID AND s.CreatedAt <= DATEADD(MINUTE, 5, sa.CreatedAt)
        ORDER BY s.CreatedAt DESC, s.SoilTestID DESC
      ) st
      OUTER APPLY (
        SELECT TOP 1 PredictedYieldPerRai, PredictedTons
        FROM YIELD_PREDICTIONS y
        WHERE y.SuitabilityAssessmentID = sa.AssessmentID
        ORDER BY y.PredictionID DESC
      ) yp
      WHERE p.FarmerID = @farmerId
      ORDER BY sa.CreatedAt DESC, sa.AssessmentID DESC
    `);

  const rows = result.recordset;
  if (!rows.length) return res.json([]);

  // Fetch recommendations for these assessments in one clean query
  const ids = rows.map(r => Number(r.AssessmentID)).filter(Number.isInteger);
  let recMap = new Map();
  if (ids.length) {
    const recRes = await pool.request().query(`
      SELECT SuitabilityAssessmentID, RecommendationType, RecommendationText, Priority
      FROM RECOMMENDATIONS
      WHERE SuitabilityAssessmentID IN (${ids.join(',')})
      ORDER BY Priority ASC, RecommendationID ASC
    `);
    for (const r of recRes.recordset) {
      const key = Number(r.SuitabilityAssessmentID);
      if (!recMap.has(key)) recMap.set(key, []);
      recMap.get(key).push({
        type: r.RecommendationType,
        text: r.RecommendationText,
        priority: r.Priority,
      });
    }
  }

  res.json(rows.map(row => ({
    ...row,
    recommendations: recMap.get(Number(row.AssessmentID)) || [],
  })));
}));

// DELETE /api/suitability/:assessment_id -> delete a suitability assessment record (and its child recommendations/predictions)
router.delete('/suitability/:assessment_id', authRequired, asyncHandler(async (req, res) => {
  const assessmentId = Number.parseInt(req.params.assessment_id, 10);
  if (!Number.isInteger(assessmentId)) throw new AppError('Invalid assessment id', 400);

  const pool = await poolPromise;
  const checkRes = await pool.request()
    .input('id', assessmentId)
    .query(`
      SELECT sa.AssessmentID, sa.PlotID, p.FarmerID
      FROM SUITABILITY_ASSESSMENTS sa
      JOIN FARM_PLOTS p ON p.PlotID = sa.PlotID
      WHERE sa.AssessmentID = @id
    `);

  if (!checkRes.recordset.length) {
    throw new AppError('ไม่พบประวัติการประเมินที่ต้องการลบ', 404);
  }

  const record = checkRes.recordset[0];
  if (req.user.roleCode === 'FARMER' && Number(record.FarmerID) !== Number(req.user.farmerId)) {
    throw new AppError('คุณสามารถลบได้เฉพาะประวัติการประเมินแปลงของตนเองเท่านั้น', 403);
  }

  await pool.request().input('id', assessmentId).query(`
    DELETE FROM RECOMMENDATIONS WHERE SuitabilityAssessmentID = @id;
    DELETE FROM YIELD_PREDICTIONS WHERE SuitabilityAssessmentID = @id;
    DELETE FROM SUITABILITY_ASSESSMENTS WHERE AssessmentID = @id;
  `);

  res.json({ deleted: true, assessmentId });
}));

// POST /api/recommendation/calculate — legacy URL preserved from server.js.
// SQL and logic rewired to the normalized schema (STEP 15):
//   SOIL_TESTS + SUITABILITY_RULES + CULTIVATIONS + plot data -> suitabilityEngine
//   -> SUITABILITY_ASSESSMENTS + RECOMMENDATIONS
// No suitability threshold is hard-coded here — see services/suitabilityEngine.js.
router.post('/recommendation/calculate', authRequired, asyncHandler(async (req, res) => {
  const { plot_id, plot_ids, ph_value, organic_matter, nitrogen, phosphorus, potassium, source } = req.body || {};
  validateSoilInput(req.body || {});

  let rawPlotIds = [];
  if (Array.isArray(plot_ids) && plot_ids.length > 0) {
    rawPlotIds = plot_ids.map((id) => Number(id));
    if (rawPlotIds.some((id) => !Number.isInteger(id) || id <= 0)) {
      throw new AppError('รหัสแปลงอ้อยไม่ถูกต้อง', 400);
    }
  } else if (plot_id !== undefined && plot_id !== null && plot_id !== '') {
    const parsedSingle = Number(plot_id);
    if (!Number.isInteger(parsedSingle) || parsedSingle <= 0) {
      throw new AppError('รหัสแปลงอ้อยไม่ถูกต้อง', 400);
    }
    rawPlotIds = [parsedSingle];
  }

  const targetPlotIds = [...new Set(rawPlotIds)];
  if (targetPlotIds.length > 50) {
    throw new AppError('สามารถประเมินพร้อมกันได้สูงสุด 50 แปลงต่อครั้ง', 400);
  }
  if (req.user?.roleCode === 'FARMER' && targetPlotIds.length === 0) {
    throw new AppError('กรุณาระบุแปลงอ้อยที่ต้องการประเมิน', 400);
  }
  const primaryPlotId = targetPlotIds[0] || null;

  const pool = await poolPromise;
  let totalAreaRai = 0;

  // Validate ALL target plots (Buriram scope + farmer ownership) BEFORE any write
  const validatedPlots = [];
  if (targetPlotIds.length > 0) {
    for (const pid of targetPlotIds) {
      const plotRes = await pool.request()
        .input('plot_id', pid)
        .input('buriram', BURIRAM_PROVINCE)
        .query('SELECT PlotID, AreaRai, FarmerID FROM FARM_PLOTS WHERE PlotID = @plot_id AND Province = @buriram');
      if (!plotRes.recordset.length) {
        throw new AppError('ไม่พบแปลงอ้อยที่ระบุในระบบ', 404);
      }
      const plotRow = plotRes.recordset[0];
      if (req.user?.roleCode === 'FARMER' && Number(plotRow.FarmerID) !== Number(req.user.farmerId)) {
        throw new AppError('คุณสามารถประเมินความเหมาะสมได้เฉพาะแปลงอ้อยของตนเองเท่านั้น', 403);
      }
      validatedPlots.push(plotRow);
      totalAreaRai += plotRow.AreaRai || 0;
    }

    const safeSource = String(source || 'Farmer Wizard Manual Entry').trim().slice(0, 50);
    for (const plotRow of validatedPlots) {
      // Persist real SOIL_TESTS row for each validated plot (Source is NVARCHAR(50))
      await pool.request()
        .input('plot_id', plotRow.PlotID)
        .input('ph', ph_value ?? null)
        .input('om', organic_matter ?? null)
        .input('n', nitrogen ?? null)
        .input('p', phosphorus ?? null)
        .input('k', potassium ?? null)
        .input('source', safeSource)
        .query(`
          INSERT INTO SOIL_TESTS (PlotID, PH, OM, NitrogenN, PhosphorusP, PotassiumK, Source)
          VALUES (@plot_id, @ph, @om, @n, @p, @k, @source)
        `);
    }
  }

  const areaRai = totalAreaRai || 1;

  // Same defaults the original wizard used for physical factors it doesn't collect.
  const soilInput = {
    ph: ph_value, om: organic_matter, phosphorus, potassium,
    ec: 1, depth: 100, slope: 2, drainage: 'well', texture: 'loam',
  };

  const engineResult = await evaluateSuitability({ plotId: primaryPlotId, soilInput, createdBy: req.user?.userId });
  if (engineResult.error) throw new AppError(engineResult.error);

  const { result, plan, totalScore, assessmentId, recommendations } = engineResult;

  // If multiple plots were evaluated, attach assessment & recommendations to the other plots too
  if (targetPlotIds.length > 1 && assessmentId) {
    for (const otherPlotId of targetPlotIds.slice(1)) {
      try {
        await evaluateSuitability({ plotId: otherPlotId, soilInput, createdBy: req.user?.userId });
      } catch (e) {
        console.warn('Batch suitability secondary plot warning:', e.message);
      }
    }
  }

  // Yield/economics — STEP 16: no fixed base_yield fallback. Only computed
  // when this plot actually has yield history to derive a prediction from.
  let yieldPrediction = { insufficientData: true, reason: 'No plot_id given — cannot look up yield history.' };
  if (primaryPlotId) {
    yieldPrediction = await predictYield(primaryPlotId);
    if (!yieldPrediction.insufficientData && assessmentId) {
      await saveYieldPrediction(primaryPlotId, {
        ...yieldPrediction,
        suitabilityAssessmentId: assessmentId,
      });
    }
  }

  // Keep per-rai and whole-plot units strictly consistent.
  const costPerRai = plan.costPerRai;
  const totalPlotCost = plan.totalCost;
  let economics = { insufficientData: true, reason: yieldPrediction.reason || 'No predicted yield available for this plot yet.' };
  if (!yieldPrediction.insufficientData && yieldPrediction.predictedYieldPerRai !== null) {
    const predictedRevenuePerRai = yieldPrediction.predictedYieldPerRai * CANE_PRICE_PER_TON;
    const totalPredictedRevenue = yieldPrediction.predictedTons !== null
      ? yieldPrediction.predictedTons * CANE_PRICE_PER_TON
      : predictedRevenuePerRai * areaRai;
    const netProfitPerRai = predictedRevenuePerRai - costPerRai;
    const roiPct = costPerRai > 0 ? (netProfitPerRai / costPerRai) * 100 : (netProfitPerRai > 0 ? 100 : 0);
    const breakEvenYield = costPerRai / CANE_PRICE_PER_TON;
    economics = {
      insufficientData: false,
      predicted_yield: yieldPrediction.predictedYieldPerRai,
      predicted_tons: yieldPrediction.predictedTons,
      predicted_revenue: Number(predictedRevenuePerRai.toFixed(2)),
      total_predicted_revenue: Number(totalPredictedRevenue.toFixed(2)),
      net_profit: Number(netProfitPerRai.toFixed(2)),
      roi_pct: Number(roiPct.toFixed(2)),
      break_even_yield: Number(breakEvenYield.toFixed(2)),
      method: yieldPrediction.method,
    };
  }

  // Match Buriram Sugar R&D varieties based on rule-based soil profile
  const recommendedVarieties = matchVarieties({
    soilInput,
    suitabilityClass: result.overall,
    limitingFactors: result.limitingFactors,
  });

  res.json({
    assessment_id: assessmentId,
    area_rai: areaRai,
    suitability_score: totalScore !== null ? Number(totalScore.toFixed(2)) : null,
    suitability_class: result.overall,
    verdict: result.verdict,
    limiting_factors: result.limitingFactors,
    total_cost: costPerRai,
    total_plot_cost: totalPlotCost,
    improvement_steps: plan.steps,
    recommendations,
    recommended_varieties: recommendedVarieties,
    ...economics,
  });
}));

module.exports = router;
