const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const db = require('../db');
const wallet = require('../wallet');
const { authRequired, authOrTicket, signTicket } = require('../middleware/auth');

const router = express.Router();

// currency：all（默认）/ CNY / USD / GBP / EUR
router.get('/', authRequired, (req, res) => {
  const { type, currency, limit = 50, offset = 0 } = req.query;
  const conds = ['user_id = ?'];
  const args = [req.user.id];
  if (type && type !== 'all') { conds.push('type = ?'); args.push(type); }
  if (currency && currency !== 'all') { conds.push('currency = ?'); args.push(currency); }
  const where = 'WHERE ' + conds.join(' AND ');
  const rows = db.prepare(`SELECT * FROM balance_records ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, Number(limit), Number(offset));
  const total = db.prepare(`SELECT COUNT(*) AS c FROM balance_records ${where}`).get(...args).c;
  const balances = wallet.getBalances(req.user.id);
  res.json({ rows, total, balance: balances.CNY, balances });
});

// ============ 充值申请（人民币=转账到 BOSS 个人银行卡；外币 USD/GBP/EUR=万里汇 B 端账户）============
// 分销商转账后提交金额 + 流水号 + 电子回单，BOSS 审核通过才入账（见 admin.js /recharges）。
const RECHARGE_DIR = path.join(__dirname, '..', '..', 'data', 'uploads', 'recharge');
fs.mkdirSync(RECHARGE_DIR, { recursive: true });
const RECEIPT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, RECHARGE_DIR),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${path.extname(file.originalname).slice(0, 10)}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, RECEIPT_TYPES.includes(file.mimetype)),
});

// 分销商可见字段（不含 BOSS 内部的 reviewed_by 等）
const MY_COLS = 'id, currency, amount, txn_ref, note, receipt_name, status, review_note, reviewed_at, created_at';

router.get('/recharges', authRequired, (req, res) => {
  const rows = db.prepare(`SELECT ${MY_COLS} FROM recharge_requests WHERE user_id = ? ORDER BY id DESC LIMIT 50`).all(req.user.id);
  res.json(rows);
});

router.post('/recharges', authRequired, upload.single('receipt'), (req, res) => {
  const dropFile = () => { if (req.file) fs.unlink(req.file.path, () => {}); };
  const currency = String(req.body?.currency || '').toUpperCase();
  const amount = Math.round(Number(req.body?.amount) * 100) / 100;
  const txnRef = String(req.body?.txn_ref || '').trim().slice(0, 100) || null;
  const note = String(req.body?.note || '').trim().slice(0, 300) || null;
  if (!wallet.WALLET_CURRENCIES.includes(currency)) { dropFile(); return res.status(400).json({ error: '币种只支持 CNY / USD / GBP / EUR' }); }
  if (!(amount > 0)) { dropFile(); return res.status(400).json({ error: '请输入有效的充值金额' }); }
  if (!req.file) return res.status(400).json({ error: '请上传转账电子回单（图片或 PDF）' });
  try {
    const info = db.prepare(`
      INSERT INTO recharge_requests (user_id, currency, amount, txn_ref, note, receipt_file, receipt_name, receipt_mimetype)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(req.user.id, currency, amount, txnRef, note, req.file.filename, req.file.originalname, req.file.mimetype);
    res.json({ ok: true, id: info.lastInsertRowid });
    // 立即推送提醒 BOSS（异步，不影响本次提交）
    const who = req.user.display_name || req.user.username || `用户#${req.user.id}`;
    require('../notify').notifyRecharges(`${who} 提交充值 ${currency} ${amount}`);
  } catch (e) {
    dropFile();
    if (String(e.code).startsWith('SQLITE_CONSTRAINT')) return res.status(400).json({ error: '该转账流水号已提交过，请勿重复提交' });
    throw e;
  }
});

// 回单查看：<img>/新标签页无法带 Authorization 头，先换一张绑定该申请的短期票据（本人或 BOSS）
router.post('/recharges/:id/ticket', authRequired, (req, res) => {
  const r = db.prepare('SELECT id, user_id FROM recharge_requests WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: '充值申请不存在' });
  const self = db.prepare('SELECT is_owner FROM users WHERE id = ?').get(req.user.id);
  if (r.user_id !== req.user.id && !self?.is_owner) return res.status(403).json({ error: '无权访问' });
  res.json({ ticket: signTicket('recharge-receipt', { rid: r.id }, '60s') });
});

router.get('/recharges/:id/receipt', authOrTicket('recharge-receipt', (req, p) => (
  String(p.rid) === String(req.params.id) ? null : '票据与请求不符'
)), (req, res) => {
  const r = db.prepare('SELECT user_id, receipt_file, receipt_name, receipt_mimetype FROM recharge_requests WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).end();
  if (!req.user._viaTicket && r.user_id !== req.user.id) {
    const self = db.prepare('SELECT is_owner FROM users WHERE id = ?').get(req.user.id);
    if (!self?.is_owner) return res.status(403).end();
  }
  res.setHeader('Content-Type', r.receipt_mimetype || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(r.receipt_name || r.receipt_file)}"`);
  res.sendFile(path.join(RECHARGE_DIR, path.basename(r.receipt_file)));
});

module.exports = router;
