// 售后工单 ↔ 供应商售后邮箱
//   发：管理员在工单里一键把售后原因 + 附件从「我的售后邮箱」发到该国家的供应商售后邮箱，
//       邮件里必须带 Order #<供应商ID>（供应商靠它认订单）。
//   收：子进程 workers/aftersalesMail.js 定时用 IMAP 收「我的售后邮箱」里供应商的回信，
//       挂到对应工单（待审核），附件一起存；管理员审核通过才转到分销商看得到的沟通记录。
//
// 供应商邮箱只有 BOSS 能填，填了之后任何接口都不再返回（管理员、分销商、BOSS 自己都看不到），
// 只返回「哪些国家已配置」。发送报错里出现的邮箱也会打码。
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const db = require('./db');
const { getSetting, setSetting } = require('./settings');

const UPLOAD_DIR = path.join(__dirname, '..', 'data', 'uploads');
const COUNTRIES = ['美国', '英国', '德国', '法国', '荷兰', '意大利', '西班牙', '波兰'];
const COUNTRY_EN = {
  美国: 'United States', 英国: 'United Kingdom', 德国: 'Germany', 法国: 'France',
  荷兰: 'Netherlands', 意大利: 'Italy', 西班牙: 'Spain', 波兰: 'Poland',
};
const REASON_EN = {
  无理由退货: 'Return request', 产品丢失: 'Product lost', 产品损坏: 'Product damaged',
  配件缺失: 'Missing parts', 其他原因: 'Other issue', 包裹未送达: 'Parcel not delivered',
  申请取消: 'Cancellation request', 无物流信息: 'No tracking information',
};
const MAX_TOTAL_ATTACH = 20 * 1024 * 1024; // 多数邮箱单封上限 25MB，留余量

// ---------- 配置 ----------
const K = {
  address: 'as_mail_address', user: 'as_mail_user', pass: 'as_mail_pass',
  smtpHost: 'as_smtp_host', smtpPort: 'as_smtp_port', smtpSecure: 'as_smtp_secure',
  imapHost: 'as_imap_host', imapPort: 'as_imap_port', imapSecure: 'as_imap_secure',
  suppliers: 'supplier_aftersales_emails', lastRun: 'as_imap_last_run',
};

function getConfig() {
  const address = (getSetting(K.address) || '').trim();
  return {
    address,
    user: (getSetting(K.user) || '').trim() || address,
    pass: getSetting(K.pass) || '',
    smtpHost: (getSetting(K.smtpHost) || '').trim(),
    smtpPort: Number(getSetting(K.smtpPort)) || 465,
    smtpSecure: getSetting(K.smtpSecure) !== '0',
    imapHost: (getSetting(K.imapHost) || '').trim(),
    imapPort: Number(getSetting(K.imapPort)) || 993,
    imapSecure: getSetting(K.imapSecure) !== '0',
  };
}
const canSend = (c = getConfig()) => !!(c.address && c.user && c.pass && c.smtpHost);
const canReceive = (c = getConfig()) => !!(c.address && c.user && c.pass && c.imapHost);

// 给 BOSS 的设置页：密码只回「已设置」，供应商邮箱只回哪些国家配了
function publicConfig() {
  const c = getConfig();
  let lastRun = null;
  try { lastRun = JSON.parse(getSetting(K.lastRun) || 'null'); } catch { /* ignore */ }
  return {
    address: c.address, user: getSetting(K.user) || '', pass_set: !!c.pass,
    smtp_host: c.smtpHost, smtp_port: c.smtpPort, smtp_secure: c.smtpSecure,
    imap_host: c.imapHost, imap_port: c.imapPort, imap_secure: c.imapSecure,
    countries: COUNTRIES,
    supplier_configured: COUNTRIES.filter(ct => !!supplierEmailFor(ct)),
    last_run: lastRun,
  };
}

function saveConfig(body) {
  const str = (v) => String(v ?? '').trim();
  if (body.address !== undefined) setSetting(K.address, str(body.address));
  if (body.user !== undefined) setSetting(K.user, str(body.user));
  if (body.pass !== undefined && body.pass !== '') setSetting(K.pass, String(body.pass));
  if (body.smtp_host !== undefined) setSetting(K.smtpHost, str(body.smtp_host));
  if (body.smtp_port !== undefined) setSetting(K.smtpPort, Number(body.smtp_port) || 465);
  if (body.smtp_secure !== undefined) setSetting(K.smtpSecure, body.smtp_secure ? '1' : '0');
  if (body.imap_host !== undefined) setSetting(K.imapHost, str(body.imap_host));
  if (body.imap_port !== undefined) setSetting(K.imapPort, Number(body.imap_port) || 993);
  if (body.imap_secure !== undefined) setSetting(K.imapSecure, body.imap_secure ? '1' : '0');
}

function supplierEmails() {
  try { return JSON.parse(getSetting(K.suppliers) || '{}') || {}; } catch { return {}; }
}
function supplierEmailFor(country) {
  return (supplierEmails()[country] || '').trim();
}
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
// updates: { 德国: 'x@y.com' }；'' = 清除；没传的国家不动
function saveSupplierEmails(updates) {
  const cur = supplierEmails();
  for (const [country, v] of Object.entries(updates || {})) {
    if (!COUNTRIES.includes(country) || v === undefined || v === null) continue;
    const e = String(v).trim();
    if (!e) { delete cur[country]; continue; }
    if (!EMAIL_RE.test(e)) throw Object.assign(new Error(`${country} 的邮箱格式不对`), { status: 400 });
    cur[country] = e;
  }
  setSetting(K.suppliers, JSON.stringify(cur));
}
// 所有供应商邮箱（小写）→ 国家列表；收信时只认这些发件人
function supplierSenderMap() {
  const m = new Map();
  for (const [country, e] of Object.entries(supplierEmails())) {
    const k = String(e).trim().toLowerCase();
    if (!k) continue;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(country);
  }
  return m;
}
// 报错信息里可能带收件人邮箱（如 550 user unknown <x@y>），打码后才给前端
function maskSupplierEmails(text) {
  let s = String(text || '');
  for (const e of Object.values(supplierEmails())) {
    if (e) s = s.split(e).join('***');
  }
  return s;
}

// 供应商回信里去掉供应商品牌：「B2B dropXL」「dropXL」「vidaXL」字样，
// 以及带 dropxl / vidaxl 的网址、邮箱整段（如 vidaXL 零件清单 documents.vidaxl.com/?token=…、图片上传链接）
function stripDropxl(text) {
  return String(text || '')
    .replace(/\S*(dropxl|vidaxl)\S*\.[a-z]{2,4}\b\S*/gi, '')
    .replace(/\bB2B[\s-]*drop[\s-]*xl\b/gi, '')
    .replace(/drop[\s-]*xl/gi, '')
    .replace(/vida[\s-]*xl/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([,.:;!?)）])/g, '$1')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .trim();
}

// 去掉回信里引用的我们原邮件（里面有收发件人等信息），只留供应商新写的内容
function stripQuoted(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const cut = lines.findIndex(l => (
    /^\s*>/.test(l)
    || /^\s*On .+wrote:\s*$/i.test(l)
    || /^\s*(Am|Op|Le|Il|El|W dniu) .+(schrieb|schreef|a écrit|ha scritto|escribió|napisał).*:\s*$/i.test(l)
    || /^\s*-{2,}\s*(Original Message|Ursprüngliche Nachricht|Oorspronkelijk bericht|Message d'origine|原始邮件)/i.test(l)
    || /^\s*(From|Von|Van|De|Da|Od|发件人)\s*:/i.test(l)
    || /^_{10,}\s*$/.test(l)
  ));
  const kept = (cut >= 0 ? lines.slice(0, cut) : lines).join('\n').trim();
  return kept || String(text || '').trim();
}

// 供应商回信默认只显示「核心内容」= 供应商最新写的那一段，其余上下文（往来记录、logo、页脚、工单号）收起。
// 供应商工单系统（Zendesk 一类）的格式：「##- Please type your reply above this line -##」+ logo，
// 然后每条回复用一行 ----- 隔开、开头一行「姓名, Dec 13, 2026, 08:41 GMT+1」，最新的在最前。
// 认出这种格式就取最新一条（去掉姓名时间行，保留它的 Attachment(s) 附件列表）；认不出就按普通邮件去掉引用。
const ZD_HEADER = /^[^\n,]{1,60},\s+.{0,40}\b\d{4}\b.{0,10}\d{1,2}:\d{2}.{0,20}$/;
function extractCore(text) {
  let s = String(text || '').replace(/\r\n/g, '\n')
    .replace(/^.*##-.*above this line.*-##.*$/gim, '')
    .replace(/<img[^>]*>/gi, '');
  let core = null;
  for (const b of s.split(/\n[ \t]*-{10,}[ \t]*(?=\n)/)) {
    const lines = b.replace(/^\s*\n/, '').split('\n');
    if (ZD_HEADER.test((lines[0] || '').trim())) { core = lines.slice(1).join('\n'); break; }
  }
  if (core === null) core = stripQuoted(s);
  return core
    .replace(/^\s*This email is a service from.*$/gim, '')
    .replace(/^\s*\[[A-Z0-9]{4,10}-[A-Z0-9]{4,10}\]\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------- 发 ----------
const Q_TICKET = db.prepare(`
  SELECT t.*, po.dropxl_order_id AS po_supplier_id
  FROM aftersales_tickets t
  LEFT JOIN purchase_orders po ON po.order_no = t.order_no AND po.user_id = t.user_id
  WHERE t.id = ?
`);
function supplierIdOf(t) {
  return String(t.supplier_order_id || t.po_supplier_id || '').trim();
}
const orderTag = (sid) => `Order #${sid}`;

// 工单里分销商提供的文件：建单附件 + 分销商自己在沟通里发的附件（不含管理员发的、已撤回的）
function distributorAttachments(ticketId) {
  return db.prepare(`
    SELECT a.id, a.filename, a.original_name, a.mimetype, a.size
    FROM aftersales_attachments a
    LEFT JOIN aftersales_messages m ON m.id = a.message_id
    WHERE a.ticket_id = ? AND (a.message_id IS NULL OR (m.is_admin = 0 AND COALESCE(m.recalled, 0) = 0))
    ORDER BY a.id
  `).all(ticketId);
}

function defaultBody(t, sid) {
  const lines = [
    'Hello,',
    '',
    'We would like to request after-sales support for the following order.',
    '',
    orderTag(sid),
    `Country: ${COUNTRY_EN[t.country] || t.country || '-'}`,
    `Issue: ${REASON_EN[t.reason] || t.reason || '-'}`,
    '',
    'Details:',
    String(t.description || '').trim() || '-',
    '',
    `Please keep "${orderTag(sid)}" in the subject when replying. Thank you.`,
    '',
    'Best regards',
  ];
  return lines.join('\n');
}

// 供应商最新一封回信：一键发信时回复到它的线程（不另起新邮件）
const Q_LATEST_REPLY = db.prepare(`
  SELECT id, message_id, raw_subject, subject, references_hdr, created_at
  FROM aftersales_supplier_mails WHERE ticket_id = ? AND direction = 'in'
  ORDER BY created_at DESC, id DESC LIMIT 1
`);
function replySubject(t, sid, latest) {
  const base = `After-sales request - ${orderTag(sid)} [Ref AS${t.id}]`;
  if (!latest) return base;
  let subj = String(latest.raw_subject || latest.subject || '').trim() || base;
  // 供应商只认 Order #供应商ID，回复时也保证主题里有
  if (!subj.includes(orderTag(sid))) subj = `${subj} ${orderTag(sid)}`;
  if (!/\[Ref:?\s*AS\d+\]/i.test(subj)) subj = `${subj} [Ref AS${t.id}]`;
  return /^(re|aw|antw|r|sv)\s*:/i.test(subj) ? subj : `Re: ${subj}`;
}

// 一键发送前的预览（管理员可改正文、勾选附件、补供应商ID）
function preview(ticketId) {
  const t = Q_TICKET.get(ticketId);
  if (!t) throw Object.assign(new Error('工单不存在'), { status: 404 });
  const sid = supplierIdOf(t);
  const latest = Q_LATEST_REPLY.get(t.id);
  const problems = [];
  if (!canSend()) problems.push('BOSS 还没在「系统设置 → 售后邮箱」配置发件邮箱');
  if (!supplierEmailFor(t.country)) problems.push(`BOSS 还没配置「${t.country || '该国家'}」的供应商售后邮箱`);
  return {
    country: t.country,
    supplier_order_id: sid,
    subject: sid ? replySubject(t, sid, latest) : '',
    reply_to: latest ? { id: latest.id, created_at: latest.created_at, subject: latest.subject } : null,
    body: sid ? defaultBody(t, sid) : '',
    attachments: distributorAttachments(t.id).map(({ filename, ...a }) => a),
    problems,
  };
}

async function sendToSupplier(ticketId, { body, attachmentIds, supplierOrderId, admin }) {
  const t = Q_TICKET.get(ticketId);
  if (!t) throw Object.assign(new Error('工单不存在'), { status: 404 });
  const c = getConfig();
  if (!canSend(c)) throw Object.assign(new Error('BOSS 还没在「系统设置 → 售后邮箱」配置发件邮箱'), { status: 400 });
  const to = supplierEmailFor(t.country);
  if (!to) throw Object.assign(new Error(`还没配置「${t.country || '该国家'}」的供应商售后邮箱，请联系 BOSS`), { status: 400 });

  const manual = String(supplierOrderId || '').trim();
  if (manual && manual !== String(t.supplier_order_id || '')) {
    db.prepare('UPDATE aftersales_tickets SET supplier_order_id = ? WHERE id = ?').run(manual, t.id);
    t.supplier_order_id = manual;
  }
  const sid = supplierIdOf(t);
  if (!sid) throw Object.assign(new Error('该订单没有供应商ID，请先填写供应商订单号'), { status: 400 });

  let text = String(body || '').trim() || defaultBody(t, sid);
  // 供应商只认 Order #<供应商ID>，正文里没有就补到最前面
  if (!text.includes(orderTag(sid))) text = `${orderTag(sid)}\n\n${text}`;
  // 供应商回过信 → 回复他最新那封（In-Reply-To / References 指向它），不另起新邮件
  const latest = Q_LATEST_REPLY.get(t.id);
  const subject = replySubject(t, sid, latest);
  const threadHeaders = {};
  if (latest?.message_id) {
    threadHeaders.inReplyTo = latest.message_id;
    threadHeaders.references = [...String(latest.references_hdr || '').split(/\s+/).filter(Boolean), latest.message_id];
  }

  const allowed = new Map(distributorAttachments(t.id).map(a => [a.id, a]));
  const ids = Array.isArray(attachmentIds) ? attachmentIds.map(Number) : [...allowed.keys()];
  const files = ids.map(id => allowed.get(id)).filter(Boolean);
  let total = 0;
  const attachments = [];
  for (const a of files) {
    const p = path.join(UPLOAD_DIR, a.filename);
    if (!fs.existsSync(p)) continue;
    total += fs.statSync(p).size;
    attachments.push({ filename: a.original_name || a.filename, path: p, contentType: a.mimetype || undefined });
  }
  if (total > MAX_TOTAL_ATTACH) throw Object.assign(new Error(`附件合计 ${(total / 1048576).toFixed(1)}MB，超过 20MB，请少选几个`), { status: 400 });

  const domain = (c.address.split('@')[1] || 'localhost').replace(/[^\w.-]/g, '');
  const messageId = `<as${t.id}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}@${domain}>`;
  const transporter = nodemailer.createTransport({
    host: c.smtpHost, port: c.smtpPort, secure: c.smtpSecure,
    auth: { user: c.user, pass: c.pass },
    connectionTimeout: 20000, greetingTimeout: 20000,
  });
  try {
    await transporter.sendMail({ from: c.address, to, subject, text, attachments, messageId, ...threadHeaders });
  } catch (e) {
    throw Object.assign(new Error('发送失败：' + maskSupplierEmails(e.message || e)), { status: 502 });
  } finally {
    transporter.close();
  }

  db.transaction(() => {
    db.prepare(`
      INSERT INTO aftersales_supplier_mails (ticket_id, direction, message_id, subject, body, status, author)
      VALUES (?, 'out', ?, ?, ?, 'sent', ?)
    `).run(t.id, messageId, subject, text + (attachments.length ? `\n\n[附件 ${attachments.length} 个：${attachments.map(a => a.filename).join('、')}]` : ''), admin || '');
    db.prepare("UPDATE aftersales_tickets SET status = CASE WHEN status = 'pending' THEN 'processing' ELSE status END, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(t.id);
  })();
  return { supplier_order_id: sid, attachments: attachments.length, replied: !!latest };
}

// ---------- 审核供应商回信 ----------
function mailsForTicket(ticketId) {
  const mails = db.prepare(`
    SELECT id, direction, subject, body, full_body, status, author, reviewed_at, created_at
    FROM aftersales_supplier_mails WHERE ticket_id = ? ORDER BY created_at ASC, id ASC
  `).all(ticketId);
  const files = db.prepare('SELECT id, mail_id, original_name, mimetype, size FROM aftersales_supplier_files WHERE ticket_id = ?').all(ticketId);
  for (const m of mails) m.files = files.filter(f => f.mail_id === m.id);
  return mails;
}

function refreshPending(ticketId) {
  db.prepare(`
    UPDATE aftersales_tickets SET supplier_pending =
      (SELECT COUNT(*) FROM aftersales_supplier_mails WHERE ticket_id = ? AND direction = 'in' AND status = 'pending')
    WHERE id = ?
  `).run(ticketId, ticketId);
}

// 审核通过：把（可修改过的）内容 + 选中的附件作为一条管理员消息发到分销商的沟通记录
function approveReply(mailId, { content, fileIds, admin }) {
  const m = db.prepare("SELECT * FROM aftersales_supplier_mails WHERE id = ? AND direction = 'in'").get(mailId);
  if (!m) throw Object.assign(new Error('回信不存在'), { status: 404 });
  if (m.status !== 'pending') throw Object.assign(new Error('这封回信已经审核过了'), { status: 400 });
  const files = db.prepare('SELECT * FROM aftersales_supplier_files WHERE mail_id = ?').all(m.id);
  const ids = Array.isArray(fileIds) ? new Set(fileIds.map(Number)) : new Set(files.map(f => f.id));
  const chosen = files.filter(f => ids.has(f.id));
  const text = stripDropxl(content === undefined ? m.body : String(content));
  if (!text.trim() && !chosen.length) throw Object.assign(new Error('内容和附件不能都为空'), { status: 400 });
  return db.transaction(() => {
    const msgId = db.prepare('INSERT INTO aftersales_messages (ticket_id, author, is_admin, content) VALUES (?, ?, 1, ?)')
      .run(m.ticket_id, admin, text).lastInsertRowid;
    const ins = db.prepare('INSERT INTO aftersales_attachments (ticket_id, message_id, filename, original_name, mimetype, size) VALUES (?, ?, ?, ?, ?, ?)');
    for (const f of chosen) ins.run(m.ticket_id, msgId, f.filename, f.original_name, f.mimetype, f.size);
    db.prepare("UPDATE aftersales_supplier_mails SET status = 'approved', author = ?, reviewed_at = CURRENT_TIMESTAMP, relayed_message_id = ? WHERE id = ?")
      .run(admin, msgId, m.id);
    db.prepare('UPDATE aftersales_tickets SET has_new_message = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(m.ticket_id);
    refreshPending(m.ticket_id);
    return msgId;
  })();
}

function rejectReply(mailId, admin) {
  const m = db.prepare("SELECT id, ticket_id, status FROM aftersales_supplier_mails WHERE id = ? AND direction = 'in'").get(mailId);
  if (!m) throw Object.assign(new Error('回信不存在'), { status: 404 });
  if (m.status !== 'pending') throw Object.assign(new Error('这封回信已经审核过了'), { status: 400 });
  db.prepare("UPDATE aftersales_supplier_mails SET status = 'rejected', author = ?, reviewed_at = CURRENT_TIMESTAMP WHERE id = ?").run(admin, m.id);
  refreshPending(m.ticket_id);
}

// ---------- 收（子进程） ----------
const POLL_MS = 3 * 60 * 1000;
let worker = null;
let waiters = [];

function fetchNow() {
  return new Promise((resolve) => {
    if (!canReceive()) return resolve({ ok: false, error: '售后邮箱的 IMAP 还没配置' });
    waiters.push(resolve);
    if (worker) return;
    const { fork } = require('child_process');
    worker = fork(path.join(__dirname, 'workers', 'aftersalesMail.js'));
    let result = null;
    worker.on('message', (msg) => { if (msg?.type === 'done' || msg?.type === 'error') result = msg; });
    worker.on('exit', () => {
      worker = null;
      const r = result?.type === 'done' ? { ok: true, ...result.result } : { ok: false, error: maskSupplierEmails(result?.error || '收信进程异常退出') };
      try { setSetting(K.lastRun, JSON.stringify({ at: new Date().toISOString(), ...r })); } catch { /* ignore */ }
      if (r.ok && r.matched) console.log(`[as-mail] 收到 ${r.matched} 封供应商回信`);
      if (!r.ok) console.error('[as-mail] 收信失败:', r.error);
      const ws = waiters; waiters = [];
      ws.forEach(fn => fn(r));
    });
    worker.send({ type: 'start' });
  });
}

let timer = null;
function startPoller() {
  if (timer) return;
  timer = setInterval(() => { if (canReceive()) fetchNow(); }, POLL_MS);
  timer.unref?.();
}

// 旧版收进来的回信（存的是整封）：原文挪到 full_body，正文重算成核心内容
try {
  const old = db.prepare("SELECT id, body FROM aftersales_supplier_mails WHERE direction = 'in' AND full_body IS NULL").all();
  const up = db.prepare('UPDATE aftersales_supplier_mails SET full_body = ?, body = ? WHERE id = ?');
  db.transaction(() => { for (const r of old) up.run(stripDropxl(r.body || ''), stripDropxl(extractCore(r.body)), r.id); })();
  // 还带 vidaXL / dropXL 字样的旧回信（含附件名）再过一遍
  const dirty = db.prepare(`SELECT id, subject, body, full_body FROM aftersales_supplier_mails WHERE direction = 'in'
    AND (body LIKE '%vidaxl%' OR full_body LIKE '%vidaxl%' OR subject LIKE '%vidaxl%' OR body LIKE '%dropxl%' OR full_body LIKE '%dropxl%' OR subject LIKE '%dropxl%')`).all();
  const up2 = db.prepare('UPDATE aftersales_supplier_mails SET subject = ?, body = ?, full_body = ? WHERE id = ?');
  const files = db.prepare("SELECT id, original_name FROM aftersales_supplier_files WHERE original_name LIKE '%vidaxl%' OR original_name LIKE '%dropxl%'").all();
  const upf = db.prepare('UPDATE aftersales_supplier_files SET original_name = ? WHERE id = ?');
  db.transaction(() => {
    for (const r of dirty) up2.run(stripDropxl(r.subject), stripDropxl(r.body), stripDropxl(r.full_body), r.id);
    for (const f of files) upf.run(stripDropxl(f.original_name) || 'attachment', f.id);
  })();
} catch (e) { console.error('[as-mail] 旧回信整理失败', e.message); }

module.exports = {
  COUNTRIES, getConfig, publicConfig, saveConfig, saveSupplierEmails, supplierSenderMap,
  canSend, canReceive, preview, sendToSupplier, mailsForTicket, approveReply, rejectReply,
  refreshPending, fetchNow, stripDropxl, stripQuoted, extractCore, startPoller, maskSupplierEmails, UPLOAD_DIR,
};
