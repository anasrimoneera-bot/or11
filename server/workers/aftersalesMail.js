// 收取供应商售后回信的子进程（IMAP 网络慢 / 大附件解析不占主进程）。
// 只收「我的售后邮箱」里发件人是已配置供应商邮箱的邮件，按以下顺序挂到工单：
//   1. 回信头 In-Reply-To / References 里带我们发出去那封的 Message-ID
//   2. 主题/正文里的 [Ref AS<工单号>]
//   3. 主题/正文里的 Order #<供应商ID> → 该供应商ID 最近的工单
// 挂上的回信状态为 pending（待管理员审核），附件存到 data/uploads 并记到 aftersales_supplier_files。
// 收信进度按 IMAP UID 记在 settings（as_imap_last_uid），首次只收最近 14 天。
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
// imapflow 用 globalThis.crypto.getRandomValues，Node 18 没有这个全局对象（Node 19+ 才默认有）
if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const db = require('../db');
const { getSetting, setSetting } = require('../settings');
const M = require('../aftersalesMail');

const FIRST_DAYS = 14;
const MAX_MAIL_BYTES = 40 * 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

const Q_BY_MSGID = db.prepare("SELECT ticket_id FROM aftersales_supplier_mails WHERE direction = 'out' AND message_id = ?");
const Q_EXISTS = db.prepare('SELECT 1 FROM aftersales_supplier_mails WHERE message_id = ?');
const Q_TICKET = db.prepare('SELECT id FROM aftersales_tickets WHERE id = ?');
const Q_BY_SUPPLIER_ID = db.prepare(`
  SELECT t.id FROM aftersales_tickets t
  LEFT JOIN purchase_orders po ON po.order_no = t.order_no AND po.user_id = t.user_id
  WHERE t.supplier_order_id IN (?, ?, ?) OR po.dropxl_order_id IN (?, ?, ?)
  ORDER BY (t.status IN ('completed', 'cancelled')), t.created_at DESC LIMIT 1
`);

function findTicket(parsed) {
  const ids = [];
  const push = (v) => { for (const x of [].concat(v || [])) String(x).match(/<[^>]+>/g)?.forEach(i => ids.push(i)); };
  push(parsed.inReplyTo);
  push(parsed.references);
  for (const id of ids) {
    const r = Q_BY_MSGID.get(id);
    if (r) return r.ticket_id;
  }
  const hay = `${parsed.subject || ''}\n${parsed.text || ''}`;
  const ref = hay.match(/\[Ref:?\s*AS(\d+)\]/i);
  if (ref && Q_TICKET.get(Number(ref[1]))) return Number(ref[1]);
  const om = hay.match(/Order\s*#\s*([A-Za-z0-9-]+)/i);
  if (om) {
    const raw = om[1];
    const digits = raw.replace(/^\D+/, '');
    const withPrefix = /^\d+$/.test(raw) ? `B2BDS${raw}` : raw;
    const r = Q_BY_SUPPLIER_ID.get(raw, digits, withPrefix, raw, digits, withPrefix);
    if (r) return r.id;
  }
  return null;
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

function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n').trim();
}

function saveAttachment(a) {
  const ext = path.extname(a.filename || '') || '';
  const name = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`;
  fs.writeFileSync(path.join(M.UPLOAD_DIR, name), a.content);
  return name;
}

function storeReply(ticketId, parsed) {
  const body = M.stripDropxl(stripQuoted(parsed.text || htmlToText(parsed.html)));
  // 有的邮件客户端回信只带 In-Reply-To 不带 References，这时拿 In-Reply-To 接上线程
  const refs = [].concat(parsed.references || parsed.inReplyTo || []).join(' ');
  // 签名里的小 logo 这类内嵌图片不要；PDF / 正常图片附件都收
  const atts = (parsed.attachments || []).filter(a => a.content && a.size <= MAX_FILE_BYTES
    && !(a.contentDisposition === 'inline' && a.related && a.size < 30 * 1024));
  db.transaction(() => {
    const mailId = db.prepare(`
      INSERT INTO aftersales_supplier_mails (ticket_id, direction, message_id, subject, body, status, created_at, raw_subject, references_hdr)
      VALUES (?, 'in', ?, ?, ?, 'pending', ?, ?, ?)
    `).run(ticketId, parsed.messageId, M.stripDropxl(parsed.subject || ''), body,
      (parsed.date || new Date()).toISOString().replace('T', ' ').slice(0, 19), parsed.subject || '', refs).lastInsertRowid;
    const ins = db.prepare('INSERT INTO aftersales_supplier_files (mail_id, ticket_id, filename, original_name, mimetype, size) VALUES (?, ?, ?, ?, ?, ?)');
    for (const a of atts) {
      ins.run(mailId, ticketId, saveAttachment(a), M.stripDropxl(a.filename || '') || 'attachment', a.contentType || 'application/octet-stream', a.size);
    }
    db.prepare('UPDATE aftersales_tickets SET admin_unread = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(ticketId);
    M.refreshPending(ticketId);
  })();
}

async function run() {
  const c = M.getConfig();
  const senders = M.supplierSenderMap();
  const result = { scanned: 0, matched: 0, unmatched: 0 };
  if (!senders.size) return result;
  const client = new ImapFlow({
    host: c.imapHost, port: c.imapPort, secure: c.imapSecure,
    auth: { user: c.user, pass: c.pass }, logger: false,
  });
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const mb = client.mailbox;
      let last = Number(getSetting('as_imap_last_uid')) || 0;
      if (String(mb.uidValidity) !== String(getSetting('as_imap_uidvalidity') || '')) {
        last = 0;
        setSetting('as_imap_uidvalidity', String(mb.uidValidity));
      }
      let uids = last
        ? await client.search({ uid: `${last + 1}:*` }, { uid: true })
        : await client.search({ since: new Date(Date.now() - FIRST_DAYS * 86400000) }, { uid: true });
      uids = (uids || []).filter(u => u > last).sort((a, b) => a - b);
      if (!uids.length) return result;

      // 先只拿信封，筛出供应商发来的再下载正文
      const wanted = [];
      for await (const msg of client.fetch(uids.join(','), { envelope: true, size: true }, { uid: true })) {
        result.scanned++;
        const from = (msg.envelope?.from?.[0]?.address || '').toLowerCase();
        if (senders.has(from) && (msg.size || 0) <= MAX_MAIL_BYTES) wanted.push(msg.uid);
      }
      for (const uid of wanted) {
        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
        if (!msg?.source) continue;
        const parsed = await simpleParser(msg.source);
        if (!parsed.messageId) parsed.messageId = `<imap-${mb.uidValidity}-${uid}@as>`;
        if (Q_EXISTS.get(parsed.messageId)) continue;
        const ticketId = findTicket(parsed);
        if (!ticketId) { result.unmatched++; continue; }
        storeReply(ticketId, parsed);
        result.matched++;
      }
      setSetting('as_imap_last_uid', String(uids[uids.length - 1]));
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return result;
}

if (require.main === module) {
  process.on('message', async (msg) => {
    if (msg?.type !== 'start') return;
    try {
      const result = await run();
      process.send({ type: 'done', result });
    } catch (e) {
      process.send({ type: 'error', error: String(e.message || e) });
    }
    setTimeout(() => process.exit(0), 50);
  });
}

module.exports = { run, findTicket, stripQuoted, storeReply };
