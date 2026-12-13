const express = require('express');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { authRequired } = require('../middleware/authRequired');
const { requireRole, BURIRAM_PROVINCE } = require('../middleware/requireRole');

const router = express.Router();

// Short-lived in-memory cache for dashboard filter dropdowns (5 min TTL)
const DASHBOARD_FILTER_CACHE_TTL_MS = 5 * 60 * 1000;
const dashboardFilterCache = new Map();

// Location/suitability filter clauses shared by the dashboard endpoints.
// Assumes the query joins FARM_PLOTS AS p and FARMERS AS f. Suitability
// filters against each plot's MOST RECENT SUITABILITY_ASSESSMENTS row (a
// plot can be assessed more than once over time). Every value here maps to
// a real existing column — no invented categories.
//
// Phase 15: the whole application is scoped to Buriram only. The province
// clause is now unconditional and reads a fixed constant, never
// req.query.province — the dashboard's own optional district/subdistrict/
// zone/section/suitability filters narrow further *within* that fixed
// Buriram population, but nothing here can widen it back out or be
// overridden by a client-supplied province value.
function buildLocationFilters(request, query) {
  const clauses = ['p.Province = @buriram'];
  request.input('buriram', BURIRAM_PROVINCE);
  const { district, subdistrict, zone, section, suitability } = query;

  if (district) { request.input('district', String(district)); clauses.push('p.District = @district'); }
  if (subdistrict) { request.input('subdistrict', String(subdistrict)); clauses.push('p.Subdistrict = @subdistrict'); }
  if (zone) { request.input('zone', String(zone)); clauses.push('f.ZoneCode = @zone'); }
  if (section) { request.input('section', String(section)); clauses.push('f.SectionCode = @section'); }
  if (suitability) {
    request.input('suitability', String(suitability));
    clauses.push(`p.PlotID IN (
      SELECT sa2.PlotID FROM SUITABILITY_ASSESSMENTS sa2
      WHERE sa2.AssessmentID = (
        SELECT TOP 1 sa3.AssessmentID FROM SUITABILITY_ASSESSMENTS sa3
        WHERE sa3.PlotID = sa2.PlotID ORDER BY sa3.AssessmentDate DESC, sa3.AssessmentID DESC
      ) AND sa2.SuitabilityLevel = @suitability
    )`);
  }
  return clauses;
}

// GET /api/dashboard/stats -> system-wide KPI numbers, all real aggregates.
// Plot/farmer/area counts and the yield total are computed as separate
// queries deliberately: joining YIELD_HISTORY (one row per plot PER SEASON)
// straight onto FARM_PLOTS before summing AreaRai would double-count area
// for any plot with more than one season on file.
router.get('/dashboard/stats', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const pool = await poolPromise;
  const { year } = req.query;

  const plotRequest = pool.request();
  const plotFilters = buildLocationFilters(plotRequest, req.query);
  const plotWhere = plotFilters.length ? `WHERE ${plotFilters.join(' AND ')}` : '';

  const yieldRequest = pool.request();
  const yieldFilters = buildLocationFilters(yieldRequest, req.query);
  if (year) yieldRequest.input('year', String(year));
  const yieldWhere = [...yieldFilters, ...(year ? ['yh.SeasonYear = @year'] : [])];

  const suitabilityRequest = pool.request();
  const suitabilityLocationFilters = buildLocationFilters(suitabilityRequest, req.query);
  const suitabilityWhere = suitabilityLocationFilters.length ? `WHERE ${suitabilityLocationFilters.join(' AND ')}` : '';

  const [plotResult, yieldResult, suitabilityResult] = await Promise.all([
    plotRequest.query(`
      SELECT COUNT(DISTINCT p.PlotID) AS total_plots, COUNT(DISTINCT p.FarmerID) AS total_farmers, SUM(p.AreaRai) AS total_area
      FROM FARM_PLOTS p
      JOIN FARMERS f ON f.FarmerID = p.FarmerID
      ${plotWhere}
    `),
    yieldRequest.query(`
      SELECT SUM(yh.ActualTons) AS total_yield
      FROM YIELD_HISTORY yh
      JOIN FARM_PLOTS p ON p.PlotID = yh.PlotID
      JOIN FARMERS f ON f.FarmerID = p.FarmerID
      ${yieldWhere.length ? `WHERE ${yieldWhere.join(' AND ')}` : ''}
    `),
    suitabilityRequest.query(`
      SELECT SuitabilityLevel, COUNT(*) AS cnt FROM (
        SELECT sa.PlotID, sa.SuitabilityLevel,
          ROW_NUMBER() OVER (PARTITION BY sa.PlotID ORDER BY sa.AssessmentDate DESC, sa.AssessmentID DESC) AS rn
        FROM SUITABILITY_ASSESSMENTS sa
        JOIN FARM_PLOTS p ON p.PlotID = sa.PlotID
        JOIN FARMERS f ON f.FarmerID = p.FarmerID
        ${suitabilityWhere}
      ) latest
      WHERE rn = 1
      GROUP BY SuitabilityLevel
    `),
  ]);
  const assessedPlots = suitabilityResult.recordset.reduce((sum, r) => sum + Number(r.cnt), 0);

  const plotRow = plotResult.recordset[0] || {};
  res.json({
    total_plots: plotRow.total_plots || 0,
    total_farmers: plotRow.total_farmers || 0,
    total_area: plotRow.total_area || 0,
    total_yield: yieldResult.recordset[0]?.total_yield || 0,
    suitability_counts: {
      S1: 0, S2: 0, S3: 0, N: 0,
      ...Object.fromEntries(suitabilityResult.recordset.map((r) => [r.SuitabilityLevel, r.cnt])),
      no_assessment: (plotRow.total_plots || 0) - assessedPlots,
    },
  });
}));

// GET /api/dashboard/problems-summary -> real counts of plots with a
// recorded disease/pest/crop-loss/soil-test entry. Soil-test and
// suitability data are sparse in the migrated dataset (a handful of plots
// out of 30k+) — that is the real state of the data, surfaced as-is rather
// than papered over.
// Phase 15 fix: this endpoint previously queried PLOT_DISEASE_ASSESSMENTS/
// PLOT_PEST_ASSESSMENTS/CROP_LOSSES/SOIL_TESTS/FARM_PLOTS directly with no
// join to province at all, so it always counted every plot system-wide
// regardless of any dashboard filter — a real bug, now fixed by joining
// every count through FARM_PLOTS and applying the same Buriram-only scope
// as every other dashboard endpoint.
// Phase 18 fix: this endpoint took no query parameters at all — it always
// reported the full Buriram-wide totals no matter what Zone/District/
// Subdistrict/Section/Suitability was selected on the dashboard, so the
// "problems summary" section silently disagreed with the KPI cards and
// zone-yield chart the moment any filter was applied. Now uses the same
// buildLocationFilters() as /dashboard/stats and /dashboard/zone-yield.
router.get('/dashboard/problems-summary', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const pool = await poolPromise;

  const totalRequest = pool.request();
  const totalFilters = buildLocationFilters(totalRequest, req.query);
  const totalPlots = await totalRequest.query(`
    SELECT COUNT(DISTINCT p.PlotID) AS cnt FROM FARM_PLOTS p JOIN FARMERS f ON f.FarmerID = p.FarmerID
    WHERE ${totalFilters.join(' AND ')}
  `);

  const scoped = async (table, cond) => {
    const request = pool.request();
    const filters = buildLocationFilters(request, req.query);
    return request.query(`
      SELECT COUNT(DISTINCT t.PlotID) AS cnt FROM ${table} t
      JOIN FARM_PLOTS p ON p.PlotID = t.PlotID
      JOIN FARMERS f ON f.FarmerID = p.FarmerID
      WHERE ${filters.join(' AND ')} ${cond ? `AND ${cond}` : ''}
    `);
  };

  const [disease, pest, cropLoss, soilTested] = await Promise.all([
    scoped('PLOT_DISEASE_ASSESSMENTS', 't.HasDisease = 1'),
    scoped('PLOT_PEST_ASSESSMENTS', 't.HasPest = 1'),
    scoped('CROP_LOSSES', null),
    scoped('SOIL_TESTS', null),
  ]);

  const atRiskRequest = pool.request();
  const atRiskFilters = buildLocationFilters(atRiskRequest, req.query);
  const atRiskWhere = atRiskFilters.join(' AND ');
  const atRisk = await atRiskRequest.query(`
    SELECT COUNT(*) AS cnt FROM (
      SELECT d.PlotID FROM PLOT_DISEASE_ASSESSMENTS d JOIN FARM_PLOTS p ON p.PlotID = d.PlotID JOIN FARMERS f ON f.FarmerID = p.FarmerID WHERE d.HasDisease = 1 AND ${atRiskWhere}
      UNION
      SELECT pe.PlotID FROM PLOT_PEST_ASSESSMENTS pe JOIN FARM_PLOTS p ON p.PlotID = pe.PlotID JOIN FARMERS f ON f.FarmerID = p.FarmerID WHERE pe.HasPest = 1 AND ${atRiskWhere}
      UNION
      SELECT c.PlotID FROM CROP_LOSSES c JOIN FARM_PLOTS p ON p.PlotID = c.PlotID JOIN FARMERS f ON f.FarmerID = p.FarmerID WHERE ${atRiskWhere}
    ) risky
  `);

  res.json({
    total_plots: totalPlots.recordset[0].cnt,
    plots_with_disease: disease.recordset[0].cnt,
    plots_with_pest: pest.recordset[0].cnt,
    plots_with_crop_loss: cropLoss.recordset[0].cnt,
    plots_with_soil_test: soilTested.recordset[0].cnt,
    plots_at_risk: atRisk.recordset[0].cnt,
  });
}));

// GET /api/dashboard/yield-trend -> yield summed per SeasonYear. The
// migrated YIELD_HISTORY data currently covers a single season (2526 BE) —
// this reports whatever years genuinely exist, it does not invent others.
// Phase 15 fix: previously queried YIELD_HISTORY/CULTIVATIONS directly
// with no join to FARM_PLOTS at all, so this trend always covered every
// plot system-wide — now joined and scoped to Buriram like every other
// dashboard endpoint.
// Phase 18 fix: took no query parameters — always Buriram-wide regardless
// of the dashboard's selected Zone/District/Subdistrict/Section/
// Suitability. Now scoped with the same buildLocationFilters() as the
// other endpoints (year itself is intentionally NOT one of the filters
// applied here — year is this chart's own grouping axis, not something to
// collapse it to a single point).
router.get('/dashboard/yield-trend', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const pool = await poolPromise;

  const yieldRequest = pool.request();
  const yieldFilters = buildLocationFilters(yieldRequest, req.query);
  const targetRequest = pool.request();
  const targetFilters = buildLocationFilters(targetRequest, req.query);

  const [result, targetResult] = await Promise.all([
    yieldRequest.query(`
      SELECT yh.SeasonYear AS season_year, SUM(yh.ActualTons) AS actual_tons, COUNT(DISTINCT yh.PlotID) AS plot_count
      FROM YIELD_HISTORY yh
      JOIN FARM_PLOTS p ON p.PlotID = yh.PlotID
      JOIN FARMERS f ON f.FarmerID = p.FarmerID
      WHERE ${yieldFilters.join(' AND ')}
      GROUP BY yh.SeasonYear
      ORDER BY yh.SeasonYear ASC
    `),
    targetRequest.query(`
      SELECT c.SeasonYear AS season_year, SUM(c.TargetTons) AS target_tons
      FROM CULTIVATIONS c
      JOIN FARM_PLOTS p ON p.PlotID = c.PlotID
      JOIN FARMERS f ON f.FarmerID = p.FarmerID
      WHERE c.TargetTons IS NOT NULL AND ${targetFilters.join(' AND ')}
      GROUP BY c.SeasonYear
    `),
  ]);
  const targetByYear = Object.fromEntries(targetResult.recordset.map((r) => [r.season_year, r.target_tons]));

  res.json(result.recordset.map((r) => ({
    ...r,
    target_tons: targetByYear[r.season_year] ?? null,
  })));
}));

// GET /api/dashboard/zone-yield -> yield by zone, filterable by the same
// real dimensions as /dashboard/stats. The yield sum is computed in a
// correlated subquery so joining YIELD_HISTORY can never fan out AreaRai.
router.get('/dashboard/zone-yield', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const pool = await poolPromise;
  const request = pool.request();
  const filters = buildLocationFilters(request, req.query);
  if (req.query.year) request.input('year', String(req.query.year));
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const yearFilter = req.query.year ? 'AND yh.SeasonYear = @year' : '';

  const result = await request.query(`
    SELECT
      f.ZoneCode AS name,
      SUM(p.AreaRai) AS area,
      SUM(y.PlotYield) AS yield,
      (SUM(y.PlotYield) / NULLIF(SUM(p.AreaRai), 0)) AS avgYield
    FROM FARM_PLOTS p
    JOIN FARMERS f ON f.FarmerID = p.FarmerID
    OUTER APPLY (
      SELECT SUM(yh.ActualTons) AS PlotYield FROM YIELD_HISTORY yh WHERE yh.PlotID = p.PlotID ${yearFilter}
    ) y
    ${where}
    GROUP BY f.ZoneCode
    ORDER BY yield DESC
  `);
  res.json(result.recordset);
}));

// GET /api/dashboard/filters -> distinct real values for building dashboard
// filter dropdowns. No fabricated options — only what exists in the data.
// Phase 15 fix: district/subdistrict previously came from every province's
// plots, so a staff member could pick e.g. a Nakhon Ratchasima district
// from a "Buriram" dashboard. Zone/section previously came from ALL
// 8,622 farmers regardless of whether they have any Buriram plot.
//
// Phase 16 fix: district/subdistrict were also a single static, unfiltered
// list — selecting a zone never narrowed the district dropdown, and
// selecting a zone+district never narrowed the subdistrict dropdown, so a
// user could end up combining a zone with a district/subdistrict that
// doesn't actually belong to it (confirmed by reproducing it: the same
// full 13-district/84-subdistrict lists came back regardless of the
// selected zone). ?zone= and ?district= are now optional query params that
// cascade Zone -> District -> Subdistrict against the real FARM_PLOTS/
// FARMERS join — never a hardcoded list, and always still anchored to the
// Buriram-only population via the same fixed @buriram constant.
//
// Phase 16b fix: reproduced the user's exact reported "KPI shows 0" bug —
// Zone=02 + Section=P2 genuinely has zero rows, because every real Zone in
// SCMS_BRS_DEV maps to exactly one Section (confirmed: Zone 02 only ever
// has Section P4; Section P2 only exists under Zone 10.1). Section was
// never cascaded from Zone, so the UI let a user pick a Zone+Section
// combination that can never exist. Section now cascades the same way
// District does.
router.get('/dashboard/filters', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const { zone, district, subdistrict } = req.query;
  const cacheKey = `${zone || ''}|${district || ''}|${subdistrict || ''}`;
  const cached = dashboardFilterCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return res.json(cached.payload);
  }

  const pool = await poolPromise;
  const withBuriram = () => pool.request().input('buriram', BURIRAM_PROVINCE);

  const districtRequest = withBuriram();
  const districtClauses = ['p.District IS NOT NULL', 'p.Province = @buriram'];
  if (zone) { districtRequest.input('zone', String(zone)); districtClauses.push('f.ZoneCode = @zone'); }

  const subdistrictRequest = withBuriram();
  const subdistrictClauses = ['p.Subdistrict IS NOT NULL', 'p.Province = @buriram'];
  if (zone) { subdistrictRequest.input('zone', String(zone)); subdistrictClauses.push('f.ZoneCode = @zone'); }
  if (district) { subdistrictRequest.input('district', String(district)); subdistrictClauses.push('p.District = @district'); }

  const sectionRequest = withBuriram();
  const sectionClauses = ['f.SectionCode IS NOT NULL', 'EXISTS (SELECT 1 FROM FARM_PLOTS p WHERE p.FarmerID = f.FarmerID AND p.Province = @buriram)'];
  if (zone) { sectionRequest.input('zone', String(zone)); sectionClauses.push('f.ZoneCode = @zone'); }

  // Phase 18 fix: Suitability options were always Buriram-wide regardless
  // of the selected Zone/District/Subdistrict. Real data is extremely
  // sparse (SUITABILITY_ASSESSMENTS has assessments in only 3 of 14 real
  // zones — confirmed via direct query), so an unscoped list let a user
  // pick e.g. Zone=04 + Suitability=S1, a combination that can never exist
  // (S1 only exists under Zone 01). Cascades from whichever of
  // Zone/District/Subdistrict are currently selected, same intersection
  // logic as the other cascades above.
  const suitabilityRequest = withBuriram();
  const suitabilityClauses = ['sa.SuitabilityLevel IS NOT NULL', 'p.Province = @buriram'];
  if (zone) { suitabilityRequest.input('zone', String(zone)); suitabilityClauses.push('f.ZoneCode = @zone'); }
  if (district) { suitabilityRequest.input('district', String(district)); suitabilityClauses.push('p.District = @district'); }
  if (subdistrict) { suitabilityRequest.input('subdistrict', String(subdistrict)); suitabilityClauses.push('p.Subdistrict = @subdistrict'); }

  const [years, districts, subdistricts, zones, sections, suitabilityLevels] = await Promise.all([
    withBuriram().query(`
      SELECT DISTINCT yh.SeasonYear AS value FROM YIELD_HISTORY yh
      JOIN FARM_PLOTS p ON p.PlotID = yh.PlotID
      WHERE yh.SeasonYear IS NOT NULL AND p.Province = @buriram ORDER BY value
    `),
    // District cascades from Zone: joins FARM_PLOTS -> FARMERS since
    // ZoneCode lives on FARMERS, District lives on FARM_PLOTS.
    districtRequest.query(`
      SELECT DISTINCT p.District AS value
      FROM FARM_PLOTS p JOIN FARMERS f ON f.FarmerID = p.FarmerID
      WHERE ${districtClauses.join(' AND ')} ORDER BY value
    `),
    // Subdistrict cascades from Zone AND District together (the
    // intersection of both, not either alone).
    subdistrictRequest.query(`
      SELECT DISTINCT p.Subdistrict AS value
      FROM FARM_PLOTS p JOIN FARMERS f ON f.FarmerID = p.FarmerID
      WHERE ${subdistrictClauses.join(' AND ')} ORDER BY value
    `),
    withBuriram().query(`
      SELECT DISTINCT f.ZoneCode AS value FROM FARMERS f
      WHERE f.ZoneCode IS NOT NULL
        AND EXISTS (SELECT 1 FROM FARM_PLOTS p WHERE p.FarmerID = f.FarmerID AND p.Province = @buriram)
      ORDER BY value
    `),
    // Section cascades from Zone (see Phase 16b note above) — every real
    // Zone maps to exactly one Section, so this narrows to that single
    // real value rather than showing all 5 Buriram-wide sections.
    sectionRequest.query(`
      SELECT DISTINCT f.SectionCode AS value FROM FARMERS f
      WHERE ${sectionClauses.join(' AND ')}
      ORDER BY value
    `),
    suitabilityRequest.query(`
      SELECT DISTINCT sa.SuitabilityLevel AS value
      FROM SUITABILITY_ASSESSMENTS sa
      JOIN FARM_PLOTS p ON p.PlotID = sa.PlotID
      JOIN FARMERS f ON f.FarmerID = p.FarmerID
      WHERE ${suitabilityClauses.join(' AND ')} ORDER BY value
    `),
  ]);
  const payload = {
    years: years.recordset.map((r) => r.value),
    provinces: [BURIRAM_PROVINCE],
    districts: districts.recordset.map((r) => r.value),
    subdistricts: subdistricts.recordset.map((r) => r.value),
    zones: zones.recordset.map((r) => r.value),
    sections: sections.recordset.map((r) => r.value),
    suitabilityLevels: suitabilityLevels.recordset.map((r) => r.value),
  };
  if (dashboardFilterCache.size > 200) dashboardFilterCache.clear();
  dashboardFilterCache.set(cacheKey, { payload, expiresAt: Date.now() + DASHBOARD_FILTER_CACHE_TTL_MS });
  res.json(payload);
}));

module.exports = router;
