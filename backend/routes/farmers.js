const express = require('express');
const { poolPromise } = require('../db');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../middleware/errorHandler');
const { authRequired } = require('../middleware/authRequired');
const { requireRole, assertOwnFarmerOrStaff, BURIRAM_PROVINCE } = require('../middleware/requireRole');
const {
  normalizeCitizenId,
  isValidCitizenIdFormat,
  isValidThaiChecksum,
  getDefaultFarmerPassword,
  formatCitizenId,
  ensureCitizenIdSchema,
  syncFarmerUserAccount,
} = require('../utils/citizenId');

const router = express.Router();

// Short-lived in-memory cache for geographic filter dropdowns (5 min TTL)
const FARMER_FILTER_CACHE_TTL_MS = 5 * 60 * 1000;
const farmerFilterCache = new Map();

// GET /api/farmers -> searchable, paginated farmer overview with their sugarcane profile
// System-wide list (every farmer) — restricted to staff roles; a FARMER
// account has no business browsing every other farmer's summary row.
router.get('/farmers', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(10, Number.parseInt(req.query.pageSize, 10) || 25));
  const search = String(req.query.search || '').trim();
  const zone = String(req.query.zone || '').trim();
  const district = String(req.query.district || '').trim();
  const subdistrict = String(req.query.subdistrict || '').trim();
  const caneType = String(req.query.caneType || '').trim();
  const citizenStatus = String(req.query.citizenStatus || '').trim();
  const sort = String(req.query.sort || '').trim(); // '' | 'latest' | 'oldest'
  const orderInner = sort === 'latest' ? 'FarmerID DESC' : sort === 'oldest' ? 'FarmerID ASC'
    : 'CASE WHEN CitizenID IS NOT NULL THEN 0 ELSE 1 END, TotalAreaRai DESC, FullName';
  const orderOuter = sort === 'latest' ? 'pf.FarmerID DESC' : sort === 'oldest' ? 'pf.FarmerID ASC'
    : 'CASE WHEN pf.CitizenID IS NOT NULL THEN 0 ELSE 1 END, pf.TotalAreaRai DESC, pf.FullName'; // 'registered' | 'unregistered'

  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);
  const request = pool.request().input('offset', (page - 1) * pageSize).input('pageSize', pageSize).input('buriram', BURIRAM_PROVINCE);
  const baseFilters = ['p.Province = @buriram'];

  if (search) {
    const cleanSearch = search.replace(/[\s\-]/g, '');
    request.input('search', `%${search}%`);
    request.input('cleanSearch', `%${cleanSearch}%`);
    baseFilters.push('(f.QuotaCode LIKE @search OR f.FullName LIKE @search OR p.PlotCode LIKE @search OR f.CitizenID LIKE @cleanSearch)');
  }
  if (zone) {
    request.input('zone', zone);
    baseFilters.push('f.ZoneCode = @zone');
  }
  if (district) {
    request.input('district', district);
    baseFilters.push('p.District = @district');
  }
  if (subdistrict) {
    request.input('subdistrict', subdistrict);
    baseFilters.push('p.Subdistrict = @subdistrict');
  }
  if (citizenStatus === 'registered') {
    baseFilters.push('f.CitizenID IS NOT NULL');
  } else if (citizenStatus === 'unregistered') {
    baseFilters.push('f.CitizenID IS NULL');
  }

  let caneJoin = '';
  if (caneType) {
    request.input('caneType', caneType);
    caneJoin = `
      OUTER APPLY (SELECT TOP 1 c.SugarcaneTypeID FROM CULTIVATIONS c WHERE c.PlotID = p.PlotID ORDER BY c.SeasonYear DESC, c.CultivationID DESC) lc_f
      LEFT JOIN SUGARCANE_TYPES st_f ON st_f.SugarcaneTypeID = lc_f.SugarcaneTypeID
    `;
    baseFilters.push('(st_f.TypeCode = @caneType OR st_f.TypeName = @caneType)');
  }

  const baseWhere = `WHERE ${baseFilters.join(' AND ')}`;

  // Pagination-first CTE: paginate matching FarmerIDs FIRST (15-25 rows),
  // then run OUTER APPLY CULTIVATIONS/YIELD_HISTORY & string aggregations ONLY for this page.
  const result = await request.query(`
    ;WITH matched_farmers AS (
      SELECT
        f.FarmerID, f.QuotaCode, f.CitizenID, f.FullName, f.ZoneCode, f.SectionCode, f.RouteNo,
        COUNT(DISTINCT p.PlotID) AS PlotCount,
        COALESCE(SUM(p.AreaRai), 0) AS TotalAreaRai
      FROM FARMERS f
      JOIN FARM_PLOTS p ON p.FarmerID = f.FarmerID
      ${caneJoin}
      ${baseWhere}
      GROUP BY f.FarmerID, f.QuotaCode, f.CitizenID, f.FullName, f.ZoneCode, f.SectionCode, f.RouteNo
    ),
    paged_farmers AS (
      SELECT *, COUNT(*) OVER() AS TotalCount
      FROM matched_farmers
      ORDER BY ${orderInner}
      OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY
    ),
    paged_plots AS (
      SELECT
        p.PlotID, p.FarmerID,
        lc.TargetTons, st.TypeName, v.VarietyName,
        yh.ActualTons
      FROM FARM_PLOTS p
      JOIN paged_farmers pf ON pf.FarmerID = p.FarmerID
      OUTER APPLY (
        SELECT TOP 1 c.SugarcaneTypeID, c.VarietyID, c.TargetTons
        FROM CULTIVATIONS c
        WHERE c.PlotID = p.PlotID
        ORDER BY c.SeasonYear DESC, c.CultivationID DESC
      ) lc
      LEFT JOIN SUGARCANE_TYPES st ON st.SugarcaneTypeID = lc.SugarcaneTypeID
      LEFT JOIN SUGARCANE_VARIETIES v ON v.VarietyID = lc.VarietyID
      OUTER APPLY (
        SELECT TOP 1 y.ActualTons
        FROM YIELD_HISTORY y
        WHERE y.PlotID = p.PlotID
        ORDER BY y.SeasonYear DESC, y.YieldHistoryID DESC
      ) yh
      WHERE p.Province = @buriram
    ),
    paged_totals AS (
      SELECT
        FarmerID,
        COALESCE(SUM(TargetTons), 0) AS TargetTons,
        COALESCE(SUM(ActualTons), 0) AS ActualTons
      FROM paged_plots
      GROUP BY FarmerID
    )
    SELECT
      pf.FarmerID, pf.QuotaCode, pf.CitizenID, pf.FullName, pf.ZoneCode, pf.SectionCode, pf.RouteNo,
      pf.PlotCount, pf.TotalAreaRai,
      COALESCE(pt.TargetTons, 0) AS TargetTons,
      COALESCE(pt.ActualTons, 0) AS ActualTons,
      STUFF((
        SELECT DISTINCT ', ' + pp.TypeName
        FROM paged_plots pp WHERE pp.FarmerID = pf.FarmerID AND pp.TypeName IS NOT NULL
        FOR XML PATH(''), TYPE
      ).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS CaneTypes,
      STUFF((
        SELECT DISTINCT ', ' + pp.VarietyName
        FROM paged_plots pp WHERE pp.FarmerID = pf.FarmerID AND pp.VarietyName IS NOT NULL
        FOR XML PATH(''), TYPE
      ).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS Varieties,
      CAST(CASE WHEN EXISTS (
        SELECT 1 FROM USERS u WHERE u.FarmerID = pf.FarmerID AND u.IsActive = 1
      ) THEN 1 ELSE 0 END AS BIT) AS HasActiveLogin,
      pf.TotalCount
    FROM paged_farmers pf
    LEFT JOIN paged_totals pt ON pt.FarmerID = pf.FarmerID
    ORDER BY ${orderOuter}
  `);

  const farmers = result.recordset;
  res.json({
    data: farmers,
    page,
    pageSize,
    total: farmers.length ? farmers[0].TotalCount : 0,
  });
}));

// GET /api/farmers/filters -> distinct zones + districts + subdistricts +
// sugarcane types for dropdowns. Non-sensitive reference lookups — every
// authenticated role needs this to populate its own filter UI, including
// the Map page for a FARMER (Phase 8.5), so it isn't staff-restricted like
// the farmer list/detail endpoints that expose real personal/plot data.
//
// Phase 16: added district/subdistrict, cascaded from optional ?zone=/
// ?district= exactly the same way as /dashboard/filters, so the Map page
// (which calls this endpoint, not the staff-only dashboard one) uses the
// identical Zone -> District -> Subdistrict definition as the Dashboard.
router.get('/farmers/filters', authRequired, asyncHandler(async (req, res) => {
  const { zone, district, subdistrict } = req.query;
  const cacheKey = `${zone || ''}|${district || ''}|${subdistrict || ''}`;
  const cached = farmerFilterCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return res.json(cached.payload);
  }

  const pool = await poolPromise;

  const districtRequest = pool.request().input('buriram', BURIRAM_PROVINCE);
  const districtClauses = ['p.District IS NOT NULL', 'p.Province = @buriram'];
  if (zone) { districtRequest.input('zone', String(zone)); districtClauses.push('f.ZoneCode = @zone'); }

  const subdistrictRequest = pool.request().input('buriram', BURIRAM_PROVINCE);
  const subdistrictClauses = ['p.Subdistrict IS NOT NULL', 'p.Province = @buriram'];
  if (zone) { subdistrictRequest.input('zone', String(zone)); subdistrictClauses.push('f.ZoneCode = @zone'); }
  if (district) { subdistrictRequest.input('district', String(district)); subdistrictClauses.push('p.District = @district'); }

  // Cane type is botanical master data, not inherently geographic, so with
  // no location filter selected the full active list is returned exactly
  // as before (this is also what the Farmers page still relies on — it
  // never sends zone/district/subdistrict here). But once a caller *has*
  // narrowed by zone/district/subdistrict (the Map page's cascade), the
  // cane-type list must narrow too — otherwise a combination that looks
  // selectable (e.g. Zone 02 + a subdistrict + a cane type that only grows
  // elsewhere) silently returns zero plots, which is exactly the kind of
  // "impossible but selectable" combination every other cascade in this
  // app already prevents. Scoped by each plot's most recent cultivation,
  // same definition GET /plots/map uses for its own caneType filter.
  const caneTypeRequest = pool.request().input('buriram', BURIRAM_PROVINCE);
  const caneTypeGeoScoped = !!(zone || district || subdistrict);
  const caneTypeClauses = ['p.Province = @buriram'];
  if (zone) { caneTypeRequest.input('zone', String(zone)); caneTypeClauses.push('f.ZoneCode = @zone'); }
  if (district) { caneTypeRequest.input('district', String(district)); caneTypeClauses.push('p.District = @district'); }
  if (subdistrict) { caneTypeRequest.input('subdistrict', String(subdistrict)); caneTypeClauses.push('p.Subdistrict = @subdistrict'); }

  const [zones, districts, subdistricts, caneTypes] = await Promise.all([
    // Phase 15: zones scoped to farmers who actually have a Buriram plot —
    // a zone that only exists among non-Buriram farmers must not appear as
    // a selectable option in this Buriram-only application.
    pool.request().input('buriram', BURIRAM_PROVINCE).query(`
      SELECT DISTINCT f.ZoneCode AS value
      FROM FARMERS f
      WHERE NULLIF(f.ZoneCode, '') IS NOT NULL
        AND EXISTS (SELECT 1 FROM FARM_PLOTS p WHERE p.FarmerID = f.FarmerID AND p.Province = @buriram)
      ORDER BY value
    `),
    districtRequest.query(`
      SELECT DISTINCT p.District AS value
      FROM FARM_PLOTS p JOIN FARMERS f ON f.FarmerID = p.FarmerID
      WHERE ${districtClauses.join(' AND ')} ORDER BY value
    `),
    subdistrictRequest.query(`
      SELECT DISTINCT p.Subdistrict AS value
      FROM FARM_PLOTS p JOIN FARMERS f ON f.FarmerID = p.FarmerID
      WHERE ${subdistrictClauses.join(' AND ')} ORDER BY value
    `),
    caneTypeGeoScoped
      ? caneTypeRequest.query(`
          SELECT DISTINCT st.TypeName AS value
          FROM FARM_PLOTS p
          JOIN FARMERS f ON f.FarmerID = p.FarmerID
          OUTER APPLY (SELECT TOP 1 c.SugarcaneTypeID FROM CULTIVATIONS c WHERE c.PlotID = p.PlotID ORDER BY c.SeasonYear DESC, c.CultivationID DESC) lc
          JOIN SUGARCANE_TYPES st ON st.SugarcaneTypeID = lc.SugarcaneTypeID AND st.Active = 1
          WHERE ${caneTypeClauses.join(' AND ')} ORDER BY value
        `)
      : pool.request().query(`SELECT DISTINCT TypeName AS value FROM SUGARCANE_TYPES WHERE Active = 1 ORDER BY value`),
  ]);
  const payload = {
    zones: zones.recordset.map((r) => r.value),
    districts: districts.recordset.map((r) => r.value),
    subdistricts: subdistricts.recordset.map((r) => r.value),
    caneTypes: caneTypes.recordset.map((r) => r.value),
  };
  if (farmerFilterCache.size > 200) farmerFilterCache.clear();
  farmerFilterCache.set(cacheKey, { payload, expiresAt: Date.now() + FARMER_FILTER_CACHE_TTL_MS });
  res.json(payload);
}));

// GET /api/farmers/:farmer_id/overview -> farmer and all associated plot data
router.get('/farmers/:farmer_id/overview', authRequired, asyncHandler(async (req, res) => {
  const farmerId = Number.parseInt(req.params.farmer_id, 10);
  if (!Number.isInteger(farmerId)) throw new AppError('Invalid farmer id');
  assertOwnFarmerOrStaff(req.user, farmerId);

  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);
  const farmerResult = await pool.request().input('farmer_id', farmerId).input('buriram', BURIRAM_PROVINCE).query(`
    SELECT FarmerID, QuotaCode, CitizenID, FullName, ZoneCode, SectionCode, RouteNo, NosCode, NosFarmerCode, TotalAreaRai
    FROM FARMERS f WHERE FarmerID = @farmer_id
      AND EXISTS (SELECT 1 FROM FARM_PLOTS p WHERE p.FarmerID = f.FarmerID AND p.Province = @buriram)
  `);
  if (!farmerResult.recordset.length) throw new AppError('Farmer not found', 404);

  const plotsResult = await pool.request().input('farmer_id', farmerId).input('buriram', BURIRAM_PROVINCE).query(`
    SELECT
      p.PlotID, p.PlotCode, p.PlotStatus, p.AreaRai, p.RemainingAreaRai, p.DamagedAreaRai, p.Ownership,
      p.Latitude, p.Longitude, p.DistanceFromFactoryKm, p.Village, p.Subdistrict, p.District, p.Province,
      lc.SeasonYear, lc.PlantingDate, lc.CaneAgeDays, lc.TargetYieldPerRai, lc.TargetTons, lc.GerminationPct, lc.IsGradeA,
      st.TypeName AS CaneTypeName, v.VarietyName,
      sm.OrganicFertilizerType, sm.OrganicFertilizerRate, sm.DolomiteApplied, sm.DolomiteRate,
      h.ActualInputTons, h.FreshCaneTons, h.BurntCaneTons, h.CcsValue, h.ConfirmedTons,
      fin.SubsidyApproved, fin.RentApproved, fin.ChemFertCost, fin.OrgFertCost, fin.PesticideCost, fin.DolomiteCost, fin.EquipmentCost,
      sa.SuitabilityLevel, sa.TotalScore AS SuitabilityScore, sa.AssessmentDate
    FROM FARM_PLOTS p
    OUTER APPLY (SELECT TOP 1 * FROM CULTIVATIONS c WHERE c.PlotID = p.PlotID ORDER BY c.SeasonYear DESC, c.CultivationID DESC) lc
    LEFT JOIN SUGARCANE_TYPES st ON st.SugarcaneTypeID = lc.SugarcaneTypeID
    LEFT JOIN SUGARCANE_VARIETIES v ON v.VarietyID = lc.VarietyID
    OUTER APPLY (SELECT TOP 1 * FROM SOIL_MANAGEMENT sm WHERE sm.PlotID = p.PlotID ORDER BY sm.SoilManagementID DESC) sm
    OUTER APPLY (SELECT TOP 1 * FROM HARVEST_RECORDS h WHERE h.PlotID = p.PlotID ORDER BY h.HarvestID DESC) h
    OUTER APPLY (SELECT TOP 1 * FROM PLOT_FINANCIALS fin WHERE fin.PlotID = p.PlotID ORDER BY fin.FinanceID DESC) fin
    OUTER APPLY (SELECT TOP 1 SuitabilityLevel, TotalScore, AssessmentDate FROM SUITABILITY_ASSESSMENTS sa WHERE sa.PlotID = p.PlotID ORDER BY sa.AssessmentDate DESC, sa.AssessmentID DESC) sa
    WHERE p.FarmerID = @farmer_id AND p.Province = @buriram
    ORDER BY p.AreaRai DESC, p.PlotCode
  `);

  res.json({ farmer: farmerResult.recordset[0], plots: plotsResult.recordset });
}));

// GET /api/farmers/quota/:code -> farmer lookup by quota code or 13-digit CitizenID (Farmer Wizard step 1 / Settings)
router.get('/farmers/quota/:code', authRequired, asyncHandler(async (req, res) => {
  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);
  const rawCode = String(req.params.code || '').trim();
  const cleanDigits = normalizeCitizenId(rawCode) || rawCode;
  const paddedCode = /^\d+$/.test(rawCode) ? rawCode.padStart(10, '0') : rawCode;

  const result = await pool.request()
    .input('quota_code', rawCode)
    .input('padded_code', paddedCode)
    .input('citizen_id', cleanDigits)
    .input('buriram', BURIRAM_PROVINCE)
    .query(`
      SELECT FarmerID, QuotaCode, CitizenID, FullName, ZoneCode, SectionCode, NosCode, TotalAreaRai
      FROM FARMERS f
      WHERE (QuotaCode = @quota_code OR QuotaCode = @padded_code OR CitizenID = @citizen_id)
        AND EXISTS (SELECT 1 FROM FARM_PLOTS p WHERE p.FarmerID = f.FarmerID AND p.Province = @buriram)
      ORDER BY TotalAreaRai DESC
    `);
  if (!result.recordset.length) throw new AppError('Farmer not found', 404);
  assertOwnFarmerOrStaff(req.user, result.recordset[0].FarmerID);
  res.json(result.recordset[0]);
}));

// PUT /api/farmers/:farmer_id/citizen-id -> register or update a BRR farmer's 13-digit National ID
// and automatically provision/update their FARMER login account:
//   Username = 13-digit CitizenID
//   Password = last 5 digits of CitizenID
router.put('/farmers/:farmer_id/citizen-id', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const farmerId = Number.parseInt(req.params.farmer_id, 10);
  if (!Number.isInteger(farmerId)) throw new AppError('Invalid farmer id', 400);

  const normalized = normalizeCitizenId(req.body?.citizenId);
  if (!isValidCitizenIdFormat(normalized)) {
    throw new AppError('กรุณากรอกเลขบัตรประชาชนเป็นตัวเลข 13 หลักให้ครบถ้วน', 400);
  }
  const phone = req.body?.phone ? String(req.body.phone).trim().slice(0, 20) : null;

  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);

  const farmerRes = await pool.request().input('farmerId', farmerId).query(`
    SELECT FarmerID, QuotaCode, FullName, CitizenID, ZoneCode
    FROM FARMERS
    WHERE FarmerID = @farmerId
  `);
  if (!farmerRes.recordset.length) throw new AppError('ไม่พบข้อมูลเกษตรกรในระบบ', 404);
  const farmer = farmerRes.recordset[0];

  // Check duplicate CitizenID on any other farmer
  const dupRes = await pool.request()
    .input('citizenId', normalized)
    .input('farmerId', farmerId)
    .query(`SELECT TOP 1 FarmerID, QuotaCode, FullName FROM FARMERS WHERE CitizenID = @citizenId AND FarmerID <> @farmerId`);
  if (dupRes.recordset.length) {
    const dup = dupRes.recordset[0];
    throw new AppError(`เลขบัตรประชาชนนี้ลงทะเบียนไว้แล้วกับ ${dup.FullName || 'เกษตรกรท่านอื่น'} (โควตา ${dup.QuotaCode})`, 409);
  }

  await pool.request()
    .input('farmerId', farmerId)
    .input('citizenId', normalized)
    .query(`UPDATE FARMERS SET CitizenID = @citizenId, UpdatedAt = SYSUTCDATETIME() WHERE FarmerID = @farmerId`);

  const synced = await syncFarmerUserAccount(pool, {
    farmerId,
    citizenId: normalized,
    fullName: farmer.FullName,
    phone,
  });

  res.json({
    farmerId,
    quotaCode: farmer.QuotaCode,
    fullName: farmer.FullName,
    citizenId: normalized,
    formattedCitizenId: formatCitizenId(normalized),
    checksumValid: isValidThaiChecksum(normalized),
    username: synced.username,
    defaultPasswordLast5: getDefaultFarmerPassword(normalized),
    userId: synced.userId,
    accountCreated: synced.created,
    accountUpdated: synced.updated,
  });
}));

// DELETE /api/farmers/:farmer_id/citizen-id -> revoke farmer portal access (e.g. non-renewing farmer)
// Clears FARMERS.CitizenID and deactivates their FARMER login account while preserving plot/yield history.
router.delete('/farmers/:farmer_id/citizen-id', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const farmerId = Number.parseInt(req.params.farmer_id, 10);
  if (!Number.isInteger(farmerId)) throw new AppError('Invalid farmer id', 400);

  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);

  const checkRes = await pool.request()
    .input('farmerId', farmerId)
    .query('SELECT FarmerID, QuotaCode, FullName, CitizenID FROM FARMERS WHERE FarmerID = @farmerId');

  if (!checkRes.recordset.length) {
    throw new AppError('ไม่พบข้อมูลเกษตรกรในระบบ', 404);
  }

  await pool.request()
    .input('farmerId', farmerId)
    .query(`
      UPDATE FARMERS
      SET CitizenID = NULL, UpdatedAt = SYSUTCDATETIME()
      WHERE FarmerID = @farmerId;

      UPDATE USERS
      SET IsActive = 0, UpdatedAt = SYSUTCDATETIME()
      WHERE FarmerID = @farmerId
        AND RoleID IN (SELECT RoleID FROM ROLES WHERE RoleCode = 'FARMER');
    `);

  res.json({
    revoked: true,
    farmerId,
    fullName: checkRes.recordset[0].FullName,
    quotaCode: checkRes.recordset[0].QuotaCode,
  });
}));

// POST /api/farmers/register-citizen -> link CitizenID by QuotaCode (or create new BRR farmer) and activate login
router.post('/farmers/register-citizen', authRequired, requireRole('ADMIN', 'MANAGER', 'STAFF'), asyncHandler(async (req, res) => {
  const rawQuota = String(req.body?.quotaCode || '').trim();
  const normalized = normalizeCitizenId(req.body?.citizenId);
  const fullName = String(req.body?.fullName || '').trim();
  const phone = req.body?.phone ? String(req.body.phone).trim().slice(0, 20) : null;

  if (!rawQuota) throw new AppError('กรุณาระบุรหัสโควตาเกษตรกร BRR', 400);
  if (!isValidCitizenIdFormat(normalized)) {
    throw new AppError('กรุณากรอกเลขบัตรประชาชนเป็นตัวเลข 13 หลักให้ครบถ้วน', 400);
  }

  const pool = await poolPromise;
  await ensureCitizenIdSchema(pool);

  const paddedQuota = /^\d+$/.test(rawQuota) ? rawQuota.padStart(10, '0') : rawQuota;
  const farmerRes = await pool.request()
    .input('rawQuota', rawQuota)
    .input('paddedQuota', paddedQuota)
    .query(`
      SELECT TOP 1 FarmerID, QuotaCode, FullName, CitizenID, ZoneCode
      FROM FARMERS
      WHERE QuotaCode = @rawQuota OR QuotaCode = @paddedQuota
    `);

  let farmer = farmerRes.recordset[0];
  let farmerId;

  if (!farmer) {
    if (!fullName) {
      throw new AppError('ไม่พบรหัสโควตานี้ในระบบ กรุณาระบุชื่อ-นามสกุลเกษตรกรเพื่อลงทะเบียนใหม่', 404);
    }
    const insertFarmer = await pool.request()
      .input('quotaCode', paddedQuota)
      .input('citizenId', normalized)
      .input('fullName', fullName)
      .input('zoneCode', req.body?.zoneCode ? String(req.body.zoneCode).trim() : null)
      .query(`
        INSERT INTO FARMERS (QuotaCode, CitizenID, FullName, ZoneCode)
        OUTPUT INSERTED.FarmerID, INSERTED.QuotaCode, INSERTED.FullName, INSERTED.CitizenID
        VALUES (@quotaCode, @citizenId, @fullName, @zoneCode)
      `);
    farmer = insertFarmer.recordset[0];
    farmerId = Number(farmer.FarmerID);
  } else {
    farmerId = Number(farmer.FarmerID);
    const dupRes = await pool.request()
      .input('citizenId', normalized)
      .input('farmerId', farmerId)
      .query(`SELECT TOP 1 FarmerID, QuotaCode, FullName FROM FARMERS WHERE CitizenID = @citizenId AND FarmerID <> @farmerId`);
    if (dupRes.recordset.length) {
      const dup = dupRes.recordset[0];
      throw new AppError(`เลขบัตรประชาชนนี้ลงทะเบียนไว้แล้วกับ ${dup.FullName || 'เกษตรกรท่านอื่น'} (โควตา ${dup.QuotaCode})`, 409);
    }
    await pool.request()
      .input('farmerId', farmerId)
      .input('citizenId', normalized)
      .query(`UPDATE FARMERS SET CitizenID = @citizenId, UpdatedAt = SYSUTCDATETIME() WHERE FarmerID = @farmerId`);
  }

  const synced = await syncFarmerUserAccount(pool, {
    farmerId,
    citizenId: normalized,
    fullName: farmer.FullName || fullName,
    phone,
  });

  res.status(201).json({
    farmerId,
    quotaCode: farmer.QuotaCode,
    fullName: farmer.FullName || fullName,
    citizenId: normalized,
    formattedCitizenId: formatCitizenId(normalized),
    checksumValid: isValidThaiChecksum(normalized),
    username: synced.username,
    defaultPasswordLast5: getDefaultFarmerPassword(normalized),
    userId: synced.userId,
    accountCreated: synced.created,
    accountUpdated: synced.updated,
  });
}));

// GET /api/farmers/:farmer_id/plots -> plots for a farmer (Farmer Wizard step 2)
// Fixes the old bug: server.js referenced a non-existent column
// "distance_to_factory" — the real column, confirmed via SQL Server
// metadata, is FARM_PLOTS.DistanceFromFactoryKm.
router.get('/farmers/:farmer_id/plots', authRequired, asyncHandler(async (req, res) => {
  const farmerId = Number.parseInt(req.params.farmer_id, 10);
  if (!Number.isInteger(farmerId)) throw new AppError('Invalid farmer id');
  assertOwnFarmerOrStaff(req.user, farmerId);

  const pool = await poolPromise;
  const result = await pool.request().input('farmer_id', farmerId).input('buriram', BURIRAM_PROVINCE).query(`
    SELECT
      p.PlotID, p.PlotCode, p.PlotStatus, p.AreaRai, p.DistanceFromFactoryKm,
      p.Subdistrict, p.District, p.Province, p.Latitude, p.Longitude,
      lc.SeasonYear, lc.PlantingDate, lc.CaneAgeDays,
      st.TypeName AS CaneTypeName, v.VarietyName,
      y.ActualTons, y.CcsValue,
      sa.SuitabilityLevel, sa.TotalScore AS SuitabilityScore
    FROM FARM_PLOTS p
    OUTER APPLY (SELECT TOP 1 * FROM CULTIVATIONS c WHERE c.PlotID = p.PlotID ORDER BY c.SeasonYear DESC, c.CultivationID DESC) lc
    LEFT JOIN SUGARCANE_TYPES st ON st.SugarcaneTypeID = lc.SugarcaneTypeID
    LEFT JOIN SUGARCANE_VARIETIES v ON v.VarietyID = lc.VarietyID
    OUTER APPLY (SELECT TOP 1 ActualTons, CcsValue FROM YIELD_HISTORY yh WHERE yh.PlotID = p.PlotID ORDER BY yh.SeasonYear DESC, yh.YieldHistoryID DESC) y
    OUTER APPLY (SELECT TOP 1 SuitabilityLevel, TotalScore FROM SUITABILITY_ASSESSMENTS sa WHERE sa.PlotID = p.PlotID ORDER BY sa.AssessmentDate DESC, sa.AssessmentID DESC) sa
    WHERE p.FarmerID = @farmer_id AND p.Province = @buriram
  `);
  res.json(result.recordset);
}));

module.exports = router;
