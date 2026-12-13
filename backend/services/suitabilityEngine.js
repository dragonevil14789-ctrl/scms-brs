/**
 * suitabilityEngine.js (Phase 4, STEP 15)
 *
 * Reuses the exact "most-limiting factor" algorithm from
 * backend/utils/soil/assess.js (assessWithCriteria) — untouched logic —
 * but builds its threshold table from the SUITABILITY_RULES table instead
 * of the hard-coded backend/utils/soil/criteria.js module. No suitability
 * threshold is hard-coded here or anywhere in the frontend.
 *
 * criteria.js/assess.js/improve.js are NOT deleted — improve.js's cost/
 * improvement-plan logic is reused as-is (fertilizer/lime prices are not a
 * "suitability threshold" and stay in costs.js per the Phase 4 scope).
 */
const { poolPromise } = require('../db');
const { assessWithCriteria } = require('../utils/soil/assess');
const { buildPlan } = require('../utils/soil/improve');
const { DEFAULT_COST_CONFIG } = require('../utils/soil/costs');
const { CLASS_INFO, VERDICT } = require('../utils/soil/criteria');

const RULES_CACHE_TTL_MS = 10 * 60 * 1000;
let cachedCriteria = null;
let cachedCriteriaExpiresAt = 0;

async function loadCriteriaFromRules(pool) {
  if (cachedCriteria && cachedCriteriaExpiresAt > Date.now()) {
    return cachedCriteria;
  }

  const result = await pool.request().query(`
    SELECT Factor, Operator, MinValue, MaxValue, CategoricalValue, Score, Level, Recommendation, Priority
    FROM SUITABILITY_RULES
    WHERE Active = 1
  `);
  const rules = result.recordset;

  const NUMERIC = {};
  const CATEGORICAL = {};

  for (const r of rules) {
    if (r.Operator === 'EQ') {
      CATEGORICAL[r.Factor] = CATEGORICAL[r.Factor] || { label: r.Factor, quality: '', options: {} };
      CATEGORICAL[r.Factor].options[r.CategoricalValue] = { text: r.CategoricalValue, class: r.Level };
    } else {
      NUMERIC[r.Factor] = NUMERIC[r.Factor] || { label: r.Factor, quality: '', unit: '', ranges: {} };
      NUMERIC[r.Factor].ranges[r.Level] = [
        r.MinValue === null ? null : Number(r.MinValue),
        r.MaxValue === null ? null : Number(r.MaxValue),
      ];
    }
  }

  cachedCriteria = { NUMERIC, CATEGORICAL, rules };
  cachedCriteriaExpiresAt = Date.now() + RULES_CACHE_TTL_MS;
  return cachedCriteria;
}

function findRule(rules, factorKey, level) {
  return rules.find((r) => r.Factor === factorKey && r.Level === level);
}

/**
 * @param {object} params
 * @param {number} [params.plotId] - when given, persists SUITABILITY_ASSESSMENTS + RECOMMENDATIONS
 * @param {object} params.soilInput - { ph, om, phosphorus, potassium, ec, depth, slope, drainage, texture }
 * @param {number} [params.createdBy] - USERS.UserID, if authenticated
 */
async function evaluateSuitability({ plotId, soilInput, createdBy }) {
  const pool = await poolPromise;
  const { NUMERIC, CATEGORICAL, rules } = await loadCriteriaFromRules(pool);

  const result = assessWithCriteria(soilInput, { NUMERIC, CATEGORICAL, CLASS_INFO, VERDICT });
  if (result.error) return { error: result.error };

  const scoreFor = (factorKey) => {
    const f = result.factors.find((x) => x.key === factorKey);
    if (!f) return null;
    const rule = findRule(rules, factorKey, f.class);
    return rule ? Number(rule.Score) : null;
  };

  const scoredFactors = result.factors
    .map((f) => ({ f, rule: findRule(rules, f.key, f.class) }))
    .filter((x) => x.rule);
  const totalScore = scoredFactors.length
    ? scoredFactors.reduce((sum, x) => sum + Number(x.rule.Score), 0) / scoredFactors.length
    : null;

  let assessmentId = null;
  const recommendations = [];

  if (plotId) {
    const insertResult = await pool.request()
      .input('plot_id', plotId)
      .input('ph', scoreFor('ph'))
      .input('om', scoreFor('om'))
      .input('p', scoreFor('phosphorus'))
      .input('k', scoreFor('potassium'))
      .input('areaScore', scoreFor('area'))
      .input('distanceScore', scoreFor('distance'))
      .input('yieldScore', scoreFor('yield'))
      .input('totalScore', totalScore)
      .input('level', result.overall)
      .input('createdBy', createdBy || null)
      .query(`
        INSERT INTO SUITABILITY_ASSESSMENTS
          (PlotID, PHScore, OMScore, PScore, KScore, AreaScore, DistanceScore, YieldScore, TotalScore, SuitabilityLevel, CreatedBy)
        OUTPUT INSERTED.AssessmentID
        VALUES (@plot_id, @ph, @om, @p, @k, @areaScore, @distanceScore, @yieldScore, @totalScore, @level, @createdBy)
      `);
    assessmentId = insertResult.recordset[0].AssessmentID;

    const limiting = result.factors.filter((f) => f.class !== 'S1');
    for (const f of limiting) {
      const rule = findRule(rules, f.key, f.class);
      if (rule && rule.Recommendation) {
        await pool.request()
          .input('assessmentId', assessmentId)
          .input('type', f.key)
          .input('text', rule.Recommendation)
          .input('priority', rule.Priority || 0)
          .query(`
            INSERT INTO RECOMMENDATIONS (SuitabilityAssessmentID, RecommendationType, RecommendationText, Priority)
            VALUES (@assessmentId, @type, @text, @priority)
          `);
        recommendations.push({ type: f.key, text: rule.Recommendation, priority: rule.Priority || 0 });
      }
    }
  }

  let areaRai = 1;
  if (plotId) {
    const plotRes = await pool.request().input('plot_id', plotId).query('SELECT AreaRai FROM FARM_PLOTS WHERE PlotID = @plot_id');
    areaRai = plotRes.recordset[0]?.AreaRai || 1;
  }
  const plan = buildPlan(result, areaRai, DEFAULT_COST_CONFIG);

  return { assessmentId, result, plan, totalScore, recommendations };
}

module.exports = { evaluateSuitability, loadCriteriaFromRules };
