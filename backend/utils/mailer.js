const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const nodemailer = require('nodemailer');

let cachedTransporter = null;
let cachedTransporterKey = null;

function isSmtpConfigured() {
  return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
}

function getTransporter() {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(process.env.SMTP_PORT || 465);
  const secure = process.env.SMTP_SECURE !== undefined
    ? process.env.SMTP_SECURE === 'true'
    : port === 465;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const key = `${host}|${port}|${secure}|${user}`;

  if (cachedTransporter && cachedTransporterKey === key) {
    return cachedTransporter;
  }
  if (cachedTransporter) {
    try { cachedTransporter.close(); } catch { /* ignore */ }
  }

  cachedTransporter = nodemailer.createTransport({
    host,
    port,
    secure,
    pool: true,
    maxConnections: 3,
    connectionTimeout: Number(process.env.SMTP_CONNECT_TIMEOUT_MS || 10000),
    greetingTimeout: Number(process.env.SMTP_GREETING_TIMEOUT_MS || 10000),
    socketTimeout: Number(process.env.SMTP_SOCKET_TIMEOUT_MS || 15000),
    auth: { user, pass },
  });
  cachedTransporterKey = key;
  return cachedTransporter;
}

function esc(v) {
  return String(v ?? '-').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

function buildRequisitionEmailHtml(payload) {
  const urgentBanner = payload.isUrgent
    ? `<div style="background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;padding:10px 14px;border-radius:8px;font-weight:700;margin-bottom:14px;">
         คำขอเร่งด่วน (URGENT) — กรุณาตรวจสอบและพิจารณาอนุมัติโดยเร็ว
       </div>`
    : '';

  const itemRows = (payload.items || [])
    .map(
      (it, idx) => `
      <tr>
        <td style="border:1px solid #cbd5e1;padding:7px 10px;text-align:center;">${idx + 1}</td>
        <td style="border:1px solid #cbd5e1;padding:7px 10px;font-weight:600;">${esc(it.name)}</td>
        <td style="border:1px solid #cbd5e1;padding:7px 10px;text-align:center;">${esc(it.qty)} ${esc(it.unit || '')}</td>
        <td style="border:1px solid #cbd5e1;padding:7px 10px;">${esc(it.note || '-')}</td>
      </tr>`
    )
    .join('');

  const staffUrl = process.env.STAFF_PORTAL_URL || 'http://localhost:4200/farmer-wizard?tab=requests';

  return `
    <div style="font-family:Sarabun,Tahoma,Arial,sans-serif;max-width:640px;margin:0 auto;color:#0f172a;line-height:1.6;">
      <div style="background:#14532d;color:#ffffff;padding:18px 22px;border-radius:12px 12px 0 0;">
        <div style="font-size:18px;font-weight:700;">ระบบบริหารจัดการพื้นที่ปลูกอ้อย (SCMS-BRS)</div>
        <div style="font-size:13px;opacity:0.9;">แจ้งเตือนคำขอเบิกปุ๋ยและวัสดุปรับปรุงดินจากเกษตรกร</div>
      </div>
      <div style="border:1px solid #e2e8f0;border-top:none;padding:20px 22px;border-radius:0 0 12px 12px;background:#ffffff;">
        ${urgentBanner}
        <p style="margin:0 0 12px;">เรียน เจ้าหน้าที่ผู้ดูแลโซน <strong>${esc(payload.zoneCode || '-')}</strong>,</p>
        <p style="margin:0 0 14px;">มีเกษตรกรคู่สัญญาส่งคำขอเบิกปุ๋ย/วัสดุปรับปรุงดินเข้ามาใหม่จากพอร์ทัลชาวไร่ โดยมีรายละเอียดดังนี้:</p>

        <table style="width:100%;border-collapse:collapse;margin-bottom:14px;font-size:14px;">
          <tr><td style="padding:5px 0;color:#64748b;width:150px;">เกษตรกร:</td><td style="padding:5px 0;font-weight:700;">${esc(payload.farmerName)} (โควตา ${esc(payload.quotaCode)})</td></tr>
          <tr><td style="padding:5px 0;color:#64748b;">รหัสแปลง / พื้นที่:</td><td style="padding:5px 0;"><strong>${esc(payload.plotCode)}</strong> (${esc(payload.areaRai)} ไร่)</td></tr>
          <tr><td style="padding:5px 0;color:#64748b;">โซน / ที่ตั้ง:</td><td style="padding:5px 0;">โซน <strong>${esc(payload.zoneCode || '-')}</strong> · ต.${esc(payload.subdistrict || '-')} อ.${esc(payload.district || '-')}</td></tr>
          <tr><td style="padding:5px 0;color:#64748b;">ผลประเมินดิน:</td><td style="padding:5px 0;">ระดับ <strong>${esc(payload.suitabilityLevel || '-')}</strong> (${esc(payload.totalScore ?? '-')}/100)</td></tr>
          ${payload.farmerNote ? `<tr><td style="padding:5px 0;color:#64748b;">หมายเหตุเกษตรกร:</td><td style="padding:5px 0;">${esc(payload.farmerNote)}</td></tr>` : ''}
        </table>

        <div style="font-weight:700;margin-bottom:6px;color:#14532d;">รายการปุ๋ย/วัสดุที่ขอเบิก:</div>
        <table style="width:100%;border-collapse:collapse;font-size:13.5px;margin-bottom:18px;">
          <thead>
            <tr style="background:#f1f5f9;">
              <th style="border:1px solid #cbd5e1;padding:7px 10px;width:44px;">#</th>
              <th style="border:1px solid #cbd5e1;padding:7px 10px;text-align:left;">รายการ</th>
              <th style="border:1px solid #cbd5e1;padding:7px 10px;width:120px;">จำนวน</th>
              <th style="border:1px solid #cbd5e1;padding:7px 10px;text-align:left;">หมายเหตุ</th>
            </tr>
          </thead>
          <tbody>${itemRows}</tbody>
        </table>

        <div style="text-align:center;margin:20px 0 6px;">
          <a href="${staffUrl}" style="display:inline-block;background:#15803d;color:#ffffff;text-decoration:none;padding:11px 22px;border-radius:8px;font-weight:700;">
            เปิดดูและอนุมัติคำขอในระบบ SCMS-BRS
          </a>
        </div>
      </div>
    </div>
  `;
}

async function sendRequisitionAlertEmails(recipients, payload) {
  const validEmails = [...new Set((recipients || []).map((r) => String(r.Email || '').trim()).filter(Boolean))];
  if (!validEmails.length) {
    return { status: 'NO_RECIPIENTS', sentCount: 0, recipients: [] };
  }

  if (!isSmtpConfigured()) {
    console.log(
      `[mailer] SMTP not configured in backend/.env — skipped real email to ${validEmails.join(', ')} (Bell notification created)`
    );
    return { status: 'SKIPPED_NO_SMTP', sentCount: 0, recipients: validEmails };
  }

  const urgentPrefix = payload.isUrgent ? '[เร่งด่วน] ' : '';
  const subject = `${urgentPrefix}คำขอเบิกปุ๋ย/วัสดุ โซน ${payload.zoneCode || '-'} - ${payload.farmerName} (แปลง ${payload.plotCode})`;
  const html = buildRequisitionEmailHtml(payload);
  const from = process.env.SMTP_FROM || `"SCMS-BRS น้ำตาลบุรีรัมย์" <${process.env.SMTP_USER}>`;

  try {
    const transporter = getTransporter();
    await transporter.sendMail({
      from,
      to: validEmails.join(', '),
      subject,
      html,
    });
    console.log(`[mailer] Sent requisition email to ${validEmails.join(', ')}`);
    return { status: 'SENT', sentCount: validEmails.length, recipients: validEmails };
  } catch (err) {
    console.error('[mailer] Failed to send email:', err.message);
    return { status: 'FAILED', sentCount: 0, recipients: validEmails, error: err.message };
  }
}

module.exports = {
  isSmtpConfigured,
  sendRequisitionAlertEmails,
};
