const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const db = require('../db');
const { attachOrderSkus } = require('../orderSkus');
const { authRequired, authOrTicket, signTicket } = require('../middleware/auth');

const router = express.Router();

function recallMessage(id) {
  db.transaction(() => {
    db.prepare("UPDATE aftersales_messages SET recalled = 1, content = '' WHERE id = ?").run(id);
    db.prepare('DELETE FROM aftersales_attachments WHERE message_id = ?').run(id);
  })();
}

const UPLOAD_DIR = path.join(__dirname, '..', '..', 'data', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
    cb(null, name);
  },
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

// 管理员备注 / 管理员侧未读标记仅供管理员内部使用，不返回给分销商
const forDistributor = ({ admin_note, admin_unread, supplier_order_id, supplier_pending, _po_id, _po_country, ...t }) => t;
// 工单列表附关联订单的 SKU 商品主图（sku_images）：按订单号唯一索引点查本人订单，只取 id/国家
const Q_TICKET_ORDER = db.prepare('SELECT id, country FROM purchase_orders WHERE order_no = ? AND user_id = ?');

router.get('/', authRequired, (req, res) => {
  const { q, status, country, limit = 20, offset = 0 } = req.query;
  const conds = ['user_id = ?'];
  const args = [req.user.id];
  if (status && status !== 'all') { conds.push('status = ?'); args.push(status); }
  if (country) { conds.push('country = ?'); args.push(country); }
  if (q) {
    conds.push('(order_no LIKE ? OR title LIKE ? OR description LIKE ?)');
    args.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const where = 'WHERE ' + conds.join(' AND ');
  const rows = db.prepare(`SELECT * FROM aftersales_tickets ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, Number(limit), Number(offset));
  const total = db.prepare(`SELECT COUNT(*) AS c FROM aftersales_tickets ${where}`).get(...args).c;
  for (const t of rows) {
    const po = t.order_no ? Q_TICKET_ORDER.get(t.order_no, req.user.id) : null;
    if (po) { t._po_id = po.id; t._po_country = po.country; }
  }
  attachOrderSkus(rows, { idKey: '_po_id', countryKey: '_po_country' });
  res.json({ rows: rows.map(forDistributor), total });
});

router.get('/stats', authRequired, (req, res) => {
  const userId = req.user.id;
  const counts = {
    total: db.prepare('SELECT COUNT(*) AS c FROM aftersales_tickets WHERE user_id = ?').get(userId).c,
    pending: db.prepare("SELECT COUNT(*) AS c FROM aftersales_tickets WHERE user_id = ? AND status = 'pending'").get(userId).c,
    processing: db.prepare("SELECT COUNT(*) AS c FROM aftersales_tickets WHERE user_id = ? AND status = 'processing'").get(userId).c,
    waiting_refund: db.prepare("SELECT COUNT(*) AS c FROM aftersales_tickets WHERE user_id = ? AND status = 'waiting_refund'").get(userId).c,
    completed: db.prepare("SELECT COUNT(*) AS c FROM aftersales_tickets WHERE user_id = ? AND status = 'completed'").get(userId).c,
  };
  res.json(counts);
});

// 用户根据订单号/品牌/国家搜索自己的订单（用于售后选择）
router.get('/search-orders', authRequired, (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json([]);
  // 列白名单：与 /api/orders 一致，绝不返回 real_amount_usd / markup_pct / paypal_rate /
  // raw_payload / raw_response —— 否则分销商能在售后页的接口响应里看到真实成本/加价/利润。
  const rows = db.prepare(`
    SELECT id, user_id, order_no, customer_ref, shop_name, country,
           amazon_amount, amazon_tax_amount, shipping_fee, amazon_rate_locked,
           purchase_amount_usd, purchase_amount_cny, exchange_rate,
           distributor_refund, tracking_no, shipping_carrier, status,
           created_at, updated_at
    FROM purchase_orders
    WHERE user_id = ? AND (order_no LIKE ? OR shop_name LIKE ? OR country LIKE ?)
    ORDER BY created_at DESC LIMIT 10
  `).all(req.user.id, `%${q}%`, `%${q}%`, `%${q}%`);
  res.json(rows);
});

router.get('/:id', authRequired, (req, res) => {
  const t = db.prepare('SELECT * FROM aftersales_tickets WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!t) return res.status(404).json({ error: '工单不存在' });
  if (t.has_new_message) db.prepare('UPDATE aftersales_tickets SET has_new_message = 0 WHERE id = ?').run(t.id);
  // mine：分销商只能撤回自己发的（非管理员）消息
  const messages = db.prepare('SELECT * FROM aftersales_messages WHERE ticket_id = ? ORDER BY created_at ASC').all(t.id)
    .map(m => ({ ...m, mine: !m.is_admin }));
  const attachments = db.prepare('SELECT id, message_id, original_name, mimetype, size, created_at FROM aftersales_attachments WHERE ticket_id = ?').all(t.id);
  res.json({ ...forDistributor(t), messages, attachments });
});

// 签发短期下载票据：浏览器 <a>/新标签页直连附件接口时无法带 Authorization 头，
// 故先用已登录会话换一张绑定到该附件 id 的票据（权限在此处校验，下载接口凭票放行）。
router.post('/attachments/:id/ticket', authRequired, (req, res) => {
  const att = db.prepare(`
    SELECT a.id, t.user_id FROM aftersales_attachments a
    JOIN aftersales_tickets t ON t.id = a.ticket_id
    WHERE a.id = ?
  `).get(req.params.id);
  if (!att) return res.status(404).json({ error: '附件不存在' });
  if (!req.user.is_admin && att.user_id !== req.user.id) return res.status(403).json({ error: '无权访问' });
  res.json({ ticket: signTicket('aftersales-att', { aid: att.id }, '60s') });
});

router.get('/attachments/:id', authOrTicket('aftersales-att', (req, p) => (
  String(p.aid) === String(req.params.id) ? null : '票据与请求附件不符'
)), (req, res) => {
  const att = db.prepare(`
    SELECT a.*, t.user_id FROM aftersales_attachments a
    JOIN aftersales_tickets t ON t.id = a.ticket_id
    WHERE a.id = ?
  `).get(req.params.id);
  if (!att) return res.status(404).end();
  // 凭票访问时权限已在签发环节校验，无需再比对所有者（票据用户无 is_admin 字段）。
  if (!req.user._viaTicket && !req.user.is_admin && att.user_id !== req.user.id) return res.status(403).end();
  res.setHeader('Content-Type', att.mimetype || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(att.original_name || att.filename)}"`);
  res.sendFile(path.join(UPLOAD_DIR, att.filename));
});

// 供应商回信里的附件（审核前只有管理员能看；审核通过后会复制成工单附件给分销商）
router.post('/supplier-files/:id/ticket', authRequired, (req, res) => {
  if (!req.user.is_admin) return res.status(403).json({ error: '无权访问' });
  const f = db.prepare('SELECT id FROM aftersales_supplier_files WHERE id = ?').get(req.params.id);
  if (!f) return res.status(404).json({ error: '附件不存在' });
  res.json({ ticket: signTicket('aftersales-supplier-file', { fid: f.id }, '60s') });
});
router.get('/supplier-files/:id', authOrTicket('aftersales-supplier-file', (req, p) => (
  String(p.fid) === String(req.params.id) ? null : '票据与请求附件不符'
)), (req, res) => {
  if (!req.user._viaTicket && !req.user.is_admin) return res.status(403).end();
  const f = db.prepare('SELECT * FROM aftersales_supplier_files WHERE id = ?').get(req.params.id);
  if (!f) return res.status(404).end();
  res.setHeader('Content-Type', f.mimetype || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(f.original_name || f.filename)}"`);
  res.sendFile(path.join(UPLOAD_DIR, f.filename));
});

router.post('/', authRequired, upload.array('files', 10), (req, res) => {
  const { order_no, country, reason, description, priority } = req.body || {};
  if (!order_no) return res.status(400).json({ error: '请选择订单' });
  if (!reason) return res.status(400).json({ error: '请选择售后原因' });
  if (!description || !description.trim()) return res.status(400).json({ error: '请填写备注说明' });

  // 在系统全部订单里匹配（订单号全局唯一）：别人的订单不能提售后；自己的订单国家以订单为准
  const order = db.prepare('SELECT id, country, user_id FROM purchase_orders WHERE order_no = ?').get(order_no);
  if (order && order.user_id !== req.user.id) return res.status(400).json({ error: '该订单不属于你的账户' });
  const ticketCountry = order?.country || country || null;
  if (!ticketCountry) return res.status(400).json({ error: '请选择订单国家' });

  const tx = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO aftersales_tickets (user_id, order_id, order_no, country, title, reason, description, priority, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(req.user.id, order?.id || null, order_no, ticketCountry, `售后申请 - ${reason}`, reason, description, priority || '中优先级');

    const ticketId = info.lastInsertRowid;
    const insAtt = db.prepare('INSERT INTO aftersales_attachments (ticket_id, filename, original_name, mimetype, size) VALUES (?, ?, ?, ?, ?)');
    for (const f of req.files || []) {
      insAtt.run(ticketId, f.filename, Buffer.from(f.originalname, 'latin1').toString('utf8'), f.mimetype, f.size);
    }
    return ticketId;
  });

  res.json({ ok: true, id: tx() });
});

router.post('/:id/messages', authRequired, upload.array('files', 10), (req, res) => {
  const { content } = req.body || {};
  const t = db.prepare('SELECT * FROM aftersales_tickets WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!t) return res.status(404).json({ error: '工单不存在' });
  const files = req.files || [];
  if (!(content && content.trim()) && files.length === 0) return res.status(400).json({ error: '请填写回复或添加附件' });
  const tx = db.transaction(() => {
    const info = db.prepare('INSERT INTO aftersales_messages (ticket_id, author, is_admin, content) VALUES (?, ?, 0, ?)').run(t.id, req.user.username, content || '');
    const msgId = info.lastInsertRowid;
    const insAtt = db.prepare('INSERT INTO aftersales_attachments (ticket_id, message_id, filename, original_name, mimetype, size) VALUES (?, ?, ?, ?, ?, ?)');
    for (const f of files) insAtt.run(t.id, msgId, f.filename, Buffer.from(f.originalname, 'latin1').toString('utf8'), f.mimetype, f.size);
    db.prepare('UPDATE aftersales_tickets SET updated_at = CURRENT_TIMESTAMP, has_new_message = 1, admin_unread = 1 WHERE id = ?').run(t.id);
  });
  tx();
  res.json({ ok: true });
});

// 分销商撤回自己在工单里发的消息
router.post('/:id/messages/:mid/recall', authRequired, (req, res) => {
  const m = db.prepare(`
    SELECT m.id, m.is_admin, m.recalled FROM aftersales_messages m
    JOIN aftersales_tickets t ON t.id = m.ticket_id
    WHERE m.id = ? AND m.ticket_id = ? AND t.user_id = ?
  `).get(req.params.mid, req.params.id, req.user.id);
  if (!m) return res.status(404).json({ error: '消息不存在' });
  if (m.is_admin) return res.status(403).json({ error: '只能撤回自己发送的消息' });
  if (m.recalled) return res.json({ ok: true });
  recallMessage(m.id);
  res.json({ ok: true });
});

module.exports = router;
