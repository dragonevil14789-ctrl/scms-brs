let schemaPromise = null;

function ensureRequisitionSchema(pool) {
  if (!schemaPromise) {
    schemaPromise = pool.request().query(`
    IF COL_LENGTH('dbo.USERS', 'ReceiveEmailAlerts') IS NULL
      ALTER TABLE dbo.USERS ADD ReceiveEmailAlerts BIT NOT NULL CONSTRAINT DF_USERS_ReceiveEmailAlerts DEFAULT 1;

    IF COL_LENGTH('dbo.USERS', 'EmailUrgentOnly') IS NULL
      ALTER TABLE dbo.USERS ADD EmailUrgentOnly BIT NOT NULL CONSTRAINT DF_USERS_EmailUrgentOnly DEFAULT 0;

    IF COL_LENGTH('dbo.USERS', 'AssignedZones') IS NULL
      ALTER TABLE dbo.USERS ADD AssignedZones NVARCHAR(255) NULL;

    IF OBJECT_ID('dbo.MATERIAL_REQUISITIONS', 'U') IS NULL
    CREATE TABLE dbo.MATERIAL_REQUISITIONS (
      RequisitionID INT IDENTITY(1,1) PRIMARY KEY,
      AssessmentID INT NULL,
      PlotID INT NOT NULL,
      FarmerID INT NOT NULL,
      ZoneCode NVARCHAR(20) NULL,
      Subdistrict NVARCHAR(100) NULL,
      District NVARCHAR(100) NULL,
      ItemsJson NVARCHAR(MAX) NOT NULL,
      FarmerNote NVARCHAR(500) NULL,
      IsUrgent BIT NOT NULL DEFAULT 0,
      Status NVARCHAR(20) NOT NULL DEFAULT 'PENDING',
      AdminNote NVARCHAR(500) NULL,
      ReviewedByUserID INT NULL,
      ReviewedByName NVARCHAR(150) NULL,
      ReviewedAt DATETIME2(0) NULL,
      EmailDeliveryStatus NVARCHAR(50) NULL,
      EmailRecipientCount INT NOT NULL DEFAULT 0,
      PickedUpAt DATETIME2(0) NULL,
      PickedUpByUserID INT NULL,
      PickedUpByName NVARCHAR(150) NULL,
      TotalApprovedAmount DECIMAL(14,2) NOT NULL DEFAULT 0,
      CreatedAt DATETIME2(0) NOT NULL DEFAULT SYSUTCDATETIME(),
      UpdatedAt DATETIME2(0) NOT NULL DEFAULT SYSUTCDATETIME()
    );

    IF COL_LENGTH('dbo.MATERIAL_REQUISITIONS', 'PickedUpAt') IS NULL
      ALTER TABLE dbo.MATERIAL_REQUISITIONS ADD PickedUpAt DATETIME2(0) NULL;

    IF COL_LENGTH('dbo.MATERIAL_REQUISITIONS', 'PickedUpByUserID') IS NULL
      ALTER TABLE dbo.MATERIAL_REQUISITIONS ADD PickedUpByUserID INT NULL;

    IF COL_LENGTH('dbo.MATERIAL_REQUISITIONS', 'PickedUpByName') IS NULL
      ALTER TABLE dbo.MATERIAL_REQUISITIONS ADD PickedUpByName NVARCHAR(150) NULL;

    IF COL_LENGTH('dbo.MATERIAL_REQUISITIONS', 'TotalApprovedAmount') IS NULL
      ALTER TABLE dbo.MATERIAL_REQUISITIONS ADD TotalApprovedAmount DECIMAL(14,2) NOT NULL CONSTRAINT DF_REQ_TotalApprovedAmount DEFAULT 0;

    IF OBJECT_ID('dbo.STAFF_NOTIFICATIONS', 'U') IS NULL
    CREATE TABLE dbo.STAFF_NOTIFICATIONS (
      NotificationID INT IDENTITY(1,1) PRIMARY KEY,
      TargetUserID INT NULL,
      RequisitionID INT NULL,
      ZoneCode NVARCHAR(20) NULL,
      Title NVARCHAR(200) NOT NULL,
      Message NVARCHAR(500) NOT NULL,
      IsUrgent BIT NOT NULL DEFAULT 0,
      IsRead BIT NOT NULL DEFAULT 0,
      CreatedAt DATETIME2(0) NOT NULL DEFAULT SYSUTCDATETIME()
    );
  `).catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

function normalizeAssignedZones(raw) {
  if (raw === null || raw === undefined) return null;
  const list = Array.isArray(raw)
    ? raw
    : String(raw).split(',');
  const cleaned = [...new Set(list.map((z) => String(z || '').trim()).filter((z) => z && z.toUpperCase() !== 'ALL'))];
  return cleaned.length ? cleaned.join(',') : null;
}

function userMatchesZone(assignedZonesStr, plotZone) {
  const cleaned = normalizeAssignedZones(assignedZonesStr);
  if (!cleaned) return true; // NULL / empty = All zones
  if (!plotZone) return true;
  const target = String(plotZone).trim().toLowerCase();
  return cleaned
    .split(',')
    .map((z) => z.trim().toLowerCase())
    .includes(target);
}

module.exports = {
  ensureRequisitionSchema,
  normalizeAssignedZones,
  userMatchesZone,
};
