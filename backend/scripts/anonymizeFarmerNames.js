/**
 * anonymizeFarmerNames.js
 * PDPA Anonymization utility: replaces real farmer FullName values in
 * dbo.FARMERS (and synced FARMER accounts in dbo.USERS) with deterministic,
 * realistic fictional Thai names without changing QuotaCode, plots, yields,
 * or any other records.
 */
const { poolPromise } = require('../db');

const MALE_TITLES = ['นาย'];
const FEMALE_TITLES = ['นาง', 'นางสาว'];

const MALE_FIRST_NAMES = [
  'สมชาย', 'สมศักดิ์', 'สมพงษ์', 'สมเกียรติ', 'สมบัติ', 'สมนึก', 'สมหมาย', 'สมปอง',
  'ประเสริฐ', 'ประวิทย์', 'ประยุทธ์', 'ประจักษ์', 'ประพันธ์', 'ประสิทธิ์', 'ประสงค์', 'ประทีป',
  'วิชัย', 'วิชาญ', 'วิเชียร', 'วิโรจน์', 'วิวัฒน์', 'วิรัตน์', 'วิบูลย์', 'วิสุทธิ์',
  'สุรชัย', 'สุรพล', 'สุรศักดิ์', 'สุรเดช', 'สุรินทร์', 'สุพจน์', 'สุชาติ', 'สุวิทย์',
  'บุญมี', 'บุญช่วย', 'บุญส่ง', 'บุญธรรม', 'บุญเลิศ', 'บุญเรือง', 'บุญมา', 'บุญเกิด',
  'อำนาจ', 'อำนวย', 'อำพร', 'อนุชา', 'อนุรักษ์', 'อนันต์', 'อภิชาติ', 'อภิสิทธิ์',
  'ไพโรจน์', 'ไพศาล', 'ไพบูลย์', 'ไพรัช', 'ทวี', 'ทวีศักดิ์', 'ธวัชชัย', 'ธนพล',
  'กิตติ', 'กิตติศักดิ์', 'เกรียงไกร', 'เกียรติศักดิ์', 'ชาญชัย', 'ชัยวัฒน์', 'ชัยยศ', 'ชูชาติ',
  'ณรงค์', 'ณัฐพล', 'ณัฐวุฒิ', 'ดนัย', 'ดำรง', 'เดชา', 'ถาวร', 'ทรงพล',
  'นพดล', 'นรินทร์', 'นิคม', 'นิพนธ์', 'นิรันดร์', 'ปกรณ์', 'ปัญญา', 'ปราโมทย์',
  'พงษ์ศักดิ์', 'พรชัย', 'พิชัย', 'พิเชษฐ์', 'พิทักษ์', 'พีระ', 'ไพฑูรย์', 'มนัส',
  'มานะ', 'มานพ', 'มนตรี', 'เมธา', 'ยงยุทธ', 'ยุทธนา', 'รุ่งโรจน์', 'วรพล',
  'วัฒนา', 'วันชัย', 'วีระ', 'วีระชัย', 'ศิริชัย', 'ศักดิ์ชาย', 'สังวาลย์', 'สันติ',
  'สามารถ', 'สาธิต', 'สินชัย', 'เสถียร', 'เสนาะ', 'เสรี', 'อดิศักดิ์', 'อดุลย์',
];

const FEMALE_FIRST_NAMES = [
  'สมหญิง', 'สมใจ', 'สมศรี', 'สมพร', 'สมจิตร', 'สมหมาย', 'สมพิศ', 'สมถวิล',
  'มาลี', 'มาลัย', 'มานี', 'มณี', 'มณฑา', 'มัลลิกา', 'เมตตา', 'มยุรี',
  'วันดี', 'วันเพ็ญ', 'วรรณา', 'วรรณี', 'วาสนา', 'วิไล', 'วิลาวัณย์', 'วิภา',
  'สุภา', 'สุภาพร', 'สุภาวดี', 'สุนิสา', 'สุนีย์', 'สุมาลี', 'สุวรรณา', 'สุนันทา',
  'กัลยา', 'กานดา', 'กิ่งแก้ว', 'เกสร', 'ขวัญใจ', 'ขวัญเรือน', 'คำพอง', 'คำปุ่น',
  'จินตนา', 'จินดา', 'จุไรรัตน์', 'จำปี', 'จำปา', 'จันทร์เพ็ญ', 'ฉวีวรรณ', 'ชบา',
  'ชุลีพร', 'ดวงใจ', 'ดวงเดือน', 'ดารา', 'ดารณี', 'เตือนใจ', 'ทองดี', 'ทองใบ',
  'ทองคำ', 'ทัศนีย์', 'ธิดา', 'นงลักษณ์', 'นงนุช', 'นภาพร', 'นภา', 'นฤมล',
  'นิตยา', 'นิภา', 'นิรมล', 'บังอร', 'บุญเรือน', 'บุญล้อม', 'บัวผัน', 'บัวลอย',
  'ประไพ', 'ประนอม', 'ประคอง', 'ปรียา', 'ปราณี', 'ปัทมา', 'ผกา', 'ผ่องศรี',
  'พรทิพย์', 'พรรณี', 'พัชรี', 'พิมพา', 'พิมพ์ใจ', 'เพ็ญศรี', 'เพ็ญแข', 'ไพเราะ',
  'รัตนา', 'รัชนี', 'รุ่งนภา', 'รุ่งทิพย์', 'ละมัย', 'ละออง', 'ลำดวน', 'ลำไย',
  'ศิริพร', 'ศิริวรรณ', 'สายฝน', 'สายใจ', 'สายทอง', 'สาลี่', 'สำราญ', 'เสาวลักษณ์',
  'อรทัย', 'อรุณี', 'อัญชลี', 'อัมพร', 'อาภรณ์', 'อารี', 'อุบล', 'อุไร',
];

const FICTIONAL_SURNAMES = [
  'ไร่ทอง', 'ไร่เงิน', 'ไร่งาม', 'ไร่เขียว', 'ไร่สมบูรณ์', 'ไร่เจริญ', 'ไร่มั่งมี', 'ไร่สุข',
  'ทุ่งทอง', 'ทุ่งงาม', 'ทุ่งกว้าง', 'ทุ่งเจริญ', 'ทุ่งสว่าง', 'ทุ่งรุ่งเรือง', 'ทุ่งอุดม', 'ทุ่งไพศาล',
  'ดินดี', 'ดินทอง', 'ดินงาม', 'ดินสมบูรณ์', 'ดินเจริญ', 'ดินชุ่ม', 'ดินรวย', 'ดินอุดม',
  'พูนผล', 'พูนสุข', 'พูนทรัพย์', 'พูนทวี', 'พูนเจริญ', 'พูนสิน', 'พูนสวัสดิ์', 'พูนเพิ่ม',
  'สุขเจริญ', 'สุขสมบูรณ์', 'สุขสวัสดิ์', 'สุขใจ', 'สุขสันต์', 'สุขเกษม', 'สุขสำราญ', 'สุขทวี',
  'รุ่งเรือง', 'รุ่งโรจน์', 'รุ่งอรุณ', 'รุ่งทิวา', 'รุ่งสว่าง', 'รุ่งไพศาล', 'รุ่งวัฒนา', 'รุ่งทวี',
  'เจริญผล', 'เจริญสุข', 'เจริญทรัพย์', 'เจริญศรี', 'เจริญชัย', 'เจริญพงษ์', 'เจริญกิจ', 'เจริญรัตน์',
  'ทองคำดี', 'ทองสุข', 'ทองแท้', 'ทองใบงาม', 'ทองมี', 'ทองเจริญ', 'ทองทวี', 'ทองสว่าง',
  'ศรีสมบูรณ์', 'ศรีเจริญ', 'ศรีสุวรรณ', 'ศรีสวัสดิ์', 'ศรีวัฒนา', 'ศรีไพศาล', 'ศรีอุดม', 'ศรีมงคล',
  'อ้อยหวาน', 'อ้อยทอง', 'อ้อยงาม', 'อ้อยดี', 'ลำงาม', 'ลำทอง', 'กอใหญ่', 'กอทอง',
  'บ้านด่านดี', 'บ้านด่านงาม', 'โนนสูงดี', 'โนนงาม', 'หนองบัวดี', 'หนองยางงาม', 'โคกสูงดี', 'โคกงาม',
  'แสงทองดี', 'แสงสว่าง', 'แสงอรุณ', 'แสงจันทร์ดี', 'แสงชัย', 'แสงศรี', 'แสงวัฒนา', 'แสงอุดม',
  'มั่งมีศรี', 'มั่งคั่งดี', 'มีทรัพย์ดี', 'มีสุขดี', 'มีชัยดี', 'มีผลดี', 'มีบุญดี', 'มีศรีดี',
  'วงศ์ทองดี', 'วงศ์เจริญ', 'วงศ์สุวรรณ', 'วงศ์ไพศาล', 'วงศ์วัฒนา', 'วงศ์อุดม', 'วงศ์มงคล', 'วงศ์สว่าง',
  'ใจดีงาม', 'ใจซื่อดี', 'ใจมั่นดี', 'ใจเย็นดี', 'ใจสว่าง', 'ใจตรงดี', 'ใจเพชรดี', 'ใจทองดี',
  'นาทองดี', 'นางามดี', 'สวนทองดี', 'สวนงามดี', 'ป่าทองดี', 'คลองทองดี', 'ห้วยทองดี', 'ดอนทองดี',
];

function buildFakeThaiName(index, farmerId) {
  // Proper 32-bit avalanche hash (splitmix/murmur3 finalizer) for 50/50 gender & full surname spread
  let h = (Math.imul(Number(farmerId) + 1, 2654435761) ^ Math.imul(index + 7, 2246822519)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  h = h >>> 0;

  const isFemale = (h & 1) === 1;
  const title = isFemale
    ? FEMALE_TITLES[(h >>> 1) % FEMALE_TITLES.length]
    : MALE_TITLES[0];

  const firstPool = isFemale ? FEMALE_FIRST_NAMES : MALE_FIRST_NAMES;
  const firstName = firstPool[(h >>> 3) % firstPool.length];
  const surname = FICTIONAL_SURNAMES[(h >>> 11) % FICTIONAL_SURNAMES.length];

  return `${title}${firstName} ${surname}`;
}

async function main() {
  const pool = await poolPromise;

  const farmersRes = await pool.request().query(`
    SELECT FarmerID, QuotaCode, FullName
    FROM FARMERS
    ORDER BY FarmerID ASC
  `);

  const rows = farmersRes.recordset || [];
  console.log(`Found ${rows.length} farmers to anonymize...`);

  // Build updates in batches of 500 using a single temp table + JOIN UPDATE (super fast in SQL Server)
  const batchSize = 500;
  const mapping = rows.map((r, idx) => ({
    farmerId: Number(r.FarmerID),
    fakeName: buildFakeThaiName(idx, r.FarmerID),
  }));

  await pool.request().query(`
    IF OBJECT_ID('tempdb..#AnonNames') IS NOT NULL DROP TABLE #AnonNames;
    CREATE TABLE #AnonNames (FarmerID INT PRIMARY KEY, FakeName NVARCHAR(200) NOT NULL);
  `);

  // Wait: local temp table lives per connection; use a real transaction on one connection!
  const tx = pool.transaction();
  await tx.begin();
  try {
    await tx.request().query(`
      CREATE TABLE #AnonFarmerMap (
        FarmerID INT PRIMARY KEY,
        FakeName NVARCHAR(200) NOT NULL
      );
    `);

    for (let i = 0; i < mapping.length; i += batchSize) {
      const slice = mapping.slice(i, i + batchSize);
      const valuesSql = slice
        .map((m) => `(${m.farmerId}, N'${m.fakeName.replace(/'/g, "''")}')`)
        .join(',\n');
      await tx.request().query(`
        INSERT INTO #AnonFarmerMap (FarmerID, FakeName)
        VALUES ${valuesSql};
      `);
    }

    const updFarmers = await tx.request().query(`
      UPDATE f
      SET f.FullName = m.FakeName,
          f.UpdatedAt = SYSUTCDATETIME()
      FROM FARMERS f
      JOIN #AnonFarmerMap m ON m.FarmerID = f.FarmerID;
      SELECT @@ROWCOUNT AS updatedFarmers;
    `);

    const updUsers = await tx.request().query(`
      UPDATE u
      SET u.FullName = m.FakeName,
          u.UpdatedAt = SYSUTCDATETIME()
      FROM USERS u
      JOIN ROLES r ON r.RoleID = u.RoleID
      JOIN #AnonFarmerMap m ON m.FarmerID = u.FarmerID
      WHERE r.RoleCode = 'FARMER';
      SELECT @@ROWCOUNT AS updatedUsers;
    `);

    await tx.request().query(`
      IF OBJECT_ID('dbo.STAFF_NOTIFICATIONS', 'U') IS NOT NULL AND OBJECT_ID('dbo.MATERIAL_REQUISITIONS', 'U') IS NOT NULL
      UPDATE n
      SET n.Message = CONCAT(f.FullName, N' (โควตา ', COALESCE(f.QuotaCode, N'-'), N')')
      FROM STAFF_NOTIFICATIONS n
      JOIN MATERIAL_REQUISITIONS r ON r.RequisitionID = n.RequisitionID
      JOIN FARMERS f ON f.FarmerID = r.FarmerID;
    `);

    await tx.commit();

    console.log('✅ Anonymization complete!');
    console.log('   FARMERS updated:', updFarmers.recordset[0]?.updatedFarmers);
    console.log('   FARMER USERS synced:', updUsers.recordset[0]?.updatedUsers);

    const sampleRes = await pool.request().query(`
      SELECT TOP 10 FarmerID, QuotaCode, CitizenID, FullName
      FROM FARMERS
      ORDER BY CASE WHEN CitizenID IS NOT NULL THEN 0 ELSE 1 END, FarmerID ASC
    `);
    console.log('Sample anonymized farmers:', sampleRes.recordset);
  } catch (err) {
    await tx.rollback();
    throw err;
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ Anonymization failed:', err);
  process.exit(1);
});
