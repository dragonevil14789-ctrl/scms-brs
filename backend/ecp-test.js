/**
 * ecp-test.js — ทดสอบ SCMS-BRS แบบ Equivalence Class Partitioning (ECP)
 * วิธีใช้: วางไฟล์นี้ไว้ในโฟลเดอร์ backend แล้วรัน  node ecp-test.js
 *
 * - รันโค้ด backend จริงทุกบรรทัด (server.js, routes, middleware) ผ่าน HTTP จริง
 * - แทนเฉพาะฐานข้อมูลด้วยข้อมูลจำลองในหน่วยความจำ จึงไม่แตะ Azure SQL และไม่ส่งอีเมล
 * - ผลลัพธ์: แสดงบนจอ และบันทึกเป็น ecp-result.json
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const hits = [];
const Module = require('module');
const BACKEND = process.env.BACKEND_DIR || __dirname;
const req_ = Module.createRequire(path.join(BACKEND, 'server.js'));

// กันไม่ให้ค่าจริงใน .env ถูกใช้ (dotenv ไม่ทับค่าที่ตั้งไว้แล้ว)
Object.assign(process.env, {
  NODE_ENV: 'test', JWT_SECRET: 'ecp-test-secret-ecp-test-secret-0123456789',
  DB_CONNECTION_STRING: '', DB_TRUSTED_CONNECTION: 'false', DB_USER: 'mock', DB_PASSWORD: 'mock',
  DB_SERVER: 'mock', DB_DATABASE: 'mock', SCMS_PORT: '3999', CORS_ORIGINS: '',
  SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '', SMTP_PASSWORD: '', GMAIL_USER: '', GMAIL_APP_PASSWORD: '',
});
const bcrypt = req_('bcryptjs');
const jwt = req_('jsonwebtoken');

// ───────────── ฐานข้อมูลจำลอง ─────────────
const BR = 'บุรีรัมย์';
const h = (p) => bcrypt.hashSync(p, 10);
const ROLES = [[1, 'ADMIN'], [2, 'MANAGER'], [3, 'STAFF'], [4, 'FARMER']].map(([RoleID, RoleCode]) => ({ RoleID, RoleCode, RoleName: RoleCode }));
const CID1 = '1101700203451', CID2 = '3310100456789';
const FARMERS = [
  { FarmerID: 100, QuotaCode: 'Q001', FullName: 'นายทดสอบ หนึ่ง', CitizenID: CID1, ZoneCode: 'Z1' },
  { FarmerID: 200, QuotaCode: 'Q002', FullName: 'นางทดสอบ สอง', CitizenID: CID2, ZoneCode: 'Z2' }];
const USERS = [
  { UserID: 1, Username: 'admin01', PasswordHash: h('Admin@123'), FullName: 'ผู้ดูแล', RoleID: 1, IsActive: true, FarmerID: null },
  { UserID: 3, Username: 'staff01', PasswordHash: h('Staff@123'), FullName: 'เจ้าหน้าที่', RoleID: 3, IsActive: true, FarmerID: null },
  { UserID: 4, Username: CID1, PasswordHash: h(CID1.slice(-5)), FullName: 'นายทดสอบ หนึ่ง', RoleID: 4, IsActive: true, FarmerID: 100 },
  { UserID: 5, Username: 'staff02', PasswordHash: h('Staff@123'), FullName: 'ปิดใช้งาน', RoleID: 3, IsActive: false, FarmerID: null }];
const PLOTS = [
  ...[10, 11, 12, 13, 14].map((PlotID) => ({ PlotID, PlotCode: 'H' + PlotID, FarmerID: 100, AreaRai: 10, Province: BR })), // แปลงที่มีประวัติผลผลิต
  { PlotID: 1, PlotCode: 'P001', FarmerID: 100, AreaRai: 10, Province: BR },
  { PlotID: 2, PlotCode: 'P002', FarmerID: 200, AreaRai: 5, Province: BR },
  { PlotID: 3, PlotCode: 'P003', FarmerID: 100, AreaRai: 8, Province: 'สุรินทร์' }];
// เกณฑ์ดินอ่านจากไฟล์ criteria.js ของโปรเจกต์เอง (ค่าเดียวกับ 08_CreateSuitabilityRules.sql)
const { NUMERIC, CATEGORICAL } = req_('./utils/soil/criteria');
const SCORE = { S1: 100, S2: 75, S3: 50, N: 25 };
const RULES = [];
for (const [Factor, s] of Object.entries(NUMERIC)) for (const [Level, [MinValue, MaxValue]] of Object.entries(s.ranges))
  RULES.push({ Factor, Operator: 'BETWEEN', MinValue, MaxValue, CategoricalValue: null, Score: SCORE[Level], Level, Recommendation: null, Priority: 1 });
for (const [Factor, s] of Object.entries(CATEGORICAL)) for (const [k, o] of Object.entries(s.options))
  RULES.push({ Factor, Operator: 'EQ', MinValue: null, MaxValue: null, CategoricalValue: k, Score: SCORE[o.class], Level: o.class, Recommendation: null, Priority: 1 });

const REQS = [[1, 100, 'PENDING'], [2, 100, 'APPROVED'], [3, 100, 'REJECTED'], [4, 200, 'PENDING']]
  .map(([RequisitionID, FarmerID, Status]) => ({ RequisitionID, FarmerID, Status, ItemsJson: '[{"name":"ปุ๋ย","qty":"2"}]' }));
const CULTS = [{ CultivationID: 1, PlotID: 1 }, { CultivationID: 2, PlotID: 2 }, { CultivationID: 3, PlotID: 3 }];
const LEVEL = { 11: 'S1', 12: 'S2', 13: 'S3', 14: 'N' };
const MASTER = { SUGARCANE_TYPES: [1, 2, 3], SUGARCANE_VARIETIES: [1], PLANT_DISEASES: [1], PESTS: [1] };
let perfMode = false, nextId = 1000, lastSchedule = null, seen = [], added = [], scenario = null;
const used = (f) => seen.some((q) => f(q.p, q.sql));

// กฎของตาราง (ชนิดข้อมูล, NOT NULL, CHECK) อ่านจากไฟล์ SQL ของโปรเจกต์เอง
const SQL_DIR = path.join(BACKEND, '..', 'database', 'sql');
const TABLES = {}, CHECKS = {};
for (const m of fs.readFileSync(path.join(SQL_DIR, '02_CreateTables.sql'), 'utf8').replace(/--.*$/gm, '').matchAll(/CREATE TABLE dbo\.(\w+) \(([\s\S]*?)\n\);/g)) {
  TABLES[m[1]] = {};
  for (const c of m[2].matchAll(/^\s+(\w+)\s+(INT|BIT|DATE|DATETIME2|NVARCHAR|DECIMAL)(?:\((\w+)(?:,(\d+))?\))?(.*)$/gm))
    TABLES[m[1]][c[1]] = { type: c[2], a: c[3], b: c[4], required: /NOT NULL/.test(c[5]) };
}
for (const m of fs.readFileSync(path.join(SQL_DIR, '03_CreateConstraints.sql'), 'utf8').matchAll(/ALTER TABLE dbo\.(\w+) ADD CONSTRAINT \w+\s+CHECK \((\w+)\s+IS NULL OR \2\s+(?:BETWEEN ([\d.]+) AND ([\d.]+)|>= ([\d.]+))\)/g))
  ((CHECKS[m[1]] ??= {})[m[2]] = [Number(m[3] ?? m[5]), m[4] === undefined ? Infinity : Number(m[4])]);
const sqlError = (number) => Object.assign(new Error('SQL error ' + number), { name: 'RequestError', number });
// เลขข้อผิดพลาดตาม SQL Server: 515 ค่าว่าง, 245/8114/241 แปลงชนิดไม่ได้, 8115 เกินขนาด, 2628 ยาวเกิน, 547 ผิด CHECK/FK, 2601 ซ้ำ
function enforce(table, pairs, p) {
  for (const [col, param] of pairs) {
    const t = TABLES[table]?.[col]; const v = p[param];
    if (!t) continue;
    if (v === null || v === undefined) { if (t.required) throw sqlError(515); continue; }
    if (t.type === 'INT' || t.type === 'DECIMAL') {
      const x = Number(v);
      if (Number.isNaN(x)) throw sqlError(t.type === 'INT' ? 245 : 8114);
      if (t.type === 'DECIMAL' && Math.abs(x) >= 10 ** (t.a - t.b)) throw sqlError(8115);
      const c = CHECKS[table]?.[col]; if (c && (x < c[0] || x > c[1])) throw sqlError(547);
    }
    if (t.type === 'DATE' && !(/^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v)))) throw sqlError(241);
    if (t.type === 'NVARCHAR' && String(v).length > Number(t.a)) throw sqlError(2628);
  }
  const fk = { DiseaseID: 'PLANT_DISEASES', PestID: 'PESTS', SugarcaneTypeID: 'SUGARCANE_TYPES', VarietyID: 'SUGARCANE_VARIETIES' };
  for (const [col, param] of pairs) if (fk[col] && p[param] != null && !MASTER[fk[col]].includes(Number(p[param]))) throw sqlError(547);
}
function applyRules(s, p) {
  const ins = s.match(/INSERT INTO (?:dbo\.)?(\w+) \(([^)]*)\).*?VALUES \((.*)\)/);
  if (ins) enforce(ins[1], ins[2].split(',').map((c, i) => [c.trim(), (ins[3].split(',')[i] || '').trim()]).filter((x) => /^@\w+$/.test(x[1])).map(([c, v]) => [c, v.slice(1)]), p);
  const upd = s.match(/^UPDATE (?:dbo\.)?(\w+) SET (.*) WHERE/);
  if (upd) enforce(upd[1], [...upd[2].matchAll(/(\w+) = (?:COALESCE\()?@(\w+)(,)?/g)].filter((m) => !(p[m[2]] == null)).map((m) => [m[1], m[2]]), p);
}
const intOr245 = (v) => { if (Number.isNaN(Number(v))) throw sqlError(245); return Number(v); };
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const joinUser = (u) => { const r = ROLES.find((x) => x.RoleID === u.RoleID); const f = FARMERS.find((x) => x.FarmerID === u.FarmerID) || {}; return { ...u, ...r, QuotaCode: f.QuotaCode ?? null, CitizenID: f.CitizenID ?? null }; };
function answer(q, p) {
  const s = q.replace(/\s+/g, ' ').trim();
  const has = (re) => re.test(s);
  for (const v of Object.values(p)) if (typeof v === 'number' && Number.isNaN(v)) throw Object.assign(new Error('Invalid number'), { name: 'RequestError', code: 'EPARAM' });
  seen.push({ sql: s, p });
  if (scenario) { const r = scenario(s, p); if (r) return r; }
  applyRules(s, p);
  const plotOf = (id) => PLOTS.find((x) => x.PlotID === Number(id));
  if (has(/^INSERT INTO FARMERS/)) {
    const cid = p.citizenId, quota = p.quota ?? p.quotaCode;
    if (!perfMode && [...FARMERS, ...added].some((f) => (cid && f.CitizenID === cid) || f.QuotaCode === quota)) throw sqlError(2601);
    const f = { FarmerID: ++nextId, QuotaCode: quota, CitizenID: cid, FullName: p.name ?? p.fullName }; added.push(f); return [f];
  }
  if (has(/^INSERT INTO CULTIVATIONS .*OUTPUT/)) return [{ CultivationID: ++nextId }];
  if (has(/^INSERT INTO YIELD_PREDICTIONS/)) return [{ PredictionID: ++nextId }];
  if (has(/^INSERT INTO SUGARCANE_VARIETIES/)) return [{ NewID: 1 }];
  if (has(/^INSERT INTO (SOIL_TESTS|SOIL_MANAGEMENT|FERTILIZER_APPLICATIONS|PLOT_DISEASE_ASSESSMENTS|PLOT_PEST_ASSESSMENTS|PLOT_FINANCIALS|CROP_LOSSES) .*OUTPUT/)) return [{ ...p }];
  if (has(/^(UPDATE|DELETE)/)) return [];
  if (has(/^SELECT 1 FROM FARM_PLOTS/)) return PLOTS.filter((x) => x.PlotID === intOr245(p.plot_id) && x.Province === p.buriram);
  if (has(/^SELECT 1 FROM FERTILIZERS/)) return intOr245(p.fid) === 1 ? [{}] : [];
  if (has(/^SELECT 1 FROM CULTIVATIONS/)) return CULTS.filter((c) => c.CultivationID === p.id);
  if (has(/WHERE c\.CultivationID = @cultivation_id/)) return CULTS.filter((c) => c.CultivationID === p.cultivation_id);
  if (has(/^SELECT CultivationID FROM CULTIVATIONS/)) return [];
  if (has(/FROM FARMERS WHERE FarmerID = @farmerId/)) return FARMERS.filter((f) => f.FarmerID === p.farmerId);
  if (has(/FROM FARMERS f WHERE FarmerID = @farmer_id/)) return FARMERS.filter((f) => f.FarmerID === p.farmer_id);
  if (has(/FROM FARMERS f WHERE \(QuotaCode = @quota_code/)) return FARMERS.filter((f) => [p.quota_code, p.padded_code].includes(f.QuotaCode) || f.CitizenID === p.citizen_id);
  if (has(/FROM FARMERS WHERE QuotaCode = @rawQuota/)) return FARMERS.filter((f) => f.QuotaCode === p.rawQuota);
  if (has(/FROM FARMERS WHERE CitizenID = @citizenId AND FarmerID <>/)) return FARMERS.filter((f) => f.CitizenID === p.citizenId && f.FarmerID !== p.farmerId);
  if (has(/FROM FARMERS WHERE CitizenID = @cid AND QuotaCode <>/)) return FARMERS.filter((f) => f.CitizenID === p.cid && f.QuotaCode !== p.quota);
  if (has(/^SELECT FarmerID, QuotaCode FROM FARMERS$/)) return [...FARMERS, ...added];
  if (has(/FROM FARM_PLOTS p JOIN FARMERS f ON f\.FarmerID = p\.FarmerID WHERE p\.PlotID = @plot_id/)) return PLOTS.filter((x) => x.PlotID === p.plot_id);
  if (has(/ActualTons FROM YIELD_HISTORY WHERE PlotID/)) return p.plot_id >= 10 ? [{ SeasonYear: '2567', ActualTons: 90 }, { SeasonYear: '2566', ActualTons: 110 }] : [];
  if (has(/SuitabilityLevel FROM SUITABILITY_ASSESSMENTS WHERE PlotID/)) return LEVEL[p.plot_id] ? [{ AssessmentID: 1, SuitabilityLevel: LEVEL[p.plot_id] }] : [];
  if (has(/FROM SUITABILITY_ASSESSMENTS sa JOIN FARM_PLOTS p ON p\.PlotID = sa\.PlotID WHERE sa\.AssessmentID = @id/)) return p.id <= 2 ? [{ AssessmentID: p.id, FarmerID: p.id * 100 }] : [];
  if (has(/FROM MATERIAL_REQUISITIONS WHERE RequisitionID/)) return REQS.filter((r) => r.RequisitionID === p.id);
  if (has(/^SELECT UserID, Username, FullName, Email/)) return USERS.filter((u) => u.UserID === p.id);
  if (has(/^SELECT COUNT\(\*\) AS cnt FROM USERS/)) return [{ cnt: 1 }];
  if (has(/^SELECT AssignedZones FROM USERS/)) return [{ AssignedZones: null }];
  if (has(/^SELECT VarietyID, VarietyName FROM SUGARCANE_VARIETIES/)) return [{ VarietyID: 1, VarietyName: 'CSB08-108' }];
  if (has(/^SELECT PlotID FROM FARM_PLOTS WHERE PlotCode/)) return PLOTS.filter((x) => eq(x.PlotCode, p.plotCode));
  if (has(/^SELECT RoleID, RoleCode, RoleName FROM ROLES ORDER/)) return ROLES;
  if (has(/^IF (COL_LENGTH|NOT EXISTS|OBJECT_ID)/)) return [];
  if (has(/FROM sys\.columns/)) return [{ name: 'PhoneNumber' }];
  if (has(/^INSERT INTO USERS/)) return [{ UserID: ++nextId }];
  if (has(/^INSERT INTO FARMERS/)) return [{ FarmerID: ++nextId }];
  if (has(/^INSERT INTO FARM_PLOTS/)) return [{ NewPlotID: ++nextId }];
  if (has(/^INSERT INTO SUITABILITY_ASSESSMENTS/)) return [{ AssessmentID: ++nextId }];
  if (has(/^INSERT INTO MATERIAL_REQUISITIONS/)) return [{ RequisitionID: ++nextId }];
  if (has(/^INSERT INTO (CULTIVATIONS|SOIL_TESTS|RECOMMENDATIONS|STAFF_NOTIFICATIONS)/)) return [];
  if (has(/^UPDATE MATERIAL_REQUISITIONS/)) return [];
  if (has(/FROM ROLES WHERE RoleCode = 'FARMER'/)) return [ROLES[3]];
  if (has(/FROM ROLES WHERE RoleID/)) return ROLES.filter((r) => r.RoleID === intOr245(p.roleId));
  if (has(/FROM SUITABILITY_RULES/)) return RULES;
  if (has(/FROM SUGARCANE_VARIETIES/)) return [{ VarietyID: 1 }];
  if (has(/FROM FARMERS WHERE QuotaCode/)) return FARMERS.filter((f) => eq(f.QuotaCode, p.quota));
  if (has(/FROM FARMERS WHERE CitizenID/)) return FARMERS.filter((f) => f.CitizenID === (p.cid ?? p.citizenId));
  if (has(/FROM FARM_PLOTS WHERE PlotCode/)) return PLOTS.filter((x) => eq(x.PlotCode, p.plotCode));
  if (has(/^SELECT p\.PlotID, p\.PlotCode/)) return PLOTS.filter((x) => x.PlotID === p.plotId && x.Province === p.buriram).map((x) => ({ ...FARMERS.find((f) => f.FarmerID === x.FarmerID), ...x, FarmerName: 'ทดสอบ' }));
  if (has(/^SELECT .*FROM FARM_PLOTS WHERE PlotID = @plot_id/)) return PLOTS.filter((x) => x.PlotID === p.plot_id && (!p.buriram || x.Province === p.buriram));
  if (has(/FROM YIELD_HISTORY/) || has(/FROM CULTIVATIONS WHERE PlotID/)) return [];
  if (has(/FROM SUITABILITY_ASSESSMENTS WHERE AssessmentID/)) return p.aid === 50 && p.plotId === 1 ? [{ SuitabilityLevel: 'S2', TotalScore: 80 }] : [];
  if (has(/FROM SUITABILITY_ASSESSMENTS WHERE PlotID/)) return [];
  if (has(/FROM MATERIAL_REQUISITIONS WHERE RequisitionID/)) return p.id === 1 ? [{ RequisitionID: 1, ItemsJson: '[{"name":"ปุ๋ย","qty":"2"}]' }] : [];
  if (has(/^SELECT FullName, Username FROM USERS/)) return USERS.filter((u) => u.UserID === p.uid);
  if (has(/^SELECT UserID, FarmerID FROM USERS/) || has(/^SELECT .*FROM USERS WHERE FarmerID/)) return [];
  if (has(/^SELECT UserID FROM USERS WHERE Username/)) return USERS.filter((u) => eq(u.Username, p.username));
  if (has(/FROM USERS u JOIN ROLES r/)) {
    const all = USERS.map(joinUser);
    if (has(/u\.Username = @username/)) return all.filter((u) => eq(u.Username, p.username));
    if (has(/u\.UserID = @id/)) return p.id > 1000 ? [{ UserID: p.id }] : all.filter((u) => u.UserID === p.id);
    return all.filter((u) => u.RoleCode !== 'FARMER' && u.IsActive);
  }
  if (has(/OFFSET @offset ROWS/) || has(/COUNT\(.*FROM FARM_PLOTS p/)) { lastSchedule = { sql: s, p }; return [{ total: 0, TotalCount: 0 }].slice(has(/OFFSET/) ? 1 : 0); }
  if (has(/^(;WITH|SELECT)/)) return has(/^SELECT (COUNT|SUM)/) ? [{ cnt: 0 }] : []; // คำสั่งสรุป/แสดงรายการ: ตรวจเฉพาะตัวกรองที่ส่งเข้า SQL
  throw new Error('ฐานข้อมูลจำลองไม่รู้จักคำสั่งนี้: ' + s.slice(0, 160));
}
class Request { constructor(tx) { this.p = {}; this.tx = tx; } input(n, a, b) { this.p[n] = b === undefined ? a : b; return this; } async query(q) { const recordset = /IMPORT_LOGS/.test(q) && !/^\s*IF/.test(q) ? [] : answer(q, this.p); if (this.tx?.log && seen.length) this.tx.log.push(seen[seen.length - 1]); return { recordset, recordsets: [recordset], rowsAffected: [1] }; } }
class ConnectionPool { on() {} async connect() { this.connected = true; return this; } async close() {} request() { return new Request(); } }
class Transaction { async begin() { this.log = []; } async commit() {} async rollback() { seen = seen.filter((q) => !this.log.includes(q)); } } // rollback = ลบสิ่งที่บันทึกใน transaction นั้นออก
const fake = { ConnectionPool, Request, Transaction };
const origLoad = Module._load;
Module._load = function (id, ...r) { return id === 'mssql' || id === 'mssql/msnodesqlv8' ? fake : origLoad.call(this, id, ...r); };

// ───────────── บริการดาวเทียม/อากาศจำลอง (ไม่ออกอินเทอร์เน็ต) ─────────────
let weatherUp = false;
global.fetch = async (url) => {
  if (weatherUp && String(url).includes('open-meteo')) {
    const one = { latitude: 15.1, longitude: 103.1, current: { time: '2026-12-24T10:00', temperature_2m: 27, relative_humidity_2m: 60, precipitation: 0, soil_moisture_0_to_1cm: 0.2, soil_moisture_1_to_3cm: 0.2, soil_moisture_3_to_9cm: 0.2 }, hourly: { time: ['2026-12-24T10:00'], soil_moisture_3_to_9cm: [0.2], soil_moisture_0_to_1cm: [0.2], soil_moisture_1_to_3cm: [0.2], temperature_2m: [27] } };
    return new Response(JSON.stringify(one), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('{}', { status: 404 });
};

// ───────────── ตัวช่วยยิง HTTP (สลับ IP ภายในเครื่องเพื่อไม่ชน rate limit) ─────────────
let ip = 2;
const nextIp = () => { ip += 1; return `127.0.${Math.floor(ip / 250)}.${(ip % 250) + 2}`; };
function call(method, url, { body, token, from = nextIp() } = {}) {
  hits.push(method + ' ' + url.split('?')[0]);
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const t0 = process.hrtime.bigint();
    const r = http.request({ host: '127.0.0.1', port: 3999, path: '/api' + url, method, localAddress: from, agent: false,
      headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) } }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (c) => (b += c));
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch { /* ไม่ใช่ JSON */ } resolve({ status: res.statusCode, body: j, type: res.headers['content-type'], text: b, ms: Number(process.hrtime.bigint() - t0) / 1e6 }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
const sign = (c, o = { expiresIn: '1h' }) => jwt.sign(c, process.env.JWT_SECRET, o);
const T = {
  ADMIN: sign({ userId: 1, username: 'admin01', roleCode: 'ADMIN', farmerId: null }),
  MANAGER: sign({ userId: 2, username: 'mgr01', roleCode: 'MANAGER', farmerId: null }),
  STAFF: sign({ userId: 3, username: 'staff01', roleCode: 'STAFF', farmerId: null }),
  FARMER: sign({ userId: 4, username: CID1, roleCode: 'FARMER', farmerId: 100 }),
};

// ───────────── เทสเคส ─────────────
const cases = [];
let mod = '', pre = ''; const counter = {};
const M = (code, name) => { pre = code; mod = name; };
// kind: V = ชั้นที่ถูกต้อง, I = ชั้นที่ไม่ถูกต้อง
const C = (kind, field, cls, input, expect, run, check) => cases.push({ id: `${pre}-${String(counter[pre] = (counter[pre] || 0) + 1).padStart(2, '0')}`, module: mod, kind, field, cls, input, expect, run, check });

M('LG', 'เข้าสู่ระบบ');
const login = (username, password, portal, from) => () => call('POST', '/auth/login', { body: { username, password, portal }, from });
C('V', 'บัญชี', 'เจ้าหน้าที่ รหัสถูก', 'staff01 / รหัสถูก', 200, login('staff01', 'Staff@123', 'staff'), (b) => !!b.token);
C('V', 'บัญชี', 'เกษตรกร เลขบัตร 13 หลัก', 'เลขบัตร / 5 ตัวท้าย', 200, login(CID1, CID1.slice(-5), 'farmer'), (b) => b.user.role === 'FARMER');
C('V', 'บัญชี', 'เลขบัตรมีขีดคั่น', '1-1017-00203-45-1', 200, login('1-1017-00203-45-1', CID1.slice(-5), 'farmer'));
C('I', 'ชื่อผู้ใช้', 'ค่าว่าง', '(ว่าง)', 400, login('', 'Staff@123'));
C('I', 'ชื่อผู้ใช้', 'ไม่มีในระบบ', 'nobody', 401, login('nobody', 'Staff@123'));
C('I', 'รหัสผ่าน', 'ค่าว่าง', '(ว่าง)', 400, login('staff01', ''));
C('I', 'รหัสผ่าน', 'รหัสผิด', 'wrong', 401, login('staff01', 'wrong'));
C('I', 'บัญชี', 'ถูกปิดใช้งาน', 'staff02', 401, login('staff02', 'Staff@123'));
C('I', 'พอร์ทัล', 'เกษตรกรเข้าพอร์ทัลเจ้าหน้าที่', 'portal=staff', 403, login(CID1, CID1.slice(-5), 'staff'));
C('I', 'พอร์ทัล', 'เจ้าหน้าที่เข้าพอร์ทัลเกษตรกร', 'portal=farmer', 403, login('staff01', 'Staff@123', 'farmer'));
C('I', 'จำนวนครั้ง', 'เกิน 20 ครั้งใน 15 นาที', 'ครั้งที่ 21', 429, async () => { for (let i = 0; i < 20; i++) await login('', '', '', '127.9.9.9')(); return login('staff01', 'Staff@123', 'staff', '127.9.9.9')(); });

M('AU', 'สิทธิ์การใช้งาน');
C('V', 'โทเคน', 'โทเคน ADMIN ถูกต้อง', 'ADMIN', 200, () => call('GET', '/users', { token: T.ADMIN }));
C('I', 'โทเคน', 'ไม่ส่งโทเคน', '(ไม่มี)', 401, () => call('GET', '/users'));
C('I', 'โทเคน', 'ลายเซ็นไม่ถูกต้อง', 'โทเคนปลอม', 401, () => call('GET', '/users', { token: jwt.sign({ roleCode: 'ADMIN' }, 'other-secret') }));
C('I', 'โทเคน', 'หมดอายุ', 'หมดอายุแล้ว 1 ชม.', 401, () => call('GET', '/users', { token: sign({ roleCode: 'ADMIN' }, { expiresIn: '-1h' }) }));
C('I', 'บทบาท', 'STAFF เข้าหน้าจัดการผู้ใช้', 'STAFF', 403, () => call('GET', '/users', { token: T.STAFF }));
C('I', 'บทบาท', 'FARMER เข้าหน้าจัดการผู้ใช้', 'FARMER', 403, () => call('GET', '/users', { token: T.FARMER }));

M('RG', 'ลงทะเบียนเกษตรกร');
const plot = (o) => ({ plotCode: 'NEW-1', areaRai: 12.5, plantingDate: '2026-11-15', ...o });
const reg = (o = {}, token = T.STAFF) => () => call('POST', '/import/manual-register', { token, body: { prefix: 'นาย', firstName: 'สมชาย', lastName: 'ใจดี', citizenId: '1310100123452', phone: '0812345678', quotaCode: 'Q900', plots: [plot()], ...o } });
C('V', 'ข้อมูลรวม', 'ครบถ้วน 1 แปลง', 'ข้อมูลถูกต้องทุกช่อง', 201, reg(), (b) => b.plotIds.length === 1);
C('V', 'จำนวนแปลง', 'หลายแปลง', '3 แปลง', 201, reg({ plots: [plot(), plot({ plotCode: 'NEW-2' }), plot({ plotCode: 'NEW-3' })] }), (b) => b.plotIds.length === 3);
C('V', 'จำนวนแปลง', 'ไม่มีแปลง', '0 แปลง', 201, reg({ plots: [] }), (b) => b.plotIds.length === 0);
C('I', 'ชื่อ', 'ค่าว่าง', '(ว่าง)', 400, reg({ firstName: ' ' }));
C('I', 'นามสกุล', 'ค่าว่าง', '(ว่าง)', 400, reg({ lastName: '' }));
C('V', 'เลขบัตรประชาชน', '13 หลักมีขีดคั่น', '1-3101-00123-45-2', 201, reg({ citizenId: '1-3101-00123-45-2' }));
C('I', 'เลขบัตรประชาชน', 'น้อยกว่า 13 หลัก', '12 หลัก', 400, reg({ citizenId: '131010012345' }));
C('I', 'เลขบัตรประชาชน', 'มากกว่า 13 หลัก', '14 หลัก', 400, reg({ citizenId: '13101001234521' }));
C('I', 'เลขบัตรประชาชน', 'มีตัวอักษรปน', '1310100A123452', 400, reg({ citizenId: '1310100A123452' }));
C('I', 'เลขบัตรประชาชน', 'ซ้ำในระบบ', CID1, 409, reg({ citizenId: CID1 }));
C('V', 'เบอร์โทร', '9 หลัก ขึ้นต้น 0', '044123456', 201, reg({ phone: '044123456' }));
C('I', 'เบอร์โทร', 'น้อยกว่า 9 หลัก', '08123456', 400, reg({ phone: '08123456' }));
C('I', 'เบอร์โทร', 'มากกว่า 10 หลัก', '08123456789', 400, reg({ phone: '08123456789' }));
C('I', 'เบอร์โทร', 'ไม่ขึ้นต้นด้วย 0', '8123456789', 400, reg({ phone: '8123456789' }));
C('I', 'เบอร์โทร', 'มีตัวอักษรปน', '08A12345678', 400, reg({ phone: '08A12345678' }));
C('I', 'เลขโควตา', 'ค่าว่าง', '(ว่าง)', 400, reg({ quotaCode: '' }));
C('I', 'เลขโควตา', 'ซ้ำในระบบ', 'Q001', 409, reg({ quotaCode: 'Q001' }));
C('I', 'รหัสแปลง', 'ค่าว่าง', '(ว่าง)', 400, reg({ plots: [plot({ plotCode: '' })] }));
C('I', 'รหัสแปลง', 'ซ้ำกันในฟอร์ม', 'NEW-1, new-1', 400, reg({ plots: [plot(), plot({ plotCode: 'new-1' })] }));
C('I', 'รหัสแปลง', 'ซ้ำในระบบ', 'P001', 409, reg({ plots: [plot({ plotCode: 'P001' })] }));
C('I', 'พื้นที่ (ไร่)', 'เท่ากับ 0', '0', 400, reg({ plots: [plot({ areaRai: 0 })] }));
C('I', 'พื้นที่ (ไร่)', 'ติดลบ', '-5', 400, reg({ plots: [plot({ areaRai: -5 })] }));
C('I', 'พื้นที่ (ไร่)', 'ไม่ใช่ตัวเลข', 'abc', 400, reg({ plots: [plot({ areaRai: 'abc' })] }));
C('I', 'พื้นที่ (ไร่)', 'ตัวเลขปนตัวอักษร', '10abc', 400, reg({ plots: [plot({ areaRai: '10abc' })] }));
C('I', 'วันที่ปลูก', 'รูปแบบผิด', '31/12/2026', 400, reg({ plots: [plot({ plantingDate: '31/12/2026' })] }));
C('I', 'บทบาท', 'FARMER ลงทะเบียนเอง', 'FARMER', 403, reg({}, T.FARMER));

M('SU', 'ประเมินความเหมาะสมดิน');
const soil = (o = {}, token = T.STAFF) => () => call('POST', '/recommendation/calculate', { token, body: { ph_value: 6.5, organic_matter: 3, phosphorus: 30, potassium: 100, ...o } });
const cls = (c) => (b) => b.suitability_class === c;
C('V', 'pH', 'S1: 6.0–7.5', '6.5', '200 / S1', soil(), cls('S1'));
C('V', 'pH', 'S2: 5.5–5.9 หรือ 7.6–8.0', '5.7', '200 / S2', soil({ ph_value: 5.7 }), cls('S2'));
C('V', 'pH', 'S3: 4.5–5.4 หรือ 8.1–8.5', '5.0', '200 / S3', soil({ ph_value: 5 }), cls('S3'));
C('V', 'pH', 'N ฝั่งกรด: ต่ำกว่า 4.5', '4.0', '200 / N', soil({ ph_value: 4 }), cls('N'));
C('V', 'pH', 'N ฝั่งด่าง: สูงกว่า 8.5', '9.0', '200 / N', soil({ ph_value: 9 }), cls('N'));
C('I', 'pH', 'ต่ำกว่า 0', '-1', 400, soil({ ph_value: -1 }));
C('I', 'pH', 'สูงกว่า 14', '15', 400, soil({ ph_value: 15 }));
C('I', 'pH', 'ไม่ใช่ตัวเลข', 'abc', 400, soil({ ph_value: 'abc' }));
C('V', 'อินทรียวัตถุ (%)', 'S2: 1.5–2.4', '2.0', '200 / S2', soil({ organic_matter: 2 }), cls('S2'));
C('V', 'อินทรียวัตถุ (%)', 'S3: ต่ำกว่า 1.5', '1.0', '200 / S3', soil({ organic_matter: 1 }), cls('S3'));
C('I', 'อินทรียวัตถุ (%)', 'ติดลบ', '-1', 400, soil({ organic_matter: -1 }));
C('V', 'ฟอสฟอรัส (mg/kg)', 'S2: 15–24', '20', '200 / S2', soil({ phosphorus: 20 }), cls('S2'));
C('V', 'ฟอสฟอรัส (mg/kg)', 'S3: ต่ำกว่า 15', '10', '200 / S3', soil({ phosphorus: 10 }), cls('S3'));
C('I', 'ฟอสฟอรัส (mg/kg)', 'ติดลบ', '-1', 400, soil({ phosphorus: -1 }));
C('V', 'โพแทสเซียม (mg/kg)', 'S2: 60–89', '75', '200 / S2', soil({ potassium: 75 }), cls('S2'));
C('V', 'โพแทสเซียม (mg/kg)', 'S3: ต่ำกว่า 60', '40', '200 / S3', soil({ potassium: 40 }), cls('S3'));
C('I', 'โพแทสเซียม (mg/kg)', 'ติดลบ', '-1', 400, soil({ potassium: -1 }));
C('I', 'ค่าดินทั้งหมด', 'ไม่กรอกเลย', '(ว่างทุกช่อง)', 400, soil({ ph_value: null, organic_matter: null, phosphorus: null, potassium: null, plot_id: 1 }));
C('V', 'แปลง', 'เกษตรกรประเมินแปลงตนเอง', 'แปลง 1', '200 / S1', soil({ plot_id: 1 }, T.FARMER), cls('S1'));
C('I', 'แปลง', 'เกษตรกรประเมินแปลงผู้อื่น', 'แปลง 2', 403, soil({ plot_id: 2 }, T.FARMER));
C('I', 'แปลง', 'เกษตรกรไม่ระบุแปลง', '(ว่าง)', 400, soil({}, T.FARMER));
C('I', 'แปลง', 'รหัสไม่ใช่ตัวเลข', 'abc', 400, soil({ plot_id: 'abc' }));
C('I', 'แปลง', 'ไม่มีในระบบ', '9999', 404, soil({ plot_id: 9999 }));
C('I', 'แปลง', 'อยู่นอก จ.บุรีรัมย์', 'แปลง 3', 404, soil({ plot_id: 3 }));
C('I', 'จำนวนแปลง', 'เกิน 50 แปลง', '51 แปลง', 400, soil({ plot_ids: Array.from({ length: 51 }, (_, i) => i + 1) }));

M('HV', 'แผนเก็บเกี่ยว');
const hv = (q, token = T.STAFF) => () => { lastSchedule = null; return call('GET', '/harvesting/schedule' + q, { token }); };
C('V', 'การแบ่งหน้า', 'ไม่ระบุ (ใช้ค่าเริ่มต้น)', '(ไม่ระบุ)', '200 / หน้า 1, 25 แถว', hv(''), (b) => b.page === 1 && b.pageSize === 25);
C('V', 'จำนวนแถว', '10–100', '50', '200 / 50 แถว', hv('?pageSize=50'), (b) => b.pageSize === 50);
C('I', 'จำนวนแถว', 'น้อยกว่า 10', '5', '200 / ปรับเป็น 10', hv('?pageSize=5'), (b) => b.pageSize === 10);
C('I', 'จำนวนแถว', 'มากกว่า 100', '500', '200 / ปรับเป็น 100', hv('?pageSize=500'), (b) => b.pageSize === 100);
C('I', 'เลขหน้า', 'น้อยกว่า 1', '-1', '200 / ปรับเป็น 1', hv('?page=-1'), (b) => b.page === 1);
C('V', 'ช่วงวันที่', 'รูปแบบ ปปปป-ดด-วว', '2026-12-01', '200 / ใช้กรอง', hv('?dateFrom=2026-12-01'), () => lastSchedule.p.dateFrom === '2026-12-01');
C('I', 'ช่วงวันที่', 'รูปแบบผิด', '01/12/2026', '200 / ไม่นำมากรอง', hv('?dateFrom=01/12/2026'), () => lastSchedule.p.dateFrom === undefined);
C('V', 'สิทธิ์ข้อมูล', 'เกษตรกรเห็นเฉพาะแปลงตนเอง', 'FARMER', '200 / กรองตามเจ้าของ', hv('', T.FARMER), () => lastSchedule.p.ownFarmerId === 100);
C('I', 'โทเคน', 'ไม่ส่งโทเคน', '(ไม่มี)', 401, () => call('GET', '/harvesting/schedule'));

M('RQ', 'เบิกปุ๋ยและวัสดุ');
const rq = (o = {}, token = T.FARMER) => () => call('POST', '/requisitions', { token, body: { plotId: 1, items: [{ name: 'ปุ๋ย 15-15-15', qty: 2, unit: 'กระสอบ' }], ...o } });
const rv = (id, body, token = T.STAFF) => () => call('PATCH', `/requisitions/${id}/review`, { token, body });
C('V', 'คำขอ', 'ครบถ้วน แปลงตนเอง', 'แปลง 1, 1 รายการ', 201, rq(), (b) => b.Status === 'PENDING');
C('I', 'แปลง', 'ไม่ระบุ', '(ว่าง)', 400, rq({ plotId: '' }));
C('I', 'แปลง', 'แปลงของผู้อื่น', 'แปลง 2', 403, rq({ plotId: 2 }));
C('I', 'แปลง', 'ไม่มีในระบบ', '9999', 404, rq({ plotId: 9999 }));
C('I', 'รายการ', 'ไม่มีรายการ', '0 รายการ', 400, rq({ items: [] }));
C('I', 'รายการ', 'ไม่มีชื่อวัสดุ', 'ชื่อว่าง', 400, rq({ items: [{ name: '  ', qty: 1 }] }));
C('I', 'ผลประเมินดิน', 'ไม่ตรงกับแปลง', '999', 400, rq({ assessmentId: 999 }));
C('V', 'ผลพิจารณา', 'APPROVED พร้อมยอดเงิน', '1,200 + 800', '200 / รวม 2,000', rv(1, { status: 'APPROVED', items: [{ name: 'ปุ๋ย', amount: '1,200' }, { name: 'ปูน', amount: 800 }] }), (b) => b.totalApprovedAmount === 2000);
C('V', 'ผลพิจารณา', 'REJECTED', 'REJECTED', 200, rv(1, { status: 'REJECTED' }), (b) => b.totalApprovedAmount === 0);
C('I', 'ผลพิจารณา', 'สถานะอื่น', 'DONE', 400, rv(1, { status: 'DONE' }));
C('I', 'ยอดเงิน', 'ติดลบ', '-500', 400, rv(1, { status: 'APPROVED', items: [{ name: 'ปุ๋ย', amount: -500 }] }));
C('I', 'เลขคำขอ', 'ไม่มีในระบบ', '9999', 404, rv(9999, { status: 'APPROVED' }));
C('I', 'บทบาท', 'เกษตรกรอนุมัติเอง', 'FARMER', 403, rv(1, { status: 'APPROVED' }, T.FARMER));

M('US', 'จัดการผู้ใช้');
const us = (o = {}, token = T.ADMIN) => () => call('POST', '/users', { token, body: { username: 'newstaff', password: 'Pass1234', fullName: 'พนักงาน ใหม่', email: 'new@example.com', roleId: 3, ...o } });
C('V', 'ข้อมูลรวม', 'ครบถ้วน', 'ข้อมูลถูกต้องทุกช่อง', 201, us());
C('I', 'ชื่อผู้ใช้', 'น้อยกว่า 3 ตัวอักษร', 'ab', 400, us({ username: 'ab' }));
C('I', 'ชื่อผู้ใช้', 'ซ้ำในระบบ', 'staff01', 409, us({ username: 'staff01' }));
C('I', 'รหัสผ่าน', 'น้อยกว่า 4 ตัวอักษร', '123', 400, us({ password: '123' }));
C('I', 'ชื่อ-นามสกุล', 'ค่าว่าง', '(ว่าง)', 400, us({ fullName: '' }));
C('I', 'บทบาท', 'ไม่เลือก', '(ว่าง)', 400, us({ roleId: '' }));
C('I', 'บทบาท', 'ไม่มีในระบบ', '99', 400, us({ roleId: 99 }));
C('I', 'บทบาท', 'เลือก FARMER', '4', 400, us({ roleId: 4 }));
C('I', 'อีเมล', 'รูปแบบผิด', 'not-an-email', 400, us({ email: 'not-an-email' }));
C('I', 'ผู้เรียกใช้', 'MANAGER สร้างผู้ใช้', 'MANAGER', 403, us({}, T.MANAGER));

// ═════════════ ส่วนที่เหลือของระบบ ═════════════
const get = (url, token = T.STAFF) => () => call('GET', url, { token });
const send = (method, url, body, token = T.STAFF) => () => call(method, url, { token, body });
const isList = (b) => Array.isArray(b);

M('AU', 'สิทธิ์การใช้งาน');
C('V', 'บัญชีของฉัน', 'บัญชีมีอยู่', 'admin01', 200, get('/auth/me', T.ADMIN), (b) => b.Username === 'admin01');
C('I', 'บัญชีของฉัน', 'บัญชีถูกลบแล้ว', 'รหัส 99', 404, () => call('GET', '/auth/me', { token: sign({ userId: 99, roleCode: 'STAFF' }) }));
// อ่านรายการ endpoint จากโค้ดจริง ยกเว้นที่ตั้งใจเปิดสาธารณะ 3 ตัว
const PUBLIC = ['/auth/login', '/import/template', '/soil/buriram-series'];
const ENDPOINTS = fs.readdirSync(path.join(BACKEND, 'routes')).flatMap((f) => [...fs.readFileSync(path.join(BACKEND, 'routes', f), 'utf8').matchAll(/router\.(get|post|put|patch|delete)\('([^']+)'/g)].map((m) => [m[1].toUpperCase(), m[2]]));
const LOCKED = ENDPOINTS.filter(([, u]) => !PUBLIC.includes(u));
C('I', 'โทเคน', `เรียกทุก endpoint ที่ต้องล็อกอิน (${LOCKED.length} ตัว) โดยไม่มีโทเคน`, '(ไม่มี)', 401, async () => { const mark = hits.length; let last; for (const [m, u] of LOCKED) { last = await call(m, u.replace(/:\w+/g, '1'), { body: m === 'GET' ? undefined : {} }); if (last.status !== 401) return last; } hits.length = mark; return last; });
C('I', 'เส้นทาง', 'ไม่มีในระบบ', '/api/unknown', 404, get('/unknown'));

M('RG', 'ลงทะเบียนเกษตรกร');
C('I', 'เป้าผลผลิต (ตัน/ไร่)', 'ติดลบ', '-5', 400, reg({ plots: [plot({ targetYield: -5 })] }));
C('V', 'ตัวเลือกพันธุ์อ้อย', 'เจ้าหน้าที่เรียกดู', 'STAFF', 200, get('/import/manual-register/options'), (b) => isList(b.types) && isList(b.varieties));
C('I', 'ตัวเลือกพันธุ์อ้อย', 'เกษตรกรเรียกดู', 'FARMER', 403, get('/import/manual-register/options', T.FARMER));

M('SU', 'ประเมินความเหมาะสมดิน');
C('I', 'pH (ระบุแปลง)', 'สูงกว่า 14', '15', 400, soil({ ph_value: 15, plot_id: 1 }));
C('I', 'pH (ระบุแปลง)', 'ไม่ใช่ตัวเลข', 'abc', 400, soil({ ph_value: 'abc', plot_id: 1 }));
C('I', 'อินทรียวัตถุ (ระบุแปลง)', 'ติดลบ', '-1', 400, soil({ organic_matter: -1, plot_id: 1 }));
C('V', 'รายการประเมินรวม', 'ไม่กรอง', '(ไม่ระบุ)', 200, get('/suitability/staff-feed'), (b) => isList(b.data));
C('V', 'รายการประเมินรวม', 'กรองระดับที่มีจริง', 'S1', '200 / ใช้กรอง', get('/suitability/staff-feed?level=S1'), () => used((p) => p.level === 'S1'));
C('I', 'รายการประเมินรวม', 'ระดับที่ไม่มีจริง', 'S9', '200 / ไม่นำมากรอง', get('/suitability/staff-feed?level=S9'), () => !used((p) => p.level));
C('I', 'รายการประเมินรวม', 'เกษตรกรเรียกดู', 'FARMER', 403, get('/suitability/staff-feed', T.FARMER));
C('V', 'ประวัติของฉัน', 'เกษตรกรเห็นเฉพาะของตนเอง', 'FARMER', '200 / กรองตามเจ้าของ', get('/suitability/my-history?farmerId=200', T.FARMER), () => used((p) => p.farmerId === 100) && !used((p) => p.farmerId === 200));
C('V', 'ลบผลประเมิน', 'ของตนเอง', 'รหัส 1', 200, send('DELETE', '/suitability/1', undefined, T.FARMER));
C('I', 'ลบผลประเมิน', 'ของผู้อื่น', 'รหัส 2', 403, send('DELETE', '/suitability/2', undefined, T.FARMER));
C('I', 'ลบผลประเมิน', 'ไม่มีในระบบ', '9999', 404, send('DELETE', '/suitability/9999'));
C('I', 'ลบผลประเมิน', 'รหัสไม่ใช่ตัวเลข', 'abc', 400, send('DELETE', '/suitability/abc'));

M('HV', 'แผนเก็บเกี่ยว');
C('V', 'กลุ่มตัด', 'ระบุกลุ่มตัด', '031308', '200 / ใช้กรอง', get('/harvesting/schedule?cutGroup=031308'), () => used((p) => p.cutGroup === '031308'));
C('V', 'เรียงลำดับ', 'ล่าสุดก่อน', 'latest', '200 / ใหม่ไปเก่า', get('/harvesting/schedule?sort=latest'), () => used((p, q) => /ORDER BY p\.PlotID DESC/.test(q)));
C('V', 'รายชื่อกลุ่มตัด', 'เรียกดู', '(ไม่ระบุ)', 200, get('/harvesting/cut-groups'), isList);
const harvestSum = (row) => async () => { scenario = (q) => /totalScheduledPlots/.test(q) ? [row] : null; return get('/harvesting/summary')(); };
C('V', 'สัดส่วนอ้อยสด', 'มีทั้งอ้อยสดและอ้อยไฟไหม้', 'สด 75 ตัน ไหม้ 25 ตัน', '200 / 75%', harvestSum({ totalFreshTons: 75, totalBurntTons: 25 }), (b) => b.freshCaneRatioPct === 75);
C('V', 'สัดส่วนอ้อยสด', 'ยังไม่มีผลตัด', '0 ตัน', '200 / ไม่แสดงค่า', harvestSum({ totalFreshTons: 0, totalBurntTons: 0 }), (b) => b.freshCaneRatioPct === null);

M('RQ', 'เบิกปุ๋ยและวัสดุ');
const pricing = (id, items, token) => send('PATCH', `/requisitions/${id}/pricing`, { items }, token);
const pickup = (id, pickedUp, token) => send('PATCH', `/requisitions/${id}/pickup`, { pickedUp }, token);
const okItems = [{ name: 'ปุ๋ย', qty: 3 }];
C('V', 'คำขอของฉัน', 'เกษตรกรเห็นเฉพาะของตนเอง', 'FARMER', '200 / กรองตามเจ้าของ', get('/requisitions/my?farmerId=200', T.FARMER), () => used((p) => p.farmerId === 100) && !used((p) => p.farmerId === 200));
C('V', 'แก้ไขคำขอ', 'ของตนเอง ยังรอพิจารณา', 'คำขอ 1', 200, send('PATCH', '/requisitions/1', { items: okItems }, T.FARMER));
C('I', 'แก้ไขคำขอ', 'ของผู้อื่น', 'คำขอ 4', 403, send('PATCH', '/requisitions/4', { items: okItems }, T.FARMER));
C('I', 'แก้ไขคำขอ', 'พิจารณาแล้ว', 'คำขอ 2 (APPROVED)', 409, send('PATCH', '/requisitions/2', { items: okItems }, T.FARMER));
C('I', 'แก้ไขคำขอ', 'ไม่มีรายการ', '0 รายการ', 400, send('PATCH', '/requisitions/1', { items: [] }, T.FARMER));
C('I', 'แก้ไขคำขอ', 'ไม่มีในระบบ', '9999', 404, send('PATCH', '/requisitions/9999', { items: okItems }, T.FARMER));
C('I', 'แก้ไขคำขอ', 'เลขคำขอไม่ใช่ตัวเลข', 'abc', 400, send('PATCH', '/requisitions/abc', { items: okItems }, T.FARMER));
C('V', 'ยกเลิกคำขอ', 'ของตนเอง ยังรอพิจารณา', 'คำขอ 1', 200, send('DELETE', '/requisitions/1', undefined, T.FARMER));
C('I', 'ยกเลิกคำขอ', 'ของผู้อื่น', 'คำขอ 4', 403, send('DELETE', '/requisitions/4', undefined, T.FARMER));
C('I', 'ยกเลิกคำขอ', 'พิจารณาแล้ว', 'คำขอ 2 (APPROVED)', 409, send('DELETE', '/requisitions/2', undefined, T.FARMER));
C('I', 'ยกเลิกคำขอ', 'ไม่มีในระบบ', '9999', 404, send('DELETE', '/requisitions/9999'));
C('V', 'รายการคำขอรวม', 'กรองสถานะที่มีจริง', 'PENDING', '200 / ใช้กรอง', get('/requisitions?status=pending'), () => used((p) => p.status === 'PENDING'));
C('I', 'รายการคำขอรวม', 'สถานะที่ไม่มีจริง', 'DONE', '200 / ไม่นำมากรอง', get('/requisitions?status=DONE'), () => !used((p) => p.status));
C('I', 'รายการคำขอรวม', 'เกษตรกรเรียกดู', 'FARMER', 403, get('/requisitions', T.FARMER));
C('V', 'ระบุราคา', 'ตัวเลขถูกต้อง', '500 + 250.50', '200 / รวม 750.50', pricing(2, [{ name: 'ก', amount: 500 }, { name: 'ข', amount: 250.5 }]), (b) => b.totalApprovedAmount === 750.5);
C('I', 'ระบุราคา', 'ติดลบ', '-100', 400, pricing(2, [{ name: 'ก', amount: -100 }]));
C('I', 'ระบุราคา', 'ไม่ใช่ตัวเลข', 'abc', 400, pricing(2, [{ name: 'ก', amount: 'abc' }]));
C('I', 'ระบุราคา', 'ไม่มีรายการ', '0 รายการ', 400, pricing(2, []));
C('I', 'ระบุราคา', 'ไม่มีคำขอในระบบ', '9999', 404, pricing(9999, okItems));
C('I', 'ระบุราคา', 'เกษตรกรระบุเอง', 'FARMER', 403, pricing(1, okItems, T.FARMER));
C('V', 'รับของ', 'คำขอที่อนุมัติแล้ว', 'คำขอ 2 (APPROVED)', '200 / PICKED_UP', pickup(2, true), (b) => b.status === 'PICKED_UP');
C('I', 'รับของ', 'คำขอที่ยังไม่อนุมัติ', 'คำขอ 1 (PENDING)', 409, pickup(1, true));
C('I', 'รับของ', 'คำขอที่ถูกปฏิเสธ', 'คำขอ 3 (REJECTED)', 409, pickup(3, true));
C('I', 'ยกเลิกการรับของ', 'คำขอที่ยังไม่อนุมัติ', 'คำขอ 1 (PENDING)', 409, pickup(1, false));
C('I', 'รับของ', 'ไม่มีคำขอในระบบ', '9999', 404, pickup(9999, true));
C('I', 'รับของ', 'เกษตรกรบันทึกเอง', 'FARMER', 403, pickup(2, true, T.FARMER));

M('US', 'จัดการผู้ใช้');
const pu = (id, body, token = T.ADMIN) => send('PATCH', `/users/${id}`, body, token);
C('V', 'รายชื่อผู้ใช้', 'รวมบัญชีเกษตรกร', 'includeFarmers=1', 200, get('/users?includeFarmers=1', T.ADMIN), isList);
C('V', 'ข้อมูลตั้งค่า', 'ADMIN เรียกดู', 'ADMIN', 200, get('/users/meta', T.ADMIN), (b) => isList(b.zones));
C('I', 'ข้อมูลตั้งค่า', 'STAFF เรียกดู', 'STAFF', 403, get('/users/meta'));
C('V', 'รายชื่อบทบาท', 'ADMIN เรียกดู', 'ADMIN', '200 / 4 บทบาท', get('/roles', T.ADMIN), (b) => b.length === 4);
C('I', 'รายชื่อบทบาท', 'STAFF เรียกดู', 'STAFF', 403, get('/roles'));
C('V', 'แก้ไขผู้ใช้', 'เปลี่ยนชื่อ', 'ชื่อใหม่', 200, pu(3, { fullName: 'ชื่อใหม่' }), () => used((p) => p.fullName === 'ชื่อใหม่'));
C('I', 'แก้ไขผู้ใช้', 'ไม่ส่งข้อมูล', '{}', 400, pu(3, {}));
C('I', 'แก้ไขผู้ใช้', 'ชื่อว่าง', '(ว่าง)', 400, pu(3, { fullName: ' ' }));
C('I', 'แก้ไขผู้ใช้', 'รหัสผ่านสั้นกว่า 4', '123', 400, pu(3, { password: '123' }));
C('I', 'แก้ไขผู้ใช้', 'อีเมลรูปแบบผิด', 'not-an-email', 400, pu(3, { email: 'not-an-email' }));
C('I', 'แก้ไขผู้ใช้', 'บทบาทไม่มีในระบบ', '99', 400, pu(3, { roleId: 99 }));
C('I', 'แก้ไขผู้ใช้', 'บทบาทไม่ใช่ตัวเลข', 'abc', 400, pu(3, { roleId: 'abc' }));
C('I', 'แก้ไขผู้ใช้', 'เปลี่ยนบทบาทตัวเอง', 'ADMIN → STAFF', 403, pu(1, { roleId: 3 }));
C('I', 'แก้ไขผู้ใช้', 'ปิดบัญชีตัวเอง', 'isActive=false', 403, pu(1, { isActive: false }));
C('I', 'แก้ไขผู้ใช้', 'ไม่มีในระบบ', '999', 404, pu(999, { fullName: 'ก' }));
C('I', 'แก้ไขผู้ใช้', 'STAFF เป็นผู้แก้', 'STAFF', 403, pu(3, { fullName: 'ก' }, T.STAFF));
C('V', 'ลบผู้ใช้', 'บัญชีผู้อื่น', 'staff01', 200, send('DELETE', '/users/3', undefined, T.ADMIN));
C('I', 'ลบผู้ใช้', 'บัญชีตนเอง', 'admin01', 403, send('DELETE', '/users/1', undefined, T.ADMIN));
C('I', 'ลบผู้ใช้', 'ไม่มีในระบบ', '999', 404, send('DELETE', '/users/999', undefined, T.ADMIN));
C('I', 'ลบผู้ใช้', 'STAFF เป็นผู้ลบ', 'STAFF', 403, send('DELETE', '/users/3'));
C('V', 'รีเซ็ตรหัสเกษตรกร', 'มีเลขบัตรในระบบ', 'บัญชีเกษตรกร', '200 / 5 ตัวท้าย', send('POST', '/users/4/reset-farmer-password', {}, T.ADMIN), (b) => b.defaultPasswordLast5 === CID1.slice(-5));
C('I', 'รีเซ็ตรหัสเกษตรกร', 'บัญชีไม่มีเลขบัตร', 'staff01', 400, send('POST', '/users/3/reset-farmer-password', {}, T.ADMIN));
C('I', 'รีเซ็ตรหัสเกษตรกร', 'ไม่มีในระบบ', '999', 404, send('POST', '/users/999/reset-farmer-password', {}, T.ADMIN));

M('FM', 'ทะเบียนเกษตรกร');
C('V', 'การแบ่งหน้า', 'ไม่ระบุ (ใช้ค่าเริ่มต้น)', '(ไม่ระบุ)', '200 / 25 แถว', get('/farmers'), () => used((p) => p.pageSize === 25 && p.offset === 0));
C('I', 'จำนวนแถว', 'มากกว่า 100', '500', '200 / ปรับเป็น 100', get('/farmers?pageSize=500'), () => used((p) => p.pageSize === 100));
C('I', 'เลขหน้า', 'น้อยกว่า 1', '-1', '200 / ปรับเป็น 1', get('/farmers?page=-1'), () => used((p) => p.offset === 0));
C('V', 'คำค้น', 'เลขบัตรมีขีดคั่น', '1-1017-00203-45-1', '200 / ตัดขีดก่อนค้น', get('/farmers?search=1-1017-00203-45-1'), () => used((p) => p.cleanSearch === `%${CID1}%`));
C('V', 'สถานะลงทะเบียน', 'ลงทะเบียนแล้ว', 'registered', '200 / ใช้กรอง', get('/farmers?citizenStatus=registered'), () => used((p, q) => /f\.CitizenID IS NOT NULL/.test(q)));
C('V', 'สถานะลงทะเบียน', 'ยังไม่ลงทะเบียน', 'unregistered', '200 / ใช้กรอง', get('/farmers?citizenStatus=unregistered'), () => used((p, q) => /f\.CitizenID IS NULL/.test(q)));
C('V', 'โซน', 'ระบุโซน', 'Z1', '200 / ใช้กรอง', get('/farmers?zone=Z1'), () => used((p) => p.zone === 'Z1'));
C('I', 'บทบาท', 'เกษตรกรดูทะเบียนรวม', 'FARMER', 403, get('/farmers', T.FARMER));
C('V', 'ตัวเลือกตัวกรอง', 'เรียกดู', '(ไม่ระบุ)', 200, get('/farmers/filters'), (b) => isList(b.zones) && isList(b.districts));
C('V', 'ค้นด้วยโควตา', 'มีในระบบ', 'Q001', '200 / พบ 1 ราย', get('/farmers/quota/Q001'), (b) => b.FarmerID === 100);
C('V', 'ค้นด้วยโควตา', 'ใช้เลขบัตรแทน', CID1, '200 / พบ 1 ราย', get('/farmers/quota/' + CID1), (b) => b.FarmerID === 100);
C('I', 'ค้นด้วยโควตา', 'ไม่มีในระบบ', 'Q999', 404, get('/farmers/quota/Q999'));
C('I', 'ค้นด้วยโควตา', 'เกษตรกรค้นของผู้อื่น', 'Q002', 403, get('/farmers/quota/Q002', T.FARMER));
for (const [u, name] of [['overview', 'ภาพรวมเกษตรกร'], ['plots', 'แปลงของเกษตรกร']]) {
  C('V', name, 'ข้อมูลของตนเอง', 'เกษตรกร 100', 200, get(`/farmers/100/${u}`, T.FARMER));
  C('I', name, 'ข้อมูลของผู้อื่น', 'เกษตรกร 200', 403, get(`/farmers/200/${u}`, T.FARMER));
  C('I', name, 'รหัสไม่ใช่ตัวเลข', 'abc', 400, get(`/farmers/abc/${u}`));
}
C('I', 'ภาพรวมเกษตรกร', 'ไม่มีในระบบ', '9999', 404, get('/farmers/9999/overview'));
const CIDN = '1310100123452';
const pc = (id, citizenId, token) => send('PUT', `/farmers/${id}/citizen-id`, { citizenId }, token);
C('V', 'ผูกเลขบัตร', '13 หลัก', CIDN, 200, pc(100, CIDN), (b) => b.username === CIDN);
C('I', 'ผูกเลขบัตร', 'น้อยกว่า 13 หลัก', '12 หลัก', 400, pc(100, CIDN.slice(1)));
C('I', 'ผูกเลขบัตร', 'มากกว่า 13 หลัก', '14 หลัก', 400, pc(100, CIDN + '1'));
C('I', 'ผูกเลขบัตร', 'มีตัวอักษรปน', '1310100A123452', 400, pc(100, '1310100A123452'));
C('I', 'ผูกเลขบัตร', 'ซ้ำกับผู้อื่น', CID2, 409, pc(100, CID2));
C('I', 'ผูกเลขบัตร', 'ไม่มีเกษตรกรในระบบ', '9999', 404, pc(9999, CIDN));
C('I', 'ผูกเลขบัตร', 'เกษตรกรทำเอง', 'FARMER', 403, pc(100, CIDN, T.FARMER));
C('V', 'ยกเลิกเลขบัตร', 'มีในระบบ', 'เกษตรกร 100', 200, send('DELETE', '/farmers/100/citizen-id'), (b) => b.revoked);
C('I', 'ยกเลิกเลขบัตร', 'ไม่มีในระบบ', '9999', 404, send('DELETE', '/farmers/9999/citizen-id'));
const rc = (o) => send('POST', '/farmers/register-citizen', { quotaCode: 'Q001', citizenId: CIDN, ...o });
C('V', 'เปิดบัญชีด้วยโควตา', 'โควตามีในระบบ', 'Q001', 201, rc({}));
C('V', 'เปิดบัญชีด้วยโควตา', 'โควตาใหม่ พร้อมชื่อ', 'Q777', 201, rc({ quotaCode: 'Q777', fullName: 'นายใหม่ มาแล้ว' }));
C('I', 'เปิดบัญชีด้วยโควตา', 'โควตาใหม่ ไม่มีชื่อ', 'Q777', 404, rc({ quotaCode: 'Q777' }));
C('I', 'เปิดบัญชีด้วยโควตา', 'โควตาว่าง', '(ว่าง)', 400, rc({ quotaCode: '' }));
C('I', 'เปิดบัญชีด้วยโควตา', 'เลขบัตรไม่ครบ', '12 หลัก', 400, rc({ citizenId: CIDN.slice(1) }));
C('I', 'เปิดบัญชีด้วยโควตา', 'โควตาเดิม เลขบัตรซ้ำผู้อื่น', CID2, 409, rc({ citizenId: CID2 }));
C('I', 'เปิดบัญชีด้วยโควตา', 'โควตาใหม่ เลขบัตรซ้ำผู้อื่น', CID2, 409, rc({ quotaCode: 'Q777', fullName: 'นายใหม่', citizenId: CID2 }));

M('PL', 'แปลงอ้อยและแผนที่');
C('V', 'แผนที่', 'เจ้าหน้าที่เห็นทุกแปลง', 'STAFF', 200, get('/plots/map'), (b) => isList(b.data));
C('V', 'แผนที่', 'เกษตรกรเห็นเฉพาะของตนเอง', 'FARMER', '200 / กรองตามเจ้าของ', get('/plots/map', T.FARMER), () => used((p) => p.ownFarmerId === 100));
C('I', 'แผนที่', 'บัญชีเกษตรกรไม่ผูกข้อมูล', 'farmerId ว่าง', 403, () => call('GET', '/plots/map', { token: sign({ userId: 9, roleCode: 'FARMER', farmerId: null }) }));
C('V', 'กรอบพิกัด', 'ครบ 4 ค่า', 'ละติจูด 15–16 ลองจิจูด 102–104', '200 / ใช้กรอง', get('/plots/map?minLat=15&maxLat=16&minLng=102&maxLng=104'), () => used((p) => p.minLat === 15));
C('I', 'กรอบพิกัด', 'ไม่ใช่ตัวเลข', 'abc', '200 / ไม่นำมากรอง', get('/plots/map?minLat=abc&maxLat=16&minLng=102&maxLng=104'), () => !used((p) => 'minLat' in p));
// ข้อมูลย่อยรายแปลงทุกหน้า ใช้ชั้นสมมูลชุดเดียวกัน
const SUBS = [['', 'รายละเอียดแปลง'], ['/cultivations', 'การเพาะปลูก'], ['/soil', 'ผลตรวจดินล่าสุด'], ['/soil/history', 'ประวัติผลตรวจดิน'], ['/soil-management', 'การจัดการดิน'], ['/suitability', 'ผลประเมินดิน'], ['/fertilizers', 'การใส่ปุ๋ย'], ['/diseases', 'โรคอ้อย'], ['/pests', 'แมลงศัตรู'], ['/harvest', 'ผลเก็บเกี่ยว'], ['/yield-predictions', 'ผลพยากรณ์'], ['/financials', 'การเงิน'], ['/crop-losses', 'ความเสียหาย']];
for (const [u, name] of SUBS) {
  C('V', name, 'แปลงของตนเอง', 'แปลง 1', 200, get(`/plots/1${u}`, T.FARMER));
  C('I', name, 'แปลงของผู้อื่น', 'แปลง 2', 403, get(`/plots/2${u}`, T.FARMER));
  C('I', name, 'แปลงนอก จ.บุรีรัมย์', 'แปลง 3', 404, get(`/plots/3${u}`));
  C('I', name, 'รหัสแปลงไม่ใช่ตัวเลข', 'abc', 400, get(`/plots/abc${u}`));
}
C('I', 'รายละเอียดแปลง', 'ไม่มีในระบบ', '9999', 404, get('/plots/9999'));

M('RC', 'บันทึกข้อมูลรายแปลง');
const rec = (u, body, id = 1, token) => send('POST', `/plots/${id}/${u}`, body, token);
const RECS = [['soil', 'ผลตรวจดิน', { ph: 6.5, om: 2 }], ['soil-management', 'การจัดการดิน', { dolomiteRate: 100 }], ['fertilizers', 'การใส่ปุ๋ย', { fertilizerId: 1, roundNo: 1, rate: 50 }], ['diseases', 'โรคอ้อย', { diseaseId: 1, infectionPct: 10 }], ['pests', 'แมลงศัตรู', { pestId: 1, infestationPct: 10 }], ['financials', 'การเงิน', { subsidyApproved: 5000 }], ['crop-losses', 'ความเสียหาย', { cropLossTypeCode: 1, damagePercentage: 20 }]];
for (const [u, name, body] of RECS) {
  C('V', name, 'ข้อมูลถูกต้อง', 'แปลง 1', 201, rec(u, body));
  C('I', name, 'ไม่มีแปลงในระบบ', '9999', 404, rec(u, body, 9999));
  C('I', name, 'เกษตรกรบันทึกเอง', 'FARMER', 403, rec(u, body, 1, T.FARMER));
}
C('I', 'ผลตรวจดิน: pH', 'ต่ำกว่า 0', '-1', 400, rec('soil', { ph: -1 }));
C('I', 'ผลตรวจดิน: pH', 'สูงกว่า 14', '15', 400, rec('soil', { ph: 15 }));
C('I', 'ผลตรวจดิน: pH', 'ไม่ใช่ตัวเลข', 'abc', 400, rec('soil', { ph: 'abc' }));
C('I', 'ผลตรวจดิน: วันที่', 'รูปแบบผิด', '31/12/2026', 400, rec('soil', { ph: 6, testDate: '31/12/2026' }));
C('I', 'การจัดการดิน: อัตราโดโลไมต์', 'ติดลบ', '-5', 400, rec('soil-management', { dolomiteRate: -5 }));
C('I', 'การจัดการดิน: ความลึกไถ', 'ไม่ใช่ตัวเลข', 'abc', 400, rec('soil-management', { deepTillageDepthCm: 'abc' }));
C('I', 'การใส่ปุ๋ย: ชนิดปุ๋ย', 'ไม่ระบุ', '(ว่าง)', 400, rec('fertilizers', {}));
C('I', 'การใส่ปุ๋ย: ชนิดปุ๋ย', 'ไม่มีในระบบ', '99', 404, rec('fertilizers', { fertilizerId: 99 }));
C('I', 'การใส่ปุ๋ย: รอบที่', 'น้อยกว่า 1', '0', 400, rec('fertilizers', { fertilizerId: 1, roundNo: 0 }));
C('I', 'การใส่ปุ๋ย: รอบที่', 'มากกว่า 4', '5', 400, rec('fertilizers', { fertilizerId: 1, roundNo: 5 }));
C('I', 'การใส่ปุ๋ย: อัตรา', 'ติดลบ', '-1', 400, rec('fertilizers', { fertilizerId: 1, rate: -1 }));
C('I', 'โรคอ้อย: ร้อยละ', 'ต่ำกว่า 0', '-1', 400, rec('diseases', { diseaseId: 1, infectionPct: -1 }));
C('I', 'โรคอ้อย: ร้อยละ', 'เกิน 100', '101', 400, rec('diseases', { diseaseId: 1, infectionPct: 101 }));
C('I', 'โรคอ้อย: ชนิดโรค', 'ไม่มีในระบบ', '99', 400, rec('diseases', { diseaseId: 99 }));
C('I', 'แมลงศัตรู: ร้อยละ', 'ต่ำกว่า 0', '-1', 400, rec('pests', { pestId: 1, infestationPct: -1 }));
C('I', 'แมลงศัตรู: ร้อยละ', 'เกิน 100', '101', 400, rec('pests', { pestId: 1, infestationPct: 101 }));
C('I', 'แมลงศัตรู: ชนิดแมลง', 'ไม่มีในระบบ', '99', 400, rec('pests', { pestId: 99 }));
C('I', 'การเงิน: เงินส่งเสริม', 'ติดลบ', '-500', 400, rec('financials', { subsidyApproved: -500 }));
C('I', 'การเงิน: เงินส่งเสริม', 'ไม่ใช่ตัวเลข', 'abc', 400, rec('financials', { subsidyApproved: 'abc' }));
C('I', 'ความเสียหาย: พื้นที่', 'ติดลบ', '-1', 400, rec('crop-losses', { damagedAreaRai: -1 }));
C('I', 'ความเสียหาย: ร้อยละ', 'เกิน 100', '150', 400, rec('crop-losses', { damagePercentage: 150 }));
for (const [u, name] of [['fertilizers', 'รายชื่อปุ๋ย'], ['diseases', 'รายชื่อโรค'], ['pests', 'รายชื่อแมลง']]) C('V', name, 'เรียกดู', '(ไม่ระบุ)', 200, get('/' + u), isList);
const cu = (body, token) => send('POST', '/cultivations', { plotId: 1, seasonYear: '2568/2569', plantingDate: '2026-11-15', targetTons: 150, ...body }, token);
C('V', 'รอบเพาะปลูก', 'ข้อมูลถูกต้อง', 'แปลง 1', 201, cu({}));
C('I', 'รอบเพาะปลูก: แปลง', 'ไม่ระบุ', '(ว่าง)', 400, cu({ plotId: '' }));
C('I', 'รอบเพาะปลูก: แปลง', 'ไม่ใช่ตัวเลข', 'abc', 400, cu({ plotId: 'abc' }));
C('I', 'รอบเพาะปลูก: แปลง', 'ไม่มีในระบบ', '9999', 404, cu({ plotId: 9999 }));
C('I', 'รอบเพาะปลูก: วันปลูก', 'รูปแบบผิด', '31/12/2026', 400, cu({ plantingDate: '31/12/2026' }));
C('I', 'รอบเพาะปลูก: เป้าตัน', 'ติดลบ', '-10', 400, cu({ targetTons: -10 }));
C('I', 'รอบเพาะปลูก: ชนิดอ้อย', 'ไม่มีในระบบ', '99', 400, cu({ sugarcaneTypeId: 99 }));
C('I', 'รอบเพาะปลูก: บทบาท', 'เกษตรกรบันทึกเอง', 'FARMER', 403, cu({}, T.FARMER));
C('V', 'ดูรอบเพาะปลูก', 'ของตนเอง', 'รอบ 1', 200, get('/cultivations/1', T.FARMER));
C('I', 'ดูรอบเพาะปลูก', 'ของผู้อื่น', 'รอบ 2', 403, get('/cultivations/2', T.FARMER));
C('I', 'ดูรอบเพาะปลูก', 'นอก จ.บุรีรัมย์', 'รอบ 3', 404, get('/cultivations/3'));
C('I', 'ดูรอบเพาะปลูก', 'รหัสไม่ใช่ตัวเลข', 'abc', 400, get('/cultivations/abc'));
C('V', 'แก้ไขรอบเพาะปลูก', 'ข้อมูลถูกต้อง', 'รอบ 1', 200, send('PUT', '/cultivations/1', { targetTons: 200 }));
C('I', 'แก้ไขรอบเพาะปลูก', 'เป้าตันติดลบ', '-1', 400, send('PUT', '/cultivations/1', { targetTons: -1 }));
C('I', 'แก้ไขรอบเพาะปลูก', 'ไม่มีในระบบ', '9999', 404, send('PUT', '/cultivations/9999', {}));

M('SO', 'ชุดดินบุรีรัมย์');
const series = (q, id) => C('V', 'พื้นที่', q[0], q[1], `200 / ${id}`, get('/soil/buriram-series?' + new URLSearchParams(q[2]), null), (b) => b.suggestedId === id);
series(['ตำบลในเขตชุดดินสตึก', 'ต.โนนขวาง', { subdistrict: 'โนนขวาง' }], 'Suk');
series(['อำเภอในเขตชุดดินบุรีรัมย์', 'อ.ประโคนชัย', { district: 'ประโคนชัย' }], 'Br');
series(['อำเภอในเขตชุดดินวาริน', 'อ.กระสัง', { district: 'กระสัง' }], 'Wn');
series(['อำเภอในเขตชุดดินโชคชัย', 'อ.นางรอง', { district: 'นางรอง' }], 'Ci');
C('I', 'พื้นที่', 'ไม่ตรงชุดดินใด', 'xyz', '200 / ใช้ค่าเริ่มต้น Suk', get('/soil/buriram-series?district=xyz', null), (b) => b.suggestedId === 'Suk');

M('YP', 'พยากรณ์ผลผลิต');
const yp = (plotId, token) => send('POST', '/yield/predict', { plotId }, token);
for (const [id, lv, tons] of [[11, 'S1 (คูณ 1.10)', 110], [12, 'S2 (คูณ 1.00)', 100], [13, 'S3 (คูณ 0.85)', 85], [14, 'N (คูณ 0.60)', 60], [10, 'ยังไม่ประเมินดิน (คูณ 1.00)', 100]])
  C('V', 'ระดับดิน', lv, 'เฉลี่ยย้อนหลัง 100 ตัน', `201 / ${tons} ตัน`, yp(id), (b) => b.predictedTons === tons);
C('V', 'ประวัติผลผลิต', 'ไม่มีประวัติ', 'แปลง 1', '201 / แจ้งข้อมูลไม่พอ', yp(1), (b) => b.insufficientData === true);
C('I', 'แปลง', 'ไม่ระบุ', '(ว่าง)', 400, yp(''));
C('I', 'แปลง', 'ไม่มีในระบบ', '9999', 404, yp(9999));
C('I', 'แปลง', 'นอก จ.บุรีรัมย์', 'แปลง 3', 404, yp(3));
C('I', 'แปลง', 'ของผู้อื่น', 'แปลง 2', 403, yp(2, T.FARMER));

M('DB', 'แดชบอร์ดและรายงาน');
for (const [u, name] of [['stats', 'ตัวเลขสรุป'], ['problems-summary', 'สรุปปัญหา'], ['yield-trend', 'แนวโน้มผลผลิต'], ['zone-yield', 'ผลผลิตรายโซน'], ['filters', 'ตัวเลือกตัวกรอง']]) {
  C('V', name, 'ไม่กรอง', '(ไม่ระบุ)', '200 / เฉพาะบุรีรัมย์', get(`/dashboard/${u}`), () => used((p) => p.buriram === BR));
  C('V', name, 'กรองตามโซน', 'Z1', '200 / ใช้กรอง', get(`/dashboard/${u}?zone=Z1`), () => used((p) => p.zone === 'Z1'));
  C('I', name, 'เกษตรกรเรียกดู', 'FARMER', 403, get(`/dashboard/${u}`, T.FARMER));
}
for (const [u, name] of [['farmers', 'รายงานเกษตรกร'], ['soil-assessments', 'รายงานประเมินดิน'], ['financials-by-zone', 'รายงานการเงินรายโซน']]) {
  C('V', name, 'เจ้าหน้าที่เรียกดู', 'STAFF', '200 / เฉพาะบุรีรัมย์', get(`/reports/${u}`), () => used((p) => p.buriram === BR));
  C('I', name, 'เกษตรกรเรียกดู', 'FARMER', 403, get(`/reports/${u}`, T.FARMER));
}
const verdict = (amt) => async () => { scenario = (q) => /AS TotalApprovedAmount/.test(q) ? [{ RequisitionID: 1, FarmerID: 100, PlotID: 1, ZoneCode: 'Z1', Status: 'APPROVED', TotalApprovedAmount: amt, ExpectedTons: 100 }] : null; return get('/requisitions/dashboard-summary')(); };
for (const [amt, cl, v] of [[0, 'ยังไม่ระบุยอด', 'รอระบุยอด'], [20000, 'ไม่เกิน 25%', 'คุ้มทุนดี'], [35000, '25.1–45%', 'อยู่ในเกณฑ์'], [55000, '45.1–65%', 'ควรติดตาม'], [80000, 'เกิน 65%', 'เสี่ยงเกินงบ']])
  C('V', 'งบเบิกปุ๋ยเทียบรายได้', cl, `งบ ${amt.toLocaleString('en')} จากรายได้ 100,000`, `200 / ${v}`, verdict(amt), (b) => b.byFarmer[0].Verdict === v);
C('I', 'งบเบิกปุ๋ยเทียบรายได้', 'เกษตรกรเรียกดู', 'FARMER', 403, get('/requisitions/dashboard-summary', T.FARMER));

M('NT', 'การแจ้งเตือน');
C('V', 'รายการแจ้งเตือน', 'เจ้าหน้าที่เรียกดู', 'STAFF', 200, get('/notifications'), (b) => isList(b.items));
C('V', 'รายการแจ้งเตือน', 'เกษตรกรเรียกดู', 'FARMER', '200 / รายการว่าง', get('/notifications', T.FARMER), (b) => b.items.length === 0 && !seen.length);
C('V', 'อ่านแล้ว', 'เลขถูกต้อง', '1', 200, send('PATCH', '/notifications/1/read', {}));
C('I', 'อ่านแล้ว', 'ไม่ใช่ตัวเลข', 'abc', 400, send('PATCH', '/notifications/abc/read', {}));
C('I', 'อ่านแล้ว', 'เกษตรกรเรียกใช้', 'FARMER', 403, send('PATCH', '/notifications/1/read', {}, T.FARMER));
C('V', 'อ่านทั้งหมด', 'เจ้าหน้าที่เรียกใช้', 'STAFF', 200, send('POST', '/notifications/read-all', {}));
C('I', 'อ่านทั้งหมด', 'เกษตรกรเรียกใช้', 'FARMER', 403, send('POST', '/notifications/read-all', {}, T.FARMER));

M('IM', 'นำเข้าไฟล์ Excel');
const xlsx = req_('xlsx');
const book = (rows) => { const wb = xlsx.utils.book_new(); xlsx.utils.book_append_sheet(wb, xlsx.utils.json_to_sheet(rows), 'ข้อมูล'); return xlsx.write(wb, { type: 'base64', bookType: 'xlsx' }); };
const row = (o) => ({ 'เลขโควตา': 'Q801', 'ชื่อเกษตรกร': 'นายนำเข้า หนึ่ง', 'รหัสแปลง': 'X-1', 'พื้นที่ (ไร่)': 10, ...o });
const pv = (rows, token) => () => call('POST', '/import/preview', { token: token || T.STAFF, body: { base64: Array.isArray(rows) ? book(rows) : rows } });
const ex = (rows, token) => () => call('POST', '/import/execute', { token: token || T.STAFF, body: { base64: Array.isArray(rows) ? book(rows) : rows } });
const saved = (t) => seen.filter((q) => new RegExp(`^INSERT INTO ${t} `).test(q.sql)).length;
const TEMPLATE = async () => { const r = await new Promise((ok) => http.get({ host: '127.0.0.1', port: 3999, path: '/api/import/template', agent: false }, (res) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => ok(Buffer.concat(b))); })); seen = []; return ex(r.toString('base64'))(); };
const notExcel = Buffer.from('%PDF-1.4 not an excel file').toString('base64');
C('V', 'ไฟล์ต้นแบบ', 'Excel', 'format=xlsx', 200, get('/import/template', null), (b, r) => /spreadsheetml/.test(r.type));
C('V', 'ไฟล์ต้นแบบ', 'CSV', 'format=csv', 200, get('/import/template?format=csv', null), (b, r) => /csv/.test(r.type));
C('V', 'ตรวจไฟล์', 'ครบทุกช่องที่บังคับ', '1 แถว', '200 / ถูก 1 ผิด 0', pv([row()]), (b) => b.validation.validCount === 1 && b.validation.invalidCount === 0);
C('I', 'ตรวจไฟล์', 'ไม่มีรหัสแปลง', '1 แถว', '200 / ถูก 0 ผิด 1', pv([row({ 'รหัสแปลง': undefined })]), (b) => b.validation.invalidCount === 1);
C('I', 'ตรวจไฟล์', 'ไม่มีเลขโควตา', '1 แถว', '200 / ถูก 0 ผิด 1', pv([row({ 'เลขโควตา': undefined })]), (b) => b.validation.invalidCount === 1);
C('I', 'ตรวจไฟล์', 'พื้นที่ติดลบ', '-5', '200 / ถูก 0 ผิด 1', pv([row({ 'พื้นที่ (ไร่)': -5 })]), (b) => b.validation.invalidCount === 1);
C('I', 'ตรวจไฟล์', 'เลขบัตรไม่ครบ 13 หลัก', '12345', '200 / ถูก 0 ผิด 1', pv([row({ 'เลขบัตรประชาชน': '12345' })]), (b) => b.validation.invalidCount === 1);
C('I', 'ตรวจไฟล์', 'ไม่มีแถวข้อมูล', '0 แถว', '200 / 0 แถว', pv([]), (b) => b.totalRows === 0);
C('I', 'ตรวจไฟล์', 'ไม่แนบไฟล์', '(ว่าง)', 400, pv(''));
C('I', 'ตรวจไฟล์', 'ไม่ใช่ไฟล์ Excel', 'ไฟล์ PDF', 400, pv(notExcel));
C('I', 'ตรวจไฟล์', 'เกษตรกรเรียกใช้', 'FARMER', 403, pv([row()], T.FARMER));
C('V', 'นำเข้า', 'เกษตรกรและแปลงใหม่', '1 แถว', '200 / เพิ่ม 1 ราย 1 แปลง', ex([row()]), (b) => b.insertedFarmers === 1 && b.insertedPlots === 1);
C('V', 'นำเข้า', 'เกษตรกรและแปลงเดิม', 'Q001, P001', '200 / อัปเดต 1 ราย 1 แปลง', ex([row({ 'เลขโควตา': 'Q001', 'รหัสแปลง': 'P001' })]), (b) => b.updatedFarmers === 1 && b.updatedPlots === 1);
C('V', 'นำเข้า', 'มีค่าดิน', 'pH 6.5', '200 / บันทึกค่าดิน 1 รายการ', ex([row({ pH: 6.5 })]), () => saved('SOIL_TESTS') === 1);
C('V', 'นำเข้า', 'ไฟล์ต้นแบบของระบบ (ไม่มีค่าดิน)', '2 แถว', '200 / ไม่บันทึกค่าดิน', TEMPLATE, (b) => b.insertedPlots === 2 && saved('SOIL_TESTS') === 0);
C('I', 'นำเข้า', 'มีแถวผิดปนกับแถวถูก', 'แถว 2 พื้นที่ -5', '400 / ไม่บันทึกข้อมูลใด', ex([row(), row({ 'เลขโควตา': 'Q802', 'รหัสแปลง': 'X-2', 'พื้นที่ (ไร่)': -5 })]), () => saved('FARMERS') === 0);
C('I', 'นำเข้า', 'ไม่แนบไฟล์', '(ว่าง)', 400, ex(''));
C('I', 'นำเข้า', 'ไม่มีแถวข้อมูล', '0 แถว', 400, ex([]));
C('I', 'นำเข้า', 'ไม่ใช่ไฟล์ Excel', 'ไฟล์ PDF', 400, ex(notExcel));
C('I', 'นำเข้า', 'เกษตรกรเรียกใช้', 'FARMER', 403, ex([row()], T.FARMER));
C('V', 'ประวัตินำเข้า', 'เจ้าหน้าที่เรียกดู', 'STAFF', 200, get('/import/history'), isList);
C('I', 'ประวัตินำเข้า', 'เกษตรกรเรียกดู', 'FARMER', 403, get('/import/history', T.FARMER));

M('ST', 'ข้อมูลดาวเทียมและอากาศ');
const pt = (q, up = false) => async () => { weatherUp = up; const r = await get('/satellite/point?' + q)(); weatherUp = false; return r; };
C('V', 'พิกัด', 'อยู่ในช่วง บริการภายนอกตอบกลับ', '15.10, 103.18', '200 / มีข้อมูลสด', pt('lat=15.10&lng=103.18', true), (b) => b.live === true);
C('V', 'พิกัด', 'อยู่ในช่วง บริการภายนอกล่ม', '15.50, 102.50', '200 / แจ้งไม่พบข้อมูล', pt('lat=15.50&lng=102.50'), (b) => b.live === false);
C('I', 'พิกัด', 'ไม่ส่งพิกัด', '(ไม่มี)', 400, pt(''));
C('I', 'พิกัด', 'ค่าว่าง', 'lat= lng=', 400, pt('lat=&lng='));
C('I', 'พิกัด', 'ละติจูดเกิน 90', '91', 400, pt('lat=91&lng=103'));
C('I', 'พิกัด', 'ลองจิจูดเกิน 180', '181', 400, pt('lat=15&lng=181'));
C('I', 'พิกัด', 'ไม่ใช่ตัวเลข', 'abc', 400, pt('lat=abc&lng=103'));
const bt = (plots) => async () => { weatherUp = true; const r = await send('POST', '/satellite/batch', { plots })(); weatherUp = false; return r; };
C('V', 'หลายแปลง', 'พิกัดถูกต้อง', '1 แปลง', '200 / 1 รายการ', bt([{ plot_id: 1, lat: 15.1, lng: 103.18 }]), (b) => b.count === 1);
C('I', 'หลายแปลง', 'ไม่มีแปลง', '0 แปลง', '200 / 0 รายการ', bt([]), (b) => b.count === 0);
C('I', 'หลายแปลง', 'พิกัดไม่ใช่ตัวเลข', 'abc', '200 / ตัดออก', bt([{ plot_id: 1, lat: 'abc', lng: 103 }]), (b) => b.count === 0);
C('I', 'หลายแปลง', 'พิกัดเกินช่วง', 'lat 999', '200 / ตัดออก', bt([{ plot_id: 1, lat: 999, lng: 103 }]), (b) => b.count === 0);
C('V', 'ภาพดาวเทียมล่าสุด', 'บริการหลักล่ม', '(ไม่ระบุ)', '200 / ใช้ภาพสำรอง', get('/satellite/latest-layer?refresh=1'), (b) => /EOX/.test(b.source));


// ───────────── วัดเวลาตอบสนอง ─────────────
async function load(name, fn, total = 300, conc = 10) {
  for (let i = 0; i < 10; i++) await fn();
  const ms = []; let bad = 0, i = 0; const t0 = Date.now();
  await Promise.all(Array.from({ length: conc }, async () => { while (i++ < total) { const r = await fn(); ms.push(r.ms); if (r.status >= 400) bad++; } }));
  const sec = (Date.now() - t0) / 1000; ms.sort((a, b) => a - b);
  const solo = []; for (let k = 0; k < 30; k++) solo.push((await fn()).ms);
  const r1 = (x) => Math.round(x * 10) / 10;
  return { name, requests: ms.length, concurrency: conc, single: r1(solo.reduce((a, b) => a + b, 0) / solo.length), avg: r1(ms.reduce((a, b) => a + b, 0) / ms.length), p95: r1(ms[Math.ceil(ms.length * 0.95) - 1]), max: r1(ms[ms.length - 1]), rps: r1(ms.length / sec), errors: bad };
}

(async () => {
  const log = console.log; console.log = () => {}; console.warn = () => {};
  const serverErrors = []; console.error = (...a) => serverErrors.push(a.map(String).join(' '));
  req_('./server.js');
  await new Promise((r) => setTimeout(r, 500));
  const out = [];
  for (const c of cases) {
    seen = []; added = []; scenario = null;
    const r = await c.run();
    const want = Number.parseInt(c.expect, 10);
    let ok = r.status === want; let extra = '';
    if (ok && c.check) { try { ok = !!c.check(r.body, r); } catch { ok = false; } }
    if (r.body?.suitability_class) extra = ' / ' + r.body.suitability_class;
    out.push({ id: c.id, module: c.module, kind: c.kind, field: c.field, cls: c.cls, input: c.input, expect: String(c.expect), actual: r.status + extra, message: r.body?.error || '', pass: ok });
    log(`${ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.field}: ${c.cls}  คาด ${c.expect} ได้ ${r.status}${extra}`);
  }
  perfMode = true; const perf = [];
  perf.push(await load('เข้าสู่ระบบ', login('staff01', 'Staff@123', 'staff')));
  perf.push(await load('ลงทะเบียนเกษตรกร', reg()));
  perf.push(await load('ประเมินความเหมาะสมดิน', soil({ plot_id: 1 })));
  perf.push(await load('แผนเก็บเกี่ยว', hv('')));
  perf.push(await load('ส่งคำขอเบิกปุ๋ย', rq()));
  perf.push(await load('ทะเบียนเกษตรกร', get('/farmers')));
  perf.push(await load('รายละเอียดแปลง', get('/plots/1')));
  perf.push(await load('แผนที่แปลง', get('/plots/map')));
  perf.push(await load('พยากรณ์ผลผลิต', yp(11)));
  perf.push(await load('แดชบอร์ด', get('/dashboard/stats')));
  perf.push(await load('ตรวจไฟล์ Excel 1 แถว', pv([row()])));
  const rx = (u) => new RegExp('^' + u.replace(/:\w+/g, '[^/]+') + '$');
  // endpoint ที่ถูกเรียกพร้อมสิทธิ์ (ไม่นับเคสกวาดโทเคนรวม)
  const direct = new Set(hits); const miss = ENDPOINTS.filter(([m, u]) => ![...direct].some((h) => h.startsWith(m + ' ') && rx(u).test(h.slice(m.length + 1))));
  log(`\nครอบคลุม endpoint ${ENDPOINTS.length - miss.length}/${ENDPOINTS.length}`, miss.map((x) => x.join(' ')).join(', '));
  const passed = out.filter((x) => x.pass).length;
  log(`\nผ่าน ${passed}/${out.length} (${(passed / out.length * 100).toFixed(2)}%)`);
  for (const m of [...new Set(out.map((x) => x.module))]) { const a = out.filter((x) => x.module === m); log(`  ${m}: ${a.filter((x) => x.pass).length}/${a.length}`); }
  for (const k of ['V', 'I']) { const a = out.filter((x) => x.kind === k); log(`  ชั้น ${k}: ${a.filter((x) => x.pass).length}/${a.length}`); }
  log('\nเวลาตอบสนอง (ไม่รวมเวลาฐานข้อมูลจริง)');
  perf.forEach((p) => log(`  ${p.name}: ผู้ใช้ 1 คน ${p.single} ms | ผู้ใช้ 10 คนพร้อมกัน เฉลี่ย ${p.avg} ms, P95 ${p.p95} ms, สูงสุด ${p.max} ms, ${p.rps} คำขอ/วินาที, error ${p.errors}`));
  if (serverErrors.length) log('\nข้อผิดพลาดฝั่งเซิร์ฟเวอร์:\n' + [...new Set(serverErrors)].join('\n').slice(0, 1500));
  fs.writeFileSync(path.join(BACKEND, 'ecp-result.json'), JSON.stringify({ date: new Date().toISOString(), passed, total: out.length, endpoints: ENDPOINTS.length, cases: out, perf }, null, 2));
  process.exit(0);
})();
