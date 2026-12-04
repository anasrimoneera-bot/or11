const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const db = require('../db');
const { authRequired, authOrTicket, signTicket } = require('../middleware/auth');
const { getSetting } = require('../settings');

const router = express.Router();

// 充值凭证单独目录，不走静态托管，只能凭票据访问
const TOPUP_DIR = path.join(__dirname, '..', '..', 'data', 'uploads', 'topup');
fs.mkdirSync(TOPUP_DIR, { recursive: true });

const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, TOPUP_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ALLOWED_MIME.includes(file.mimetype)),
});

const METHODS = ['支付宝', '微信', '银行转账', '其他'];
const MAX_PENDING = 5;
const MAX_AMOUNT = 1000000;

// 分销商可见列（白名单）
const USER_COLS = 'id, amount, approved_amount, method, payer_note, receipt_name, status, review_note, user_unread, created_at, reviewed_at';

router.get('/', authRequired, (req, res) => {
  const lim = Math.min(Number(req.query.limit) || 20, 100);
  const off = Number(req.query.offset) || 0;
  const rows = db.prepare(`SELECT ${USER_COLS} FROM topup_requests WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(req.user.id, lim, off);
  const total = db.prepare('SELECT COUNT(*) AS c FROM topup_requests WHERE user_id = ?').get(req.user.id).c;
  // 审核结果通知：已审核但用户还没看过的记录（不受分页影响）
  const unread = db.prepare(`SELECT ${USER_COLS} FROM topup_requests WHERE user_id = ? AND user_unread = 1 ORDER BY id DESC`)
    .all(req.user.id);
  res.json({ rows, total, unread, payee_info: getSetting('topup_payee_info') || '', methods: METHODS });
});

router.post('/', authRequired, upload.single('receipt'), (req, res) => {
  const file = req.file;
  const fail = (msg) => {
    if (file) fs.unlink(path.join(TOPUP_DIR, file.filename), () => {});
    res.status(400).json({ error: msg });
  };
  if (!file) return fail('请上传转账凭证（jpg/png/webp/pdf，≤10MB）');
  const amt = Math.round(Number(req.body?.amount) * 100) / 100;
  if (!(amt > 0) || amt > MAX_AMOUNT) return fail('请输入有效金额');
  const method = METHODS.includes(req.body?.method) ? req.body.method : '其他';
  const note = String(req.body?.payer_note || '').slice(0, 200);
  const pending = db.prepare("SELECT COUNT(*) AS c FROM topup_requests WHERE user_id = ? AND status = 'pending'").get(req.user.id).c;
  if (pending >= MAX_PENDING) return fail(`最多同时有 ${MAX_PENDING} 条待审核申请`);
  const info = db.prepare(`
    INSERT INTO topup_requests (user_id, amount, method, payer_note, receipt_file, receipt_name, receipt_mime)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(req.user.id, amt, method, note, file.filename, file.originalname, file.mimetype);
  res.json({ ok: true, id: info.lastInsertRowid });
});

router.post('/:id/cancel', authRequired, (req, res) => {
  const r = db.prepare("UPDATE topup_requests SET status = 'cancelled' WHERE id = ? AND user_id = ? AND status = 'pending'")
    .run(req.params.id, req.user.id);
  if (r.changes !== 1) return res.status(409).json({ error: '该申请已处理，无法撤回' });
  res.json({ ok: true });
});

// 用户已查看审核结果通知
router.post('/seen', authRequired, (req, res) => {
  db.prepare('UPDATE topup_requests SET user_unread = 0 WHERE user_id = ? AND user_unread = 1').run(req.user.id);
  res.json({ ok: true });
});

// 凭证查看：申请人本人或 BOSS 可换票据
router.post('/:id/ticket', authRequired, (req, res) => {
  const t = db.prepare('SELECT id, user_id FROM topup_requests WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: '记录不存在' });
  if (!req.user.is_owner && t.user_id !== req.user.id) return res.status(403).json({ error: '无权访问' });
  res.json({ ticket: signTicket('topup-receipt', { tid: t.id }, '60s') });
});

router.get('/:id/receipt', authOrTicket('topup-receipt', (req, p) => (
  String(p.tid) === String(req.params.id) ? null : '票据与请求凭证不符'
)), (req, res) => {
  const t = db.prepare('SELECT user_id, receipt_file, receipt_name, receipt_mime FROM topup_requests WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).end();
  if (!req.user._viaTicket && !req.user.is_owner && t.user_id !== req.user.id) return res.status(403).end();
  res.setHeader('Content-Type', t.receipt_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(t.receipt_name || t.receipt_file)}"`);
  res.sendFile(path.join(TOPUP_DIR, t.receipt_file));
});

module.exports = router;
