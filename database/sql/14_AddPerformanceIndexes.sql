-- ============================================================================
-- 14_AddPerformanceIndexes.sql
-- Phase 3 Performance Indexes for SCMS_BRS_DEV (Azure SQL Serverless)
-- Safe & idempotent: every CREATE INDEX is guarded with IF NOT EXISTS.
-- Review before executing on Azure SQL (scms-brs-sql-rmutt / SCMS_BRS_DEV).
-- ============================================================================

-- ── Priority 1: Critical (Polling tables, 30k-row OUTER APPLY & Buriram joins) ──

-- 1. STAFF_NOTIFICATIONS (polled for topbar bell — previously zero secondary indexes)
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_STAFF_NOTIFICATIONS_Target_Read_Sort'
    AND object_id = OBJECT_ID('dbo.STAFF_NOTIFICATIONS')
)
CREATE NONCLUSTERED INDEX IX_STAFF_NOTIFICATIONS_Target_Read_Sort
  ON dbo.STAFF_NOTIFICATIONS (TargetUserID, IsRead ASC, IsUrgent DESC, CreatedAt DESC, NotificationID DESC)
  INCLUDE (RequisitionID, ZoneCode, Title, Message);
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_STAFF_NOTIFICATIONS_RequisitionID'
    AND object_id = OBJECT_ID('dbo.STAFF_NOTIFICATIONS')
)
CREATE NONCLUSTERED INDEX IX_STAFF_NOTIFICATIONS_RequisitionID
  ON dbo.STAFF_NOTIFICATIONS (RequisitionID);
GO

-- 2. MATERIAL_REQUISITIONS (previously zero secondary indexes)
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_MATERIAL_REQUISITIONS_Status_Sort'
    AND object_id = OBJECT_ID('dbo.MATERIAL_REQUISITIONS')
)
CREATE NONCLUSTERED INDEX IX_MATERIAL_REQUISITIONS_Status_Sort
  ON dbo.MATERIAL_REQUISITIONS (Status, IsUrgent DESC, CreatedAt DESC)
  INCLUDE (PlotID, FarmerID, ZoneCode, TotalApprovedAmount);
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_MATERIAL_REQUISITIONS_FarmerID_Created'
    AND object_id = OBJECT_ID('dbo.MATERIAL_REQUISITIONS')
)
CREATE NONCLUSTERED INDEX IX_MATERIAL_REQUISITIONS_FarmerID_Created
  ON dbo.MATERIAL_REQUISITIONS (FarmerID, CreatedAt DESC, RequisitionID DESC);
GO

-- 3. FARM_PLOTS (Buriram-scoped hub across Dashboard, Farmers, Map, Harvesting, Reports)
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_FARM_PLOTS_Province_Farmer_Covering'
    AND object_id = OBJECT_ID('dbo.FARM_PLOTS')
)
CREATE NONCLUSTERED INDEX IX_FARM_PLOTS_Province_Farmer_Covering
  ON dbo.FARM_PLOTS (Province, FarmerID, PlotID)
  INCLUDE (AreaRai, PlotCode, District, Subdistrict, Latitude, Longitude, PlotStatus);
GO

-- 4. CULTIVATIONS (eliminates 30k+ key lookups in OUTER APPLY TOP 1)
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_CULTIVATIONS_PlotID_Latest_Covering'
    AND object_id = OBJECT_ID('dbo.CULTIVATIONS')
)
CREATE NONCLUSTERED INDEX IX_CULTIVATIONS_PlotID_Latest_Covering
  ON dbo.CULTIVATIONS (PlotID, SeasonYear DESC, CultivationID DESC)
  INCLUDE (SugarcaneTypeID, VarietyID, TargetTons, TargetYieldPerRai, PlantingDate, CutGroup);
GO

-- 5. HARVEST_RECORDS (eliminates 30k+ key lookups in /harvesting/schedule & /summary)
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_HARVEST_RECORDS_PlotID_Latest_Covering'
    AND object_id = OBJECT_ID('dbo.HARVEST_RECORDS')
)
CREATE NONCLUSTERED INDEX IX_HARVEST_RECORDS_PlotID_Latest_Covering
  ON dbo.HARVEST_RECORDS (PlotID, ConfirmedDate DESC, HarvestID DESC)
  INCLUDE (ActualInputTons, ConfirmedTons, StartCuttingDate, FinishCuttingDate, CcsValue, FreshCaneTons, BurntCaneTons);
GO

-- 6. YIELD_HISTORY (eliminates key lookups in Dashboard, Farmers & Map)
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_YIELD_HISTORY_PlotID_Latest_Covering'
    AND object_id = OBJECT_ID('dbo.YIELD_HISTORY')
)
CREATE NONCLUSTERED INDEX IX_YIELD_HISTORY_PlotID_Latest_Covering
  ON dbo.YIELD_HISTORY (PlotID, SeasonYear DESC, YieldHistoryID DESC)
  INCLUDE (ActualTons, CcsValue);
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_YIELD_HISTORY_SeasonYear_Covering'
    AND object_id = OBJECT_ID('dbo.YIELD_HISTORY')
)
CREATE NONCLUSTERED INDEX IX_YIELD_HISTORY_SeasonYear_Covering
  ON dbo.YIELD_HISTORY (SeasonYear, PlotID)
  INCLUDE (ActualTons);
GO

-- ── Priority 2: High (Users lookup, Dashboard risks, Financials & Suitability) ──

-- 7. USERS (used in OUTER APPLY & EXISTS on FarmerID and email routing on RoleID)
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_USERS_FarmerID_Active'
    AND object_id = OBJECT_ID('dbo.USERS')
)
CREATE NONCLUSTERED INDEX IX_USERS_FarmerID_Active
  ON dbo.USERS (FarmerID, IsActive)
  INCLUDE (Phone, RoleID, Username);
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_USERS_RoleID_Active'
    AND object_id = OBJECT_ID('dbo.USERS')
)
CREATE NONCLUSTERED INDEX IX_USERS_RoleID_Active
  ON dbo.USERS (RoleID, IsActive)
  INCLUDE (Username, FullName, Email, ReceiveEmailAlerts, EmailUrgentOnly, AssignedZones);
GO

-- 8. Filtered risk indexes for Dashboard problems-summary
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_PLOT_DISEASE_HasDisease_PlotID'
    AND object_id = OBJECT_ID('dbo.PLOT_DISEASE_ASSESSMENTS')
)
CREATE NONCLUSTERED INDEX IX_PLOT_DISEASE_HasDisease_PlotID
  ON dbo.PLOT_DISEASE_ASSESSMENTS (PlotID)
  WHERE HasDisease = 1;
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_PLOT_PEST_HasPest_PlotID'
    AND object_id = OBJECT_ID('dbo.PLOT_PEST_ASSESSMENTS')
)
CREATE NONCLUSTERED INDEX IX_PLOT_PEST_HasPest_PlotID
  ON dbo.PLOT_PEST_ASSESSMENTS (PlotID)
  WHERE HasPest = 1;
GO

-- 9. PLOT_FINANCIALS (covers /reports/financials-by-zone & farmer overview)
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_PLOT_FINANCIALS_PlotID_Covering'
    AND object_id = OBJECT_ID('dbo.PLOT_FINANCIALS')
)
CREATE NONCLUSTERED INDEX IX_PLOT_FINANCIALS_PlotID_Covering
  ON dbo.PLOT_FINANCIALS (PlotID, FinanceID DESC)
  INCLUDE (SubsidyApproved, RentApproved, ChemFertCost, OrgFertCost, PesticideCost, DolomiteCost, EquipmentCost);
GO

-- 10. SOIL_TESTS, SUITABILITY_ASSESSMENTS & YIELD_PREDICTIONS
IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_SOIL_TESTS_PlotID_CreatedAt'
    AND object_id = OBJECT_ID('dbo.SOIL_TESTS')
)
CREATE NONCLUSTERED INDEX IX_SOIL_TESTS_PlotID_CreatedAt
  ON dbo.SOIL_TESTS (PlotID, CreatedAt DESC, SoilTestID DESC)
  INCLUDE (PH, OM, NitrogenN, PhosphorusP, PotassiumK, Source);
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_SUITABILITY_PlotID_Latest_Covering'
    AND object_id = OBJECT_ID('dbo.SUITABILITY_ASSESSMENTS')
)
CREATE NONCLUSTERED INDEX IX_SUITABILITY_PlotID_Latest_Covering
  ON dbo.SUITABILITY_ASSESSMENTS (PlotID, AssessmentDate DESC, AssessmentID DESC)
  INCLUDE (SuitabilityLevel, TotalScore, CreatedAt);
GO

IF NOT EXISTS (
  SELECT 1 FROM sys.indexes
  WHERE name = 'IX_YIELD_PREDICTIONS_AssessmentID'
    AND object_id = OBJECT_ID('dbo.YIELD_PREDICTIONS')
)
CREATE NONCLUSTERED INDEX IX_YIELD_PREDICTIONS_AssessmentID
  ON dbo.YIELD_PREDICTIONS (SuitabilityAssessmentID, PredictionID DESC)
  INCLUDE (PredictedYieldPerRai, PredictedTons);
GO
