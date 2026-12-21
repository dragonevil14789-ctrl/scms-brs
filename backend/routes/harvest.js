const express = require('express');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { authRequired } = require('../middleware/authRequired');
const { requirePlotOwnership, BURIRAM_PROVINCE } = require('../middleware/requireRole');

const router = express.Router();


// GET /api/harvesting/summary -> real aggregate KPI metrics from SQL Server
router.get('/harvesting/summary', authRequired, asyncHandler(async (req, res) => {
  if (req.user.roleCode === 'FARMER' && !req.user.farmerId) {
    return res.json({
      totalScheduledPlots: 0,
      completedPlots: 0,
      inProgressPlots: 0,
      pendingPlots: 0,
      totalTargetTons: 0,
      totalActualTons: 0,
      avgCcs: null,
      freshCaneRatioPct: null,
    });
  }

  const pool = await poolPromise;
  const request = pool.request().input('buriram', BURIRAM_PROVINCE);
  const filters = ['p.Province = @buriram'];
  if (req.user.roleCode === 'FARMER') {
    request.input('ownFarmerId', req.user.farmerId);
    filters.push('p.FarmerID = @ownFarmerId');
  }

  const result = await request.query(`
    SELECT
      COUNT(p.PlotID) AS totalScheduledPlots,
      SUM(CASE WHEN COALESCE(h.ActualInputTons, 0) > 0 THEN 1 ELSE 0 END) AS completedPlots,
      SUM(CASE WHEN COALESCE(h.ActualInputTons, 0) = 0 AND h.ConfirmedDate IS NOT NULL THEN 1 ELSE 0 END) AS inProgressPlots,
      SUM(CASE WHEN COALESCE(h.ActualInputTons, 0) = 0 AND h.ConfirmedDate IS NULL THEN 1 ELSE 0 END) AS pendingPlots,
      SUM(COALESCE(lc.TargetTons, 0)) AS totalTargetTons,
      SUM(COALESCE(h.ActualInputTons, h.ConfirmedTons, 0)) AS totalActualTons,
      AVG(CASE WHEN h.CcsValue IS NOT NULL AND h.CcsValue > 0 THEN h.CcsValue END) AS avgCcs,
      SUM(COALESCE(h.FreshCaneTons, 0)) AS totalFreshTons,
      SUM(COALESCE(h.BurntCaneTons, 0)) AS totalBurntTons
    FROM FARM_PLOTS p
    OUTER APPLY (SELECT TOP 1 TargetTons FROM CULTIVATIONS c WHERE c.PlotID = p.PlotID ORDER BY c.SeasonYear DESC, c.CultivationID DESC) lc
    OUTER APPLY (
      SELECT TOP 1 ConfirmedDate, ActualInputTons, ConfirmedTons, CcsValue, FreshCaneTons, BurntCaneTons
      FROM HARVEST_RECORDS
      WHERE PlotID = p.PlotID
      ORDER BY ConfirmedDate DESC, HarvestID DESC
    ) h
    WHERE ${filters.join(' AND ')}
  `);

  const row = result.recordset[0] || {};
  const totalFresh = Number(row.totalFreshTons || 0);
  const totalBurnt = Number(row.totalBurntTons || 0);
  const caneTotal = totalFresh + totalBurnt;

  res.json({
    totalScheduledPlots: Number(row.totalScheduledPlots || 0),
    completedPlots: Number(row.completedPlots || 0),
    inProgressPlots: Number(row.inProgressPlots || 0),
    pendingPlots: Number(row.pendingPlots || 0),
    totalTargetTons: Number(Number(row.totalTargetTons || 0).toFixed(2)),
    totalActualTons: Number(Number(row.totalActualTons || 0).toFixed(2)),
    avgCcs: row.avgCcs != null ? Number(Number(row.avgCcs).toFixed(2)) : null,
    freshCaneRatioPct: caneTotal > 0 ? Number(((totalFresh / caneTotal) * 100).toFixed(1)) : null,
  });
}));

// GET /api/harvesting/schedule -> paginated (Phase 9 STEP 2 — was a fixed
// TOP 50 that silently truncated the real 30k+-row FARM_PLOTS table for
// ADMIN/MANAGER/STAFF). Response shape changed from a bare array to
// { data, page, pageSize, total } — the only caller is this project's own
// harvesting.ts, updated alongside this change — so there is no external
// consumer left on the old shape to preserve compatibility for.
router.get('/harvesting/schedule', authRequired, asyncHandler(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(10, Number.parseInt(req.query.pageSize, 10) || 25));

  if (req.user.roleCode === 'FARMER' && !req.user.farmerId) {
    return res.json({ data: [], page, pageSize, total: 0 });
  }

  const pool = await poolPromise;
  const request = pool.request().input('offset', (page - 1) * pageSize).input('pageSize', pageSize).input('buriram', BURIRAM_PROVINCE);
  // Phase 15: Buriram-only data scope, unconditional (never from req.query).
  const filters = ['p.Province = @buriram'];
  if (req.user.roleCode === 'FARMER') {
    request.input('ownFarmerId', req.user.farmerId);
    filters.push('p.FarmerID = @ownFarmerId');
  }
  // ตัวกรองเพิ่มเติม: ช่วงวันกำหนดเก็บเกี่ยว / กลุ่มตัด / เรียงลำดับ
  const scheduledExpr = 'COALESCE(h.ConfirmedDate, DATEADD(YEAR, 1, lc.PlantingDate))';
  const isIsoDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  if (isIsoDate(req.query.dateFrom)) {
    request.input('dateFrom', String(req.query.dateFrom));
    filters.push(`${scheduledExpr} >= CAST(@dateFrom AS DATE)`);
  }
  if (isIsoDate(req.query.dateTo)) {
    request.input('dateTo', String(req.query.dateTo));
    filters.push(`${scheduledExpr} < DATEADD(DAY, 1, CAST(@dateTo AS DATE))`);
  }
  const cutGroup = String(req.query.cutGroup || '').trim();
  if (cutGroup) {
    request.input('cutGroup', cutGroup);
    filters.push('lc.CutGroup = @cutGroup');
  }
  const sort = String(req.query.sort || '').trim(); // '' | 'latest' | 'oldest'
  const orderBy = sort === 'latest' ? 'p.PlotID DESC'
    : sort === 'oldest' ? 'p.PlotID ASC'
    : `${scheduledExpr} ASC, lc.TargetTons DESC`;
  const ownerFilter = `WHERE ${filters.join(' AND ')}`;

  const result = await request.query(`
    SELECT
      p.PlotID AS plot_id, p.PlotCode AS plot_name, p.AreaRai AS area_rai,
      lc.TargetTons AS estimated_yield,
      lc.CutGroup AS cut_group,
      lc.PlantingDate AS planting_date,
      f.FullName AS full_name, f.QuotaCode AS quota_code, f.ZoneCode AS zone_code,
      -- A plot is eligible for its first harvest one year after planting.
      -- A confirmed cutting date, once recorded, remains the operational
      -- schedule and takes precedence over this calculated due date.
      DATEADD(YEAR, 1, lc.PlantingDate) AS eligible_harvest_date,
      COALESCE(h.ConfirmedDate, DATEADD(YEAR, 1, lc.PlantingDate)) AS scheduled_date,
      h.StartCuttingDate AS start_cutting_date, h.FinishCuttingDate AS finish_cutting_date,
      COALESCE(h.ActualInputTons, h.ConfirmedTons) AS actual_tons,
      h.CcsValue AS ccs_value,
      h.FreshCaneTons AS fresh_cane_tons,
      h.BurntCaneTons AS burnt_cane_tons,
      CASE
        WHEN COALESCE(h.ActualInputTons, 0) > 0 THEN 'Completed'
        WHEN h.ConfirmedDate IS NOT NULL THEN 'In Progress'
        ELSE 'Pending'
      END AS status,
      COUNT(*) OVER() AS total_count
    FROM FARM_PLOTS p
    JOIN FARMERS f ON p.FarmerID = f.FarmerID
    OUTER APPLY (SELECT TOP 1 * FROM CULTIVATIONS c WHERE c.PlotID = p.PlotID ORDER BY c.SeasonYear DESC, c.CultivationID DESC) lc
    OUTER APPLY (
      SELECT TOP 1 ConfirmedDate, ActualInputTons, ConfirmedTons, StartCuttingDate, FinishCuttingDate, CcsValue, FreshCaneTons, BurntCaneTons
      FROM HARVEST_RECORDS
      WHERE PlotID = p.PlotID
      ORDER BY ConfirmedDate DESC, HarvestID DESC
    ) h
    ${ownerFilter}
    ORDER BY ${orderBy}
    OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY
  `);

  const rows = result.recordset.map(({ total_count, ...rest }) => rest);

  res.json({
    data: rows,
    page,
    pageSize,
    total: result.recordset.length ? result.recordset[0].total_count : 0,
  });
}));

// GET /api/harvesting/cut-groups -> รายการกลุ่มตัดสำหรับตัวกรอง
router.get('/harvesting/cut-groups', authRequired, asyncHandler(async (req, res) => {
  const pool = await poolPromise;
  const result = await pool.request().input('buriram', BURIRAM_PROVINCE).query(`
    SELECT DISTINCT LTRIM(RTRIM(lc.CutGroup)) AS cut_group
    FROM FARM_PLOTS p
    CROSS APPLY (
      SELECT TOP 1 c.CutGroup FROM CULTIVATIONS c
      WHERE c.PlotID = p.PlotID
      ORDER BY c.SeasonYear DESC, c.CultivationID DESC
    ) lc
    WHERE p.Province = @buriram AND lc.CutGroup IS NOT NULL AND LTRIM(RTRIM(lc.CutGroup)) <> ''
    ORDER BY cut_group
  `);
  res.json(result.recordset.map((row) => row.cut_group));
}));
// GET /api/plots/:plot_id/harvest -> full HARVEST_RECORDS detail for a plot,
// including the 3-level LD assessment (manager/section/farmer) preserved
// from the source data (STEP 12).
router.get('/plots/:plot_id/harvest', authRequired, requirePlotOwnership, asyncHandler(async (req, res) => {
  const plotId = Number.parseInt(req.params.plot_id, 10);
  const pool = await poolPromise;
  const result = await pool.request().input('plot_id', plotId).query(`
    SELECT
      HarvestID, PlotID,
      ManagerAssessmentDate, ManagerAssessmentCode, ManagerAssessedYieldPerRai, ManagerAssessedTons,
      SectionAssessmentDate, SectionAssessmentCode, SectionAssessedYieldPerRai, SectionAssessedTons,
      FarmerAssessmentDate, FarmerAssessmentCode, FarmerAssessedYieldPerRai, FarmerAssessedTons,
      ConfirmedDate, ConfirmedYieldPerRai, ConfirmedTons, ActualInputTons, FreshCaneTons, BurntCaneTons, CcsValue,
      StartCuttingDate, FinishCuttingDate, ActualVarietyCutQty, SeedCaneLossTons, HarvestStatus,
      KeyedByCode, KeyedByName, CreatedAt
    FROM HARVEST_RECORDS WHERE PlotID = @plot_id ORDER BY HarvestID DESC
  `);
  res.json(result.recordset);
}));

module.exports = router;
