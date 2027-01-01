const express = require('express');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../db');
const dropxl = require('../dropxl');
const { authRequired, adminRequired, ownerRequired, permRequired, canViewCost, GRANTABLE_KEYS, parsePermissions, BASE_CONFIGURED_FLAG } = require('../middleware/auth');
const { audit, setAudit } = require('../middleware/audit');
const { pushOrderToSupplier, ensurePushed, withUserLock } = require('../supplierPush');
const homeroots = require('../homeroots');
const { attachOrderSkus } = require('../orderSkus');
const { refundOrderBalance } = require('../orderRefund');
const wallet = require('../wallet');
const asMail = require('../aftersalesMail');

const router = express.Router();
router.use(authRequired, adminRequired, audit);

// 售后回复附件：与用户端共用 data/uploads 目录、同样的随机文件名规则。
const UPLOAD_DIR = path.join(__dirname, '..', '..', 'data', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
});

// 工具：剥离内部字段。BOSS 及被授予 cost_view 的管理员可见真实成本/加价/PayPal汇率，
// 始终剥除 raw_payload/raw_response（原始报文无需前端展示）。
// isAdmin=true（即 canViewCost）：返回 real_amount_usd / markup_pct / paypal_rate。
function stripSensitive(obj, isAdmin = false) {
  if (Array.isArray(obj)) return obj.map(o => stripSensitive(o, isAdmin));
  if (!obj || typeof obj !== 'object') return obj;
  const { raw_payload, raw_response, real_amount_usd, markup_pct, paypal_rate, ...safe } = obj;
  if (isAdmin) { safe.real_amount_usd = real_amount_usd; safe.markup_pct = markup_pct; safe.paypal_rate = paypal_rate; }
  return safe;
}

// ============ 概览 ============
router.get('/overview', (req, res) => {
  const totalUsers = db.prepare("SELECT COUNT(*) AS c FROM users WHERE is_admin = 0").get().c;
  const pendingOrders = db.prepare("SELECT COUNT(*) AS c FROM purchase_orders WHERE status = 'pending_purchase'").get().c;
  const pendingTickets = db.prepare("SELECT COUNT(*) AS c FROM aftersales_tickets WHERE status IN ('pending','processing','waiting_refund')").get().c;
  const totalBalance = db.prepare(`
    SELECT IFNULL(SUM(b.balance), 0) AS t
    FROM user_balance b JOIN users u ON u.id = b.user_id
    WHERE u.is_admin = 0
  `).get().t;
  res.json({ totalUsers, pendingOrders, pendingTickets, totalBalance });
});

// ============ 用户管理 ============
router.get('/users', (req, res) => {
  // include_admins=1：手工新增订单的归属人选择器需要能把订单挂到管理员名下
  const where = req.query.include_admins === '1' ? '' : 'WHERE u.is_admin = 0';
  const rows = db.prepare(`
    SELECT u.id, u.username, u.display_name, u.email, u.phone, u.company, u.role,
           u.member_level, u.member_days, u.sku_limit, u.expires_at, u.created_at, u.is_admin,
           u.user_markup_pct, u.user_markup_enabled,
           IFNULL(b.balance, 0) AS balance
    FROM users u
    LEFT JOIN user_balance b ON b.user_id = u.id
    ${where}
    ORDER BY u.created_at DESC
  `).all();
  // 外币余额（USD/GBP/EUR）附到每个用户：fx_balances = { USD, GBP, EUR }
  const fx = new Map();
  for (const r of db.prepare('SELECT user_id, currency, balance FROM user_fx_balance').all()) {
    if (!fx.has(r.user_id)) fx.set(r.user_id, {});
    fx.get(r.user_id)[r.currency] = r.balance;
  }
  // 用户加价%：BOSS 及有 cost_view 的管理员看得到数值；其它管理员只知道设没设（开关仍可操作）
  const seeMarkup = canViewCost(req.user);
  for (const r of rows) {
    r.fx_balances = { USD: 0, GBP: 0, EUR: 0, ...(fx.get(r.id) || {}) };
    r.user_markup_set = r.user_markup_pct != null;
    r.user_markup_enabled = !!r.user_markup_enabled;
    if (!seeMarkup) delete r.user_markup_pct;
  }
  res.json(rows);
});

// ============ 操作审计日志（仅店主可见） ============
router.get('/audit-logs', ownerRequired, (req, res) => {
  const { user_id, action, target_type, start, end, q, limit = 100, offset = 0 } = req.query;
  const conds = [];
  const args = [];
  if (user_id) { conds.push('user_id = ?'); args.push(user_id); }
  if (action) { conds.push('action = ?'); args.push(action); }
  if (target_type) { conds.push('target_type = ?'); args.push(target_type); }
  if (start) { conds.push('created_at >= ?'); args.push(start); }
  if (end) { conds.push('created_at <= ?'); args.push(end); }
  if (q) {
    conds.push('(username LIKE ? OR display_name LIKE ? OR summary LIKE ? OR target_id LIKE ?)');
    args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  const rows = db.prepare(`
    SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?
  `).all(...args, Number(limit), Number(offset));
  const total = db.prepare(`SELECT COUNT(*) AS c FROM audit_logs ${where}`).get(...args).c;
  res.json({ rows, total });
});

router.get('/audit-logs/stats', ownerRequired, (req, res) => {
  const today = db.prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE date(created_at) = date('now')").get().c;
  const week = db.prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE created_at >= date('now', '-7 day')").get().c;
  const byUser = db.prepare(`
    SELECT username, display_name, COUNT(*) AS c FROM audit_logs
    WHERE is_owner = 0 AND created_at >= date('now', '-30 day')
    GROUP BY user_id ORDER BY c DESC LIMIT 10
  `).all();
  const byAction = db.prepare(`
    SELECT action, COUNT(*) AS c FROM audit_logs
    WHERE created_at >= date('now', '-30 day')
    GROUP BY action ORDER BY c DESC LIMIT 10
  `).all();
  res.json({ today, week, byUser, byAction });
});

// 按时间范围或全部清理审计日志（仅店主可执行）
router.delete('/audit-logs', ownerRequired, (req, res) => {
  const { before, mode } = req.body || {};
  let r;
  if (mode === 'all') {
    r = db.prepare('DELETE FROM audit_logs').run();
  } else if (before) {
    r = db.prepare('DELETE FROM audit_logs WHERE created_at < ?').run(before);
  } else {
    return res.status(400).json({ error: '请指定 before 时间或 mode=all' });
  }
  try { db.prepare('VACUUM').run(); } catch (e) {}
  res.json({ ok: true, deleted: r.changes });
});

// ============ 员工管理（仅店主可见） ============
router.get('/staff', ownerRequired, (req, res) => {
  const rows = db.prepare(`
    SELECT id, username, display_name, email, created_at, is_owner, permissions
    FROM users WHERE is_admin = 1 AND id != ?
    ORDER BY created_at DESC
  `).all(req.user.id);
  // permissions 列存 JSON 字符串，返回前解析成有效权限数组（含旧数据基础界面默认全开的兼容）
  for (const r of rows) r.permissions = parsePermissions(r.permissions);
  res.json(rows);
});

// 校验并归一化传入的权限数组（去重 + 只保留已注册的 key）
function sanitizePermissions(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.filter(k => GRANTABLE_KEYS.includes(k)))];
}

router.post('/staff', ownerRequired, (req, res) => {
  const { username, password, display_name, email, permissions } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '用户名和密码必填' });
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) return res.status(400).json({ error: '用户名已存在' });
  const hash = bcrypt.hashSync(password, 10);
  const perms = sanitizePermissions(permissions);
  const info = db.prepare(`
    INSERT INTO users (username, password_hash, display_name, email, role, is_admin, is_owner, permissions)
    VALUES (?, ?, ?, ?, 'staff', 1, 0, ?)
  `).run(username, hash, display_name, email, JSON.stringify([BASE_CONFIGURED_FLAG, ...perms]));
  db.prepare('INSERT INTO user_balance (user_id, balance) VALUES (?, 0)').run(info.lastInsertRowid);
  res.json({ ok: true, id: info.lastInsertRowid });
});

// 仅 BOSS：设置某管理员的功能权限（权限分配本身不可下放，防越权）
router.put('/staff/:id/permissions', ownerRequired, (req, res) => {
  const u = db.prepare('SELECT id, username, display_name, is_admin, is_owner FROM users WHERE id = ?').get(req.params.id);
  if (!u || !u.is_admin) return res.status(404).json({ error: '管理员不存在' });
  if (u.is_owner) return res.status(400).json({ error: 'BOSS 账号默认拥有全部权限，无需分配' });
  const perms = sanitizePermissions(req.body?.permissions);
  db.prepare('UPDATE users SET permissions = ? WHERE id = ?').run(JSON.stringify([BASE_CONFIGURED_FLAG, ...perms]), u.id);
  setAudit(res, { target_name: u.display_name || u.username, summary: `设置管理员 ${u.username} 功能权限: [${perms.join(', ') || '无'}]` });
  res.json({ ok: true, permissions: perms });
});

router.delete('/staff/:id', ownerRequired, (req, res) => {
  const u = db.prepare('SELECT is_owner FROM users WHERE id = ?').get(req.params.id);
  if (u?.is_owner) return res.status(400).json({ error: '不能删除店主账号' });
  db.prepare('DELETE FROM users WHERE id = ? AND is_admin = 1 AND is_owner = 0').run(req.params.id);
  res.json({ ok: true });
});

router.post('/staff/:id/reset-password', ownerRequired, (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 6) return res.status(400).json({ error: '密码至少6位' });
  const hash = bcrypt.hashSync(password, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ? AND is_owner = 0').run(hash, req.params.id);
  res.json({ ok: true });
});

router.post('/users', (req, res) => {
  const { username, password, display_name, email, member_level, sku_limit } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '用户名和密码必填' });
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) return res.status(400).json({ error: '用户名已存在' });
  const hash = bcrypt.hashSync(password, 10);
  const info = db.prepare(`
    INSERT INTO users (username, password_hash, display_name, email, role, member_level, sku_limit)
    VALUES (?, ?, ?, ?, 'distributor', ?, ?)
  `).run(username, hash, display_name, email, member_level || '一级分销', Number(sku_limit) || 100);
  db.prepare('INSERT INTO user_balance (user_id, balance) VALUES (?, 0)').run(info.lastInsertRowid);
  setAudit(res, { target_id: info.lastInsertRowid, target_name: `${display_name || username}（${username}）`,
    summary: `创建分销商: ${username} - 会员等级=${member_level || '一级分销'}, SKU限制=${sku_limit || 100}` });
  res.json({ ok: true, id: info.lastInsertRowid });
});

// 设置账户有效期（仅 BOSS）：days 为空 / null → 不限期；mode = 'extend'（续期）→ 在现在的到期时间上再加 days 天
// （已到期 / 不限期的从现在起算）；否则从现在起有效 days 天。
// 到期后该账户无法登录，已登录的会话在下一次请求时退出；重新设置天数后立即恢复。
router.put('/users/:id/expiry', ownerRequired, (req, res) => {
  const raw = req.body?.days;
  const u = db.prepare('SELECT id, username, display_name, is_owner, expires_at FROM users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  if (u.is_owner) return res.status(400).json({ error: 'BOSS 账号不设有效期' });
  const extend = req.body?.mode === 'extend';
  let expiresAt = null;
  if (raw !== null && raw !== undefined && raw !== '') {
    const days = Number(raw);
    if (!isFinite(days) || days < 0 || days > 36500) return res.status(400).json({ error: '有效天数需为 0–36500 的数字' });
    const cur = u.expires_at ? Date.parse(u.expires_at) : NaN;
    const from = extend && cur > Date.now() ? cur : Date.now();
    expiresAt = new Date(from + days * 86400000).toISOString();
  }
  db.prepare('UPDATE users SET expires_at = ? WHERE id = ?').run(expiresAt, u.id);
  const fmt = (v) => (v ? v.slice(0, 16).replace('T', ' ') : '不限期');
  setAudit(res, {
    target_id: String(u.id), target_name: `${u.display_name || ''}（${u.username}）`,
    summary: `账户有效期：${fmt(u.expires_at)} → ${fmt(expiresAt)}${expiresAt ? `（${extend ? '续期' : '从现在起'} ${Number(raw)} 天）` : ''}`,
  });
  res.json({ ok: true, expires_at: expiresAt });
});

// 用户单独加价%（仅 BOSS 可设）：叠加在国家加价之上。pct 为 null / '' = 清除（视为没设）
router.put('/users/:id/markup', ownerRequired, (req, res) => {
  const u = db.prepare('SELECT id, username, display_name, user_markup_pct FROM users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  const raw = req.body?.pct;
  let v = null;
  if (raw !== null && raw !== undefined && raw !== '') {
    v = Number(raw);
    if (!isFinite(v) || v < 0 || v > 1000) return res.status(400).json({ error: '加价% 需为 0 ~ 1000 的数字' });
  }
  // 清除加价% 时顺带关掉开关（没设 % 时开着没有意义）
  if (v == null) db.prepare('UPDATE users SET user_markup_pct = NULL, user_markup_enabled = 0 WHERE id = ?').run(u.id);
  else db.prepare('UPDATE users SET user_markup_pct = ? WHERE id = ?').run(v, u.id);
  const fmt = (x) => (x == null ? '未设置' : `${x}%`);
  setAudit(res, {
    target_id: u.id,
    target_name: `${u.display_name || ''}（${u.username}）`,
    summary: `用户加价%：${fmt(u.user_markup_pct)} → ${fmt(v)}`,
  });
  res.json({ ok: true, user_markup_pct: v });
});

// 用户加价开关（管理员可操作）：关 = 该用户按普通国家价；BOSS 没设加价% 时不能开
router.put('/users/:id/markup-enabled', (req, res) => {
  const u = db.prepare('SELECT id, username, display_name, user_markup_pct, user_markup_enabled FROM users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  const enabled = !!req.body?.enabled;
  if (enabled && u.user_markup_pct == null) return res.status(400).json({ error: 'BOSS 还没给该用户设置加价%，暂不能开启' });
  db.prepare('UPDATE users SET user_markup_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, u.id);
  setAudit(res, {
    target_id: u.id,
    target_name: `${u.display_name || ''}（${u.username}）`,
    summary: `用户加价：${u.user_markup_enabled ? '开启' : '关闭'} → ${enabled ? '开启' : '关闭'}`,
  });
  res.json({ ok: true, user_markup_enabled: enabled });
});

router.put('/users/:id', (req, res) => {
  const { display_name, email, phone, company, member_level, sku_limit, member_days } = req.body || {};
  const before = db.prepare('SELECT username, display_name, email, phone, company, member_level, sku_limit, member_days FROM users WHERE id = ?').get(req.params.id);
  if (!before) return res.status(404).json({ error: '用户不存在' });

  db.prepare(`
    UPDATE users
       SET display_name = COALESCE(?, display_name),
           email = COALESCE(?, email),
           phone = COALESCE(?, phone),
           company = COALESCE(?, company),
           member_level = COALESCE(?, member_level),
           sku_limit = COALESCE(?, sku_limit),
           member_days = COALESCE(?, member_days)
     WHERE id = ?
  `).run(display_name, email, phone, company, member_level, sku_limit, member_days, req.params.id);

  const after = db.prepare('SELECT username, display_name, email, phone, company, member_level, sku_limit, member_days FROM users WHERE id = ?').get(req.params.id);
  setAudit(res, {
    target_id: req.params.id,
    target_name: `${after.display_name || ''}（${after.username}）`,
    before, after,
  });
  res.json({ ok: true });
});

// 店主删除分销商账号（连带清掉相关订单等级联记录会触发外键约束错误时拦下，让店主先处理）
router.delete('/users/:id', ownerRequired, (req, res) => {
  const u = db.prepare('SELECT id, username, display_name, is_admin FROM users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  if (u.is_admin) return res.status(400).json({ error: '该用户是管理员账号，请到 管理员 页面删除' });
  // 检查关联订单 - 有订单不允许直接删，避免历史数据丢主键
  const orderCount = db.prepare('SELECT COUNT(*) AS c FROM purchase_orders WHERE user_id = ?').get(u.id).c;
  if (orderCount > 0) {
    return res.status(400).json({
      error: `该用户名下还有 ${orderCount} 个订单。请先把订单分配给其他分销商再删除（订单管理页 → 👤 分配）。`,
    });
  }
  // 检查关联售后工单
  const ticketCount = db.prepare('SELECT COUNT(*) AS c FROM aftersales_tickets WHERE user_id = ?').get(u.id).c;
  if (ticketCount > 0) {
    return res.status(400).json({ error: `该用户名下还有 ${ticketCount} 个售后工单，删除前请先处理或清理。` });
  }
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM user_balance WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM user_fx_balance WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM recharge_requests WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM balance_records WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  });
  try {
    tx();
  } catch (e) {
    return res.status(500).json({ error: '删除失败：' + e.message });
  }
  setAudit(res, {
    target_id: String(u.id),
    target_name: `${u.display_name || ''}(${u.username})`,
    summary: `删除分销商 ${u.display_name || ''}(${u.username})`,
  });
  res.json({ ok: true });
});

router.post('/users/:id/reset-password', (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 6) return res.status(400).json({ error: '密码至少6位' });
  const hash = bcrypt.hashSync(password, 10);
  const u = db.prepare('SELECT username, display_name FROM users WHERE id = ?').get(req.params.id);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, req.params.id);
  setAudit(res, { target_id: req.params.id, target_name: u ? `${u.display_name || ''}（${u.username}）` : null });
  res.json({ ok: true });
});

// ============ 用户余额管理（仅 BOSS 手动充值/扣款）============
// currency：CNY（默认）/ USD / GBP / EUR，各币种余额独立
router.post('/users/:id/balance', ownerRequired, (req, res) => {
  const { amount, type, description } = req.body || {};
  const currency = String(req.body?.currency || 'CNY').toUpperCase();
  if (!wallet.WALLET_CURRENCIES.includes(currency)) return res.status(400).json({ error: '币种只支持 CNY / USD / GBP / EUR' });
  const amt = Number(amount);
  if (!amt || !isFinite(amt)) return res.status(400).json({ error: '请输入有效金额' });
  const userId = Number(req.params.id);
  const u = db.prepare('SELECT username, display_name FROM users WHERE id = ?').get(userId);
  const t = type || (amt > 0 ? '充值' : '扣除');
  const tx = db.transaction(() => {
    const cur = wallet.getBalance(userId, currency);
    const newBal = wallet.changeBalance(userId, currency, amt, t,
      description || `管理员${t}: ${amt > 0 ? '+' : '-'}${wallet.fmt(currency, amt)}`);
    return { newBal, cur };
  });
  const { newBal, cur } = tx();
  setAudit(res, {
    target_id: userId,
    target_name: u ? `${u.display_name || ''}（${u.username}）` : null,
    summary: `${t}(${currency}): ${amt > 0 ? '+' : '-'}${wallet.fmt(currency, amt)}  余额: ${wallet.fmt(currency, cur)} → ${wallet.fmt(currency, newBal)}${description ? ' - ' + description : ''}`,
  });
  res.json({ ok: true, balance: newBal, currency });
});

// ============ 充值审核强制提醒（仅 BOSS）：待审核数量 + 浏览器 / 手机推送订阅 ============
const notify = require('../notify');
router.get('/recharges/pending-count', ownerRequired, (req, res) => {
  res.json({ pending: notify.pendingRecharges() });
});
// 邮件提醒状态：SMTP 配好没有、发到哪些邮箱
router.get('/recharges/alert-status', ownerRequired, (req, res) => res.json(notify.mailStatus()));
router.post('/recharges/alert-test', ownerRequired, async (req, res) => {
  const r = await notify.mailOwners('【B2BSXLJ】充值审核提醒测试', `收到这封邮件，说明有充值申请时会邮件提醒你。\n\n建议在手机上装 QQ 邮箱等 App 并打开新邮件通知。`);
  if (!r.mailed) return res.status(400).json({ error: r.mails ? '发送失败，请检查「系统设置」里的 SMTP 设置' : '没有可发的邮箱：请在「个人资料」填写邮箱' });
  res.json(r);
});
router.get('/push/key', ownerRequired, (req, res) => res.json({ publicKey: notify.getVapid().publicKey }));
router.post('/push/subscribe', ownerRequired, (req, res) => {
  const s = req.body?.subscription || {};
  const endpoint = String(s.endpoint || '');
  const p256dh = String(s.keys?.p256dh || '');
  const auth = String(s.keys?.auth || '');
  if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) return res.status(400).json({ error: '订阅信息无效' });
  db.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent`)
    .run(req.user.id, endpoint, p256dh, auth, String(req.headers['user-agent'] || '').slice(0, 200));
  res.json({ ok: true });
});
router.post('/push/test', ownerRequired, async (req, res) => {
  const r = await notify.pushToOwners({ title: '🔔 通知测试', body: '能看到这条，说明充值审核提醒已开启', url: '/admin/recharges', tag: 'push-test' });
  res.json(r);
});

// ============ 充值审核（仅 BOSS）：分销商提交回单 → 核对到账 → 通过即入账对应币种余额 ============
router.get('/recharges', ownerRequired, (req, res) => {
  const { status = 'pending', limit = 50, offset = 0 } = req.query;
  const conds = [];
  const args = [];
  if (status !== 'all') { conds.push('r.status = ?'); args.push(status); }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  const rows = db.prepare(`
    SELECT r.id, r.user_id, u.username, u.display_name, r.currency, r.amount, r.txn_ref, r.note,
           r.receipt_name, r.receipt_mimetype, r.status, r.review_note, r.reviewed_at, r.created_at,
           rv.display_name AS reviewer_name
    FROM recharge_requests r
    JOIN users u ON u.id = r.user_id
    LEFT JOIN users rv ON rv.id = r.reviewed_by
    ${where}
    ORDER BY r.id DESC LIMIT ? OFFSET ?
  `).all(...args, Math.min(Number(limit) || 50, 200), Number(offset) || 0);
  const total = db.prepare(`SELECT COUNT(*) AS c FROM recharge_requests r ${where}`).get(...args).c;
  const pending = db.prepare("SELECT COUNT(*) AS c FROM recharge_requests WHERE status = 'pending'").get().c;
  res.json({ rows, total, pending });
});

// 通过：按申请币种入账。amount 可选——实际到账与申请金额不符（如手续费）时 BOSS 按实收填写
router.post('/recharges/:id/approve', ownerRequired, (req, res) => {
  const r = db.prepare('SELECT * FROM recharge_requests WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: '充值申请不存在' });
  const amt = req.body?.amount == null || req.body.amount === '' ? r.amount : Math.round(Number(req.body.amount) * 100) / 100;
  if (!(amt > 0)) return res.status(400).json({ error: '请输入有效的入账金额' });
  const reviewNote = String(req.body?.review_note || '').trim().slice(0, 300) || null;
  const channel = r.currency === 'CNY' ? '银行卡' : '万里汇';
  let newBal;
  try {
    db.transaction(() => {
      // 条件更新防并发重复入账：只有仍是 pending 的申请才能通过
      const upd = db.prepare(`
        UPDATE recharge_requests SET status = 'approved', amount = ?, review_note = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'pending'
      `).run(amt, reviewNote, req.user.id, r.id);
      if (!upd.changes) throw Object.assign(new Error('该申请已处理，请刷新'), { status: 409 });
      newBal = wallet.changeBalance(r.user_id, r.currency, amt, '充值',
        `${channel}充值（申请#${r.id}${r.txn_ref ? '，流水号 ' + r.txn_ref : ''}）${amt !== r.amount ? `，申请 ${wallet.fmt(r.currency, r.amount)} 实收 ${wallet.fmt(r.currency, amt)}` : ''}`);
    })();
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message });
  }
  const u = db.prepare('SELECT username, display_name FROM users WHERE id = ?').get(r.user_id);
  setAudit(res, {
    target_id: r.user_id,
    target_name: u ? `${u.display_name || ''}（${u.username}）` : null,
    summary: `通过充值申请#${r.id}：${r.currency} +${wallet.fmt(r.currency, amt)}，余额 → ${wallet.fmt(r.currency, newBal)}`,
  });
  res.json({ ok: true, balance: newBal });
});

router.post('/recharges/:id/reject', ownerRequired, (req, res) => {
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (!reason) return res.status(400).json({ error: '请填写驳回原因' });
  const r = db.prepare('SELECT id, user_id, currency, amount FROM recharge_requests WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: '充值申请不存在' });
  const upd = db.prepare(`
    UPDATE recharge_requests SET status = 'rejected', review_note = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'pending'
  `).run(reason, req.user.id, r.id);
  if (!upd.changes) return res.status(409).json({ error: '该申请已处理，请刷新' });
  const u = db.prepare('SELECT username, display_name FROM users WHERE id = ?').get(r.user_id);
  setAudit(res, {
    target_id: r.user_id,
    target_name: u ? `${u.display_name || ''}（${u.username}）` : null,
    summary: `驳回充值申请#${r.id}（${wallet.fmt(r.currency, r.amount)}）：${reason}`,
  });
  res.json({ ok: true });
});

router.get('/users/:id/balance-records', (req, res) => {
  const rows = db.prepare('SELECT * FROM balance_records WHERE user_id = ? ORDER BY created_at DESC LIMIT 200').all(req.params.id);
  res.json(rows);
});

// ============ 财务管理（仅店主）：全用户余额变动明细 + 按用户筛选 + 分页 ============
// 只呈现近三个月的记录（更早的明细不再返回，历史数据本身保留在库里）
const FINANCE_RECENT = "r.created_at >= datetime('now', '-3 months')";
router.get('/finance/records', permRequired('finance'), (req, res) => {
  const { user_id, limit = 50, offset = 0 } = req.query;
  const conds = [FINANCE_RECENT];
  const args = [];
  if (user_id) { conds.push('r.user_id = ?'); args.push(Number(user_id)); }
  const where = 'WHERE ' + conds.join(' AND ');
  const lim = Math.min(Number(limit) || 50, 200);
  const off = Number(offset) || 0;
  const rows = db.prepare(`
    SELECT r.id, r.user_id, u.username, u.display_name, u.is_admin, u.is_owner,
           r.type, r.amount, r.balance_after, r.currency, r.description, r.related_order, r.created_at
    FROM balance_records r
    LEFT JOIN users u ON u.id = r.user_id
    ${where}
    ORDER BY r.id DESC
    LIMIT ? OFFSET ?
  `).all(...args, lim, off);
  const total = db.prepare(`SELECT COUNT(*) AS c FROM balance_records r ${where}`).get(...args).c;
  // 下拉筛选用：近三个月内有财务记录的用户（含管理员/BOSS）
  const users = db.prepare(`
    SELECT DISTINCT u.id, u.username, u.display_name, u.is_admin, u.is_owner
    FROM balance_records r JOIN users u ON u.id = r.user_id
    WHERE ${FINANCE_RECENT}
    ORDER BY u.is_owner DESC, u.is_admin DESC, u.display_name, u.username
  `).all();
  res.json({ rows, total, users });
});

// ============ 订单审核 ============
router.get('/orders', (req, res) => {
  const { status, q, user_id, country, start, end, limit = 50, offset = 0 } = req.query;
  const conds = [];
  const args = [];
  if (status && status !== 'all') { conds.push('o.status = ?'); args.push(status); }
  if (user_id) { conds.push('o.user_id = ?'); args.push(user_id); }
  if (country) { conds.push('o.country = ?'); args.push(country); }
  if (q) {
    // 用户列展示的是 display_name，故一并按 display_name 搜索（含管理员/BOSS 账号的显示名）
    conds.push('(o.order_no LIKE ? OR u.username LIKE ? OR u.display_name LIKE ? OR o.shop_name LIKE ?)');
    args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  if (start) { conds.push('o.created_at >= ?'); args.push(start); }
  if (end) { conds.push('o.created_at <= ?'); args.push(end); }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  const rows = db.prepare(`
    SELECT o.*, u.username, u.display_name
    FROM purchase_orders o JOIN users u ON u.id = o.user_id
    ${where}
    ORDER BY o.created_at DESC LIMIT ? OFFSET ?
  `).all(...args, Number(limit), Number(offset));
  const total = db.prepare(`SELECT COUNT(*) AS c FROM purchase_orders o JOIN users u ON u.id = o.user_id ${where}`).get(...args).c;
  res.json({ rows: attachOrderSkus(stripSensitive(rows, canViewCost(req.user))), total });
});

router.get('/orders/:id', (req, res) => {
  const row = db.prepare(`
    SELECT o.*, u.username, u.display_name
    FROM purchase_orders o JOIN users u ON u.id = o.user_id
    WHERE o.id = ?
  `).get(req.params.id);
  if (!row) return res.status(404).json({ error: '订单不存在' });
  const items = db.prepare('SELECT * FROM purchase_order_items WHERE order_id = ?').all(row.id);
  const shipping = db.prepare('SELECT name, address1, address2, city, state, postal, country, phone, buyer_email FROM purchase_order_shipping WHERE order_id = ?').get(row.id) || null;
  // 详情弹窗只展示加价后的采购价，一律不返回真实采购价/加价%/PayPal汇率
  res.json({ ...stripSensitive(row), items, shipping });
});

// 管理员确认订单：默认按系统已算好的加价后采购价扣款；店主显式传入真实价/加价时按其重算
router.post('/orders/:id/confirm', async (req, res) => {
  const isOwner = !!req.user.is_owner && req.body?.real_amount_usd != null;
  const { exchange_rate, distributor_refund = 0, note } = req.body || {};
  const order = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });
  if (order.status !== 'pending_purchase') return res.status(400).json({ error: '订单状态不允许确认' });

  // 非 BOSS 管理员一键确认：按订单「采购(¥)」列金额扣款（与分销商自行确认一致），不可改汇率/补款
  const staffOneClick = !req.user.is_owner;
  // 汇率取值优先级：请求体覆盖（仅店主可改） > 订单已锁定的汇率 > 当前系统设置
  const rate = (staffOneClick ? 0 : Number(exchange_rate)) || order.exchange_rate || getExchangeRate();
  const refund = staffOneClick ? 0 : (Number(distributor_refund) || 0);
  if (!rate || rate <= 0) return res.status(400).json({ error: '请填写汇率' });

  let realUsd, markup, displayUsd, displayCny;
  if (isOwner) {
    realUsd = Number(req.body.real_amount_usd);
    markup = Number(req.body.markup_pct);
    if (!realUsd || realUsd <= 0) return res.status(400).json({ error: '请填写真实采购金额(USD)' });
    if (isNaN(markup)) return res.status(400).json({ error: '请填写加价百分比' });
    displayUsd = realUsd * (1 + markup / 100);
    displayCny = displayUsd * rate;
  } else {
    // 员工：使用系统已记录的真实价 + 用户的加价百分比，无需也无权填写
    realUsd = order.real_amount_usd || 0;
    markup = order.markup_pct || 0;
    displayUsd = order.purchase_amount_usd || (realUsd * (1 + markup / 100));
    displayCny = staffOneClick ? (Number(order.purchase_amount_cny) || 0) : displayUsd * rate;
    if (displayCny <= 0) {
      return res.status(400).json({ error: staffOneClick ? '该订单采购(¥)金额尚未计算，请联系 BOSS 核对后再确认' : '订单显示金额为0，请联系店主调整后再确认' });
    }
  }

  // 付款币种：CNY（默认）或订单原币（USD/GBP/EUR，按「采购(原币)」扣对应外币余额，不可互换）
  let payCur;
  try { payCur = wallet.resolvePayCurrency(order.country, req.body?.pay_currency); }
  catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  // 分销商退回额以人民币计，外币付款不做换算
  if (payCur !== 'CNY' && refund) return res.status(400).json({ error: '外币付款不支持分销商退回额，请改为人民币付款或将退回额置 0' });
  const deduct = Math.round((payCur === 'CNY' ? displayCny - refund : displayUsd) * 100) / 100;
  if (payCur !== 'CNY' && !(deduct > 0)) return res.status(400).json({ error: '该订单采购(原币)金额为 0，无法用外币付款' });

  // 确认采购只从用户余额扣款，不自动充值：余额须由 BOSS 在「用户管理」手动充值。
  // 管理员/BOSS 账号名下的订单允许透支（同手工新增订单），分销商余额不足则拦截。
  // 余额检查通过后先推送供应商（未推送过的订单），推送成功才扣款；推送失败不扣款、订单保持待采购。
  const orderUser = db.prepare('SELECT is_admin, is_owner FROM users WHERE id = ?').get(order.user_id);
  const allowOverdraft = !!(orderUser && (orderUser.is_admin || orderUser.is_owner));
  const tx = db.transaction(() => {
    const st = db.prepare('SELECT status FROM purchase_orders WHERE id = ?').get(order.id);
    if (st?.status !== 'pending_purchase') throw Object.assign(new Error('订单状态已变化，请刷新后重试'), { status: 409 });
    // 按采购金额扣款（人民币扣除额可含分销商退回额）
    wallet.changeBalance(order.user_id, payCur, -deduct, '扣除', `订单采购 - ${order.order_no}${note ? ' (' + note + ')' : ''}`, order.order_no);

    db.prepare(`
      UPDATE purchase_orders
      SET real_amount_usd = ?, markup_pct = ?, purchase_amount_usd = ?, exchange_rate = ?,
          purchase_amount_cny = ?, distributor_refund = ?, paid_currency = ?, paid_amount = ?,
          status = 'pending_shipment', confirmed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(realUsd, markup, displayUsd, rate, displayCny, refund, payCur, deduct, order.id);
  });
  try {
    await withUserLock(order.user_id, async () => {
      const checkBalance = () => {
        const bal = wallet.getBalance(order.user_id, payCur);
        if (!allowOverdraft && bal < deduct) {
          throw Object.assign(new Error(`用户${payCur}余额不足，需要 ${wallet.fmt(payCur, deduct)}，当前 ${wallet.fmt(payCur, bal)}，请先为该用户充值`), { status: 400 });
        }
      };
      const fresh = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(order.id);
      if (fresh?.status !== 'pending_purchase') throw Object.assign(new Error('订单状态已变化，请刷新后重试'), { status: 409 });
      checkBalance();
      await ensurePushed(fresh);
      checkBalance();
      tx();
    });
  } catch (e) {
    return res.status(e.status || 502).json({ error: e.message });
  }
  const u = db.prepare('SELECT username, display_name FROM users WHERE id = ?').get(order.user_id);
  // 员工的审计记录里也不暴露真实价/加价
  setAudit(res, {
    target_id: order.id,
    target_name: `${order.order_no} - ${u ? u.display_name || u.username : ''}`,
    summary: isOwner
      ? `确认订单 ${order.order_no}：真实价 $${realUsd.toFixed(2)} × (1+${markup}%) × ${rate} = ¥${displayCny.toFixed(2)}，扣款 ${wallet.fmt(payCur, deduct)}`
      : `确认订单 ${order.order_no}：扣款 ${wallet.fmt(payCur, deduct)}`,
  });
  if (isOwner) {
    res.json({ ok: true, real_usd: realUsd, display_usd: displayUsd, deducted: deduct, currency: payCur, profit_cny: (displayCny - refund) - (realUsd * rate) });
  } else {
    res.json({ ok: true, deducted: deduct, currency: payCur });
  }
});

router.post('/orders/:id/reject', (req, res) => {
  const { reason } = req.body || {};
  const order = db.prepare('SELECT id, user_id, order_no FROM purchase_orders WHERE id = ?').get(req.params.id);
  let refunded = '';
  db.transaction(() => {
    const r = db.prepare(`UPDATE purchase_orders SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending_purchase'`).run(req.params.id);
    if (r.changes && order) refunded = wallet.fmtMulti(refundOrderBalance(order, '订单取消退款'));
  })();
  res.json({ ok: true, refunded });
});

// 分配订单归属用户（解决历史订单挂在错的账户上的问题）
router.put('/orders/:id/assign', (req, res) => {
  const { user_id } = req.body || {};
  const targetId = Number(user_id);
  if (!targetId) return res.status(400).json({ error: '请选择用户' });
  const target = db.prepare('SELECT id, username, display_name, is_admin FROM users WHERE id = ?').get(targetId);
  if (!target) return res.status(404).json({ error: '目标用户不存在' });
  const order = db.prepare('SELECT id, order_no, user_id FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });
  const oldUser = db.prepare('SELECT username, display_name FROM users WHERE id = ?').get(order.user_id);
  db.prepare('UPDATE purchase_orders SET user_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(targetId, order.id);
  const oldLabel = oldUser ? `${oldUser.display_name || ''}(${oldUser.username})` : `#${order.user_id}`;
  const newLabel = `${target.display_name || ''}(${target.username})`;
  setAudit(res, {
    target_id: String(order.id),
    target_name: order.order_no,
    summary: `订单 ${order.order_no} 归属 ${oldLabel} → ${newLabel}`,
  });
  res.json({ ok: true });
});

// 设置订单的 PayPal 支付汇率（仅 BOSS 可改）。1 CNY = ? USD
// 仅记录, 真实人民币成本/差价利润由前端按 real_amount_usd / paypal_rate 实时算
router.put('/orders/:id/paypal-rate', ownerRequired, (req, res) => {
  const { paypal_rate } = req.body || {};
  const v = paypal_rate === '' || paypal_rate == null ? null : Number(paypal_rate);
  if (v != null && (!isFinite(v) || v <= 0)) return res.status(400).json({ error: 'PayPal 汇率必须是正数' });
  const order = db.prepare('SELECT id, order_no FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });
  db.prepare('UPDATE purchase_orders SET paypal_rate = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(v, order.id);
  setAudit(res, { target_id: String(order.id), target_name: order.order_no, summary: `订单 ${order.order_no} PayPal 汇率设为 ${v ?? '(清空)'}` });
  res.json({ ok: true });
});

// 店主手动改用户采购价（覆盖系统按 real * (1+markup) 自动算出的值）
// 同步按订单 exchange_rate 重算 purchase_amount_cny。real_amount_usd 不动
router.put('/orders/:id/purchase-price', ownerRequired, (req, res) => {
  const { purchase_amount_usd } = req.body || {};
  const v = Number(purchase_amount_usd);
  if (!isFinite(v) || v < 0) return res.status(400).json({ error: '请输入非负数' });
  const order = db.prepare('SELECT id, order_no, purchase_amount_usd, exchange_rate FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });
  const rate = Number(order.exchange_rate) || 0;
  const newCny = v * rate;
  db.prepare(`
    UPDATE purchase_orders
    SET purchase_amount_usd = ?, purchase_amount_cny = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(v, newCny, order.id);
  setAudit(res, {
    target_id: String(order.id),
    target_name: order.order_no,
    summary: `订单 ${order.order_no} 用户采购价 ${Number(order.purchase_amount_usd).toFixed(2)} → ${v.toFixed(2)}`,
  });
  res.json({ ok: true, purchase_amount_cny: newCny });
});

// 仅 BOSS：直接改采购¥（人民币采购价，确认采购时按它从分销商人民币余额扣款）。
// 和其它改价接口一样只订正记录：已扣过款的订单不补扣 / 退差额；采购(原币)和汇率不动
router.put('/orders/:id/purchase-cny', ownerRequired, (req, res) => {
  const v = Number(req.body?.purchase_amount_cny);
  if (!isFinite(v) || v < 0) return res.status(400).json({ error: '请输入非负数' });
  const order = db.prepare('SELECT id, order_no, purchase_amount_cny FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });
  const cny = Math.round(v * 100) / 100;
  db.prepare('UPDATE purchase_orders SET purchase_amount_cny = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(cny, order.id);
  setAudit(res, {
    target_id: String(order.id),
    target_name: order.order_no,
    summary: `订单 ${order.order_no} 采购¥ ${(Number(order.purchase_amount_cny) || 0).toFixed(2)} → ${cny.toFixed(2)}`,
  });
  res.json({ ok: true, purchase_amount_cny: cny });
});

// 仅 BOSS：任意订单状态下修改真实成本(原币)，按 真实 ×(1+订单加价%) 重算用户采购价(原币)与采购¥。
// 与 markup 接口一致：只订正记录，不再二次结算分销商余额。
router.put('/orders/:id/real-price', ownerRequired, (req, res) => {
  const { real_amount_usd } = req.body || {};
  const v = Number(real_amount_usd);
  if (!isFinite(v) || v < 0) return res.status(400).json({ error: '请输入非负数' });
  const order = db.prepare('SELECT id, order_no, real_amount_usd, purchase_amount_usd, markup_pct, exchange_rate FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });
  const markup = Number(order.markup_pct) || 0;
  const rate = Number(order.exchange_rate) || 0;
  const displayUsd = v * (1 + markup / 100);
  const newCny = displayUsd * rate;
  db.prepare(`
    UPDATE purchase_orders
    SET real_amount_usd = ?, purchase_amount_usd = ?, purchase_amount_cny = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(v, displayUsd, newCny, order.id);
  setAudit(res, {
    target_id: String(order.id),
    target_name: order.order_no,
    summary: `订单 ${order.order_no} 真实成本 ${(Number(order.real_amount_usd) || 0).toFixed(2)} → ${v.toFixed(2)}（采购价 ${Number(order.purchase_amount_usd || 0).toFixed(2)} → ${displayUsd.toFixed(2)}）`,
  });
  res.json({ ok: true, purchase_amount_usd: displayUsd, purchase_amount_cny: newCny });
});

// 仅 BOSS：任意订单状态下修改加价%，按 真实USD ×(1+加价%) 重算用户采购价(USD)与采购¥。
// 与 purchase-price 一致：只订正记录，不再二次结算分销商余额。real_amount_usd 不动。
router.put('/orders/:id/markup', ownerRequired, (req, res) => {
  const { markup_pct } = req.body || {};
  const v = Number(markup_pct);
  if (!isFinite(v) || v < 0) return res.status(400).json({ error: '请输入非负数' });
  const order = db.prepare('SELECT id, order_no, real_amount_usd, purchase_amount_usd, markup_pct, exchange_rate FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });
  const realUsd = Number(order.real_amount_usd) || 0;
  const rate = Number(order.exchange_rate) || 0;
  const displayUsd = realUsd * (1 + v / 100);
  const newCny = displayUsd * rate;
  db.prepare(`
    UPDATE purchase_orders
    SET markup_pct = ?, purchase_amount_usd = ?, purchase_amount_cny = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(v, displayUsd, newCny, order.id);
  setAudit(res, {
    target_id: String(order.id),
    target_name: order.order_no,
    summary: `订单 ${order.order_no} 加价% ${Number(order.markup_pct) || 0} → ${v}（采购价 $${Number(order.purchase_amount_usd || 0).toFixed(2)} → $${displayUsd.toFixed(2)}）`,
  });
  res.json({ ok: true, purchase_amount_usd: displayUsd, purchase_amount_cny: newCny });
});

// 仅 BOSS：按"当前系统采购汇率"重算单个订单的采购¥ = 采购USD × 当前汇率，
// 并把该订单的 exchange_rate 更新为当前汇率（用于补全历史导入单缺失的采购¥）。
router.post('/orders/:id/recompute-cny', ownerRequired, (req, res) => {
  const { purchaseRateForCountry, getExchangeRate } = require('../settings');
  const order = db.prepare('SELECT id, order_no, country, purchase_amount_usd, purchase_amount_cny, exchange_rate FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });
  const rate = purchaseRateForCountry(order.country) || getExchangeRate();
  if (!(rate > 0)) return res.status(400).json({ error: `无法取得 ${order.country || '该国'} 的当前采购汇率，请先在系统设置维护该国亚马逊汇率` });
  const newCny = (Number(order.purchase_amount_usd) || 0) * rate;
  db.prepare('UPDATE purchase_orders SET purchase_amount_cny = ?, exchange_rate = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(newCny, rate, order.id);
  setAudit(res, {
    target_id: String(order.id), target_name: order.order_no,
    summary: `订单 ${order.order_no} 按当前汇率重算采购¥: ${Number(order.purchase_amount_cny || 0).toFixed(2)} → ${newCny.toFixed(2)} (汇率 ${rate.toFixed(4)})`,
  });
  res.json({ ok: true, purchase_amount_cny: newCny, exchange_rate: rate });
});

// 仅 BOSS：一键补算所有"采购¥为 0 / 未计算"的订单（只补缺，不动已正常的订单）。
router.post('/orders/recompute-cny-missing', ownerRequired, (req, res) => {
  const { purchaseRateForCountry, getExchangeRate } = require('../settings');
  const fallback = getExchangeRate();
  const targets = db.prepare(`
    SELECT id, country, purchase_amount_usd FROM purchase_orders
    WHERE purchase_amount_cny IS NULL OR purchase_amount_cny = 0
  `).all();
  const rateCache = new Map();
  const rateOf = (c) => {
    if (!rateCache.has(c)) rateCache.set(c, purchaseRateForCountry(c) || fallback);
    return rateCache.get(c);
  };
  const upd = db.prepare('UPDATE purchase_orders SET purchase_amount_cny = ?, exchange_rate = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?');
  let updated = 0;
  const tx = db.transaction(() => {
    for (const o of targets) {
      const rate = rateOf(o.country);
      if (!(rate > 0)) continue;
      const usd = Number(o.purchase_amount_usd) || 0;
      if (usd <= 0) continue; // 采购USD 也为 0 的没意义，跳过
      upd.run(usd * rate, rate, o.id);
      updated++;
    }
  });
  tx();
  setAudit(res, { summary: `一键补算采购¥(零值单): 命中 ${targets.length} 单, 实际补算 ${updated} 单` });
  res.json({ ok: true, scanned: targets.length, updated });
});

// 手动新增订单（欧洲等未对接 API 的国家：货在别的系统采购，这里只录入落库，不推 DropXL）。
// 价格用 真实成本 + 加价% 模型；按采购¥从分销商余额扣款（同确认采购，admin/BOSS 订单允许透支）。
// 真实成本/加价%/PayPal汇率 仅存库，分销商 /api/orders 是列白名单，天然看不到。
router.post('/orders/manual', (req, res) => {
  const {
    user_id, order_no, country, shop_name,
    amazon_amount = 0, real_amount_usd, markup_pct,
    exchange_rate, paypal_rate, tracking_no,
    status = 'pending_shipment', distributor_refund = 0, items = [],
  } = req.body || {};

  const uid = Number(user_id);
  if (!uid) return res.status(400).json({ error: '请选择分销商' });
  const target = db.prepare('SELECT id, is_admin, is_owner FROM users WHERE id = ?').get(uid);
  if (!target) return res.status(404).json({ error: '分销商不存在' });
  const orderNo = String(order_no || '').trim();
  if (!orderNo) return res.status(400).json({ error: '请填写订单号' });
  if (!country) return res.status(400).json({ error: '请选择国家' });
  const realUsd = Number(real_amount_usd);
  const markup = Number(markup_pct);
  if (!isFinite(realUsd) || realUsd < 0) return res.status(400).json({ error: '请填写真实采购成本(USD)' });
  if (!isFinite(markup) || markup < 0) return res.status(400).json({ error: '请填写加价%' });
  if (db.prepare('SELECT id FROM purchase_orders WHERE order_no = ?').get(orderNo)) {
    return res.status(400).json({ error: '该订单号已存在' });
  }

  const { purchaseRateForCountry } = require('../settings');
  const rate = Number(exchange_rate) || purchaseRateForCountry(country) || getExchangeRate();
  if (!(rate > 0)) return res.status(400).json({ error: '无法确定采购汇率，请手动填写汇率' });

  const displayUsd = realUsd * (1 + markup / 100);
  const displayCny = displayUsd * rate;
  const refund = Number(distributor_refund) || 0;
  // 付款币种：CNY（默认）或订单原币；外币按「采购(原币)」扣款，退回额（人民币计）不做换算
  let payCur;
  try { payCur = wallet.resolvePayCurrency(country, req.body?.pay_currency); }
  catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  if (payCur !== 'CNY' && refund) return res.status(400).json({ error: '外币付款不支持分销商退回额，请改为人民币付款或将退回额置 0' });
  const deduct = Math.round((payCur === 'CNY' ? displayCny - refund : displayUsd) * 100) / 100;
  const ppRate = (paypal_rate === '' || paypal_rate == null) ? null : Number(paypal_rate);
  if (ppRate != null && (!isFinite(ppRate) || ppRate <= 0)) return res.status(400).json({ error: 'PayPal 汇率必须是正数' });

  const amzAmt = Number(amazon_amount) || 0;
  let amazonRateLocked = null;
  if (amzAmt > 0) {
    const r = db.prepare('SELECT rate FROM country_amazon_rate WHERE country = ?').get(country);
    amazonRateLocked = (r && Number(r.rate) > 0) ? Number(r.rate) : null;
  }

  const VALID = ['pending_purchase', 'pending_shipment', 'shipped', 'completed', 'cancelled', 'refunded'];
  const st = VALID.includes(status) ? status : 'pending_shipment';
  // 供货来源按 SKU 判断（HR 开头 = DropHR），只用来区分订单来源，手工订单不推送供应商
  let supplier;
  try {
    supplier = homeroots.orderSupplier((Array.isArray(items) ? items : []).map(it => String(it?.sku || '').trim()).filter(Boolean), country);
  } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }

  const bal = wallet.getBalance(uid, payCur);
  const allowOverdraft = !!(target.is_admin || target.is_owner);
  if (!allowOverdraft && bal < deduct) {
    return res.status(400).json({ error: `用户${payCur}余额不足，需要 ${wallet.fmt(payCur, deduct)}，当前 ${wallet.fmt(payCur, bal)}` });
  }

  let newId;
  const tx = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO purchase_orders
        (user_id, order_no, customer_ref, shop_name, country,
         amazon_amount, amazon_rate_locked,
         real_amount_usd, purchase_amount_usd, purchase_amount_cny, exchange_rate, markup_pct, paypal_rate,
         distributor_refund, tracking_no, status, paid_currency, paid_amount, supplier)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(uid, orderNo, orderNo, shop_name || null, country,
      amzAmt, amazonRateLocked,
      realUsd, displayUsd, displayCny, rate, markup, ppRate,
      refund, tracking_no || null, st, payCur, deduct, supplier);
    newId = info.lastInsertRowid;

    const insItem = db.prepare('INSERT INTO purchase_order_items (order_id, sku, product_name, quantity, unit_price) VALUES (?, ?, ?, ?, ?)');
    for (const it of (Array.isArray(items) ? items : [])) {
      if (!it || !String(it.sku || '').trim()) continue;
      insItem.run(newId, String(it.sku).trim(), it.product_name || '', Math.round(Number(it.quantity) || 1), Number(it.unit_price) || 0);
    }

    wallet.changeBalance(uid, payCur, -deduct, '扣除', `手工录入订单采购 - ${orderNo}`, orderNo);
  });
  tx();

  setAudit(res, {
    target_id: String(newId), target_name: orderNo,
    summary: `手工新增订单 ${orderNo}：真实 $${realUsd.toFixed(2)} ×(1+${markup}%)×${rate.toFixed(4)} = ¥${displayCny.toFixed(2)}，扣款 ${wallet.fmt(payCur, deduct)}`,
  });
  res.json({ ok: true, id: newId });
});

router.put('/orders/:id', (req, res) => {
  const { status, tracking_no, shipping_carrier, amazon_amount, amazon_tax_amount, shipping_fee } = req.body || {};
  const carrier = shipping_carrier === undefined ? null : String(shipping_carrier).trim().slice(0, 100);
  const amazonAmt = amazon_amount === undefined ? null : Number(amazon_amount);
  const amazonTax = amazon_tax_amount === undefined ? null : Number(amazon_tax_amount);
  const shipFee = shipping_fee === undefined ? null : Number(shipping_fee);

  // 若本次更新涉及 amazon_amount > 0，按订单国家查当前亚马逊汇率并一同锁定
  // amazon_amount 清空（=0）则同步把锁定汇率清掉
  let rateLocked = null;        // null = 不更新该字段
  let updateRateFlag = false;
  if (amazonAmt != null) {
    updateRateFlag = true;
    if (amazonAmt > 0) {
      const order = db.prepare('SELECT country FROM purchase_orders WHERE id = ?').get(req.params.id);
      if (order?.country) {
        const r = db.prepare('SELECT rate FROM country_amazon_rate WHERE country = ?').get(order.country);
        rateLocked = (r && Number(r.rate) > 0) ? Number(r.rate) : null;
      }
    } else {
      rateLocked = null;  // amazon_amount = 0 时清掉锁定
    }
  }

  const prev = db.prepare('SELECT id, user_id, order_no, status FROM purchase_orders WHERE id = ?').get(req.params.id);
  let refunded = '';
  db.transaction(() => {
    db.prepare(`
      UPDATE purchase_orders
      SET status = COALESCE(?, status),
          tracking_no = COALESCE(?, tracking_no),
          shipping_carrier = COALESCE(?, shipping_carrier),
          amazon_amount = COALESCE(?, amazon_amount),
          amazon_tax_amount = COALESCE(?, amazon_tax_amount),
          shipping_fee = COALESCE(?, shipping_fee),
          amazon_rate_locked = CASE WHEN ? THEN ? ELSE amazon_rate_locked END,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(status, tracking_no, carrier, amazonAmt, amazonTax, shipFee, updateRateFlag ? 1 : 0, rateLocked, req.params.id);
    // 改为「已取消」时，自动退回该订单的采购扣款到用户余额
    if (status === 'cancelled' && prev && prev.status !== 'cancelled') refunded = wallet.fmtMulti(refundOrderBalance(prev, '订单取消退款'));
  })();
  // 填写了跟踪号的待发货订单自动转为已发货（本次显式改状态时以管理员选择为准）
  if (tracking_no && !status) db.prepare("UPDATE purchase_orders SET status = 'shipped' WHERE id = ? AND status = 'pending_shipment' AND COALESCE(tracking_no, '') <> ''").run(req.params.id);
  if (refunded) setAudit(res, { target_id: String(prev.id), target_name: prev.order_no, summary: `订单 ${prev.order_no} 改为已取消，退回用户余额 ${refunded}` });
  res.json({ ok: true, refunded });
});

// 修改买家收货地址（BOSS/管理员）。分销商填错邮编/省份等时用于订正。
// 注意：仅更新本地记录，不会自动同步到供应商系统（DropXL 无修改订单接口），
// 已推送到供应商的订单如需改地址需另行联系供应商。
router.put('/orders/:id/shipping', (req, res) => {
  const order = db.prepare('SELECT id, order_no FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });
  const b = req.body || {};
  const s = (v) => (v == null ? null : String(v).trim());
  db.prepare(`
    INSERT INTO purchase_order_shipping (order_id, name, address1, address2, city, state, postal, country, phone, buyer_email)
    VALUES (@order_id, @name, @address1, @address2, @city, @state, @postal, @country, @phone, @buyer_email)
    ON CONFLICT(order_id) DO UPDATE SET
      name=@name, address1=@address1, address2=@address2, city=@city, state=@state,
      postal=@postal, country=@country, phone=@phone, buyer_email=@buyer_email
  `).run({
    order_id: order.id,
    name: s(b.name), address1: s(b.address1), address2: s(b.address2),
    city: s(b.city), state: s(b.state), postal: s(b.postal),
    country: s(b.country), phone: s(b.phone), buyer_email: s(b.buyer_email),
  });
  setAudit(res, { target_id: String(order.id), target_name: order.order_no, summary: `修改收货地址 ${order.order_no}` });
  res.json({ ok: true });
});

// 重试推送订单到供应商(DropXL)（BOSS/管理员）。用于地址/省份订正后把订单创建到供应商。
// 已推送过的订单（有 dropxl_order_id）须显式传 force=true 才允许再次推送（会在供应商新建订单），
// 前端会二次确认提示可能重复下单；再次推送失败时保留原供应商订单号。
router.post('/orders/:id/push-dropxl', async (req, res) => {
  const order = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });
  const repush = !!order.dropxl_order_id;
  if (repush && req.body?.force !== true) return res.status(400).json({ error: '该订单已推送过供应商，如需再次推送请确认后重试' });
  try {
    const dropxlOrderId = await pushOrderToSupplier(order);
    setAudit(res, { target_id: String(order.id), target_name: order.order_no, summary: `${repush ? `再次推送（原供应商单号 ${order.dropxl_order_id}）` : '手动推送'}供应商成功 ${order.order_no}` });
    res.json({ ok: true, dropxl_order_id: dropxlOrderId });
  } catch (e) {
    setAudit(res, { target_id: String(order.id), target_name: order.order_no, summary: `${repush ? '再次推送' : '手动推送'}供应商失败 ${order.order_no}` });
    res.status(502).json({ error: e.message });
  }
});

// 删除订单（BOSS/管理员）。若该订单对分销商余额有净扣款，按净额自动退回并记一笔，保证账目一致。
// 用 balance_records 的净额（扣款为负、退款为正）反向冲回，天然避免对已售后退款/已退单二次退款。
router.delete('/orders/:id', (req, res) => {
  const order = db.prepare('SELECT id, user_id, order_no FROM purchase_orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: '订单不存在' });

  let refund = '';
  db.transaction(() => {
    refund = wallet.fmtMulti(refundOrderBalance(order, '订单删除退款'));
    db.prepare('DELETE FROM purchase_order_items WHERE order_id = ?').run(order.id);
    db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(order.id);
  })();

  setAudit(res, {
    target_id: String(order.id), target_name: order.order_no,
    summary: `删除订单 ${order.order_no}${refund ? `，退回分销商余额 ${refund}` : '（无需退款）'}`,
  });
  res.json({ ok: true, refunded: refund });
});

// 亚马逊各国汇率（采购汇率 = 此汇率 × 1.012 自动推导；店主可写）
router.get('/country-amazon-rates', (req, res) => {
  const rows = db.prepare('SELECT country, rate, currency, updated_at FROM country_amazon_rate ORDER BY country').all();
  res.json(rows);
});

// 实时汇率（聚合数据）状态 + 手动立即拉取
router.get('/fx-status', permRequired('settings'), (req, res) => {
  res.json(require('../fx').getStatus());
});
router.post('/fx-refresh', permRequired('settings'), async (req, res) => {
  const result = await require('../fx').refreshAmazonRates('manual');
  setAudit(res, { summary: result.ok ? `手动拉取实时汇率: ${result.updated.map(u => `${u.currency}=${u.rate}`).join(', ')}` : `手动拉取实时汇率失败: ${result.error || '部分币种失败'}` });
  res.json(result);
});
router.put('/country-amazon-rates/:country', permRequired('settings'), (req, res) => {
  const country = decodeURIComponent(req.params.country);
  const v = Number(req.body?.rate);
  if (!isFinite(v) || v < 0) return res.status(400).json({ error: '请输入非负数' });
  const existing = db.prepare('SELECT rate FROM country_amazon_rate WHERE country = ?').get(country);
  if (!existing) return res.status(404).json({ error: '不支持的国家' });
  db.prepare('UPDATE country_amazon_rate SET rate = ?, updated_at = CURRENT_TIMESTAMP WHERE country = ?').run(v, country);
  setAudit(res, { target_name: country, summary: `${country} 亚马逊汇率 ${existing.rate} → ${v}` });
  res.json({ ok: true });
});

// 从DropXL同步所有订单状态
// 订单状态/跟踪号同步：fork 到独立子进程跑，主进程事件循环不被阻塞(DropXL 慢/超时
// 一次几分钟也不卡网站)。被 /orders/sync 路由和 scheduler 共用。
// country=null 时使用 .env 默认凭据；指定国家时用该国 DropXL token
// 返回 Promise，解析为 { total, updated, not_found, since }；失败 reject。
function syncOrdersFromDropxl({ sinceDays = 90, country = null } = {}) {
  return new Promise((resolve, reject) => {
    const { fork } = require('child_process');
    const path = require('path');
    let worker;
    try {
      worker = fork(path.join(__dirname, '..', 'workers', 'orderSync.js'));
    } catch (e) { return reject(e); }
    let settled = false, result = null, errMsg = null;
    worker.on('message', (m) => {
      if (!m) return;
      if (m.type === 'done') { settled = true; result = m.result; }
      else if (m.type === 'error') { settled = true; errMsg = m.error; }
    });
    worker.on('exit', (code) => {
      if (errMsg) return reject(new Error(errMsg));
      if (settled && result) return resolve(result);
      reject(new Error(`订单同步子进程异常退出 (code ${code})`));
    });
    worker.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
    worker.send({ type: 'start', sinceDays, country });
  });
}

router.post('/orders/sync', async (req, res) => {
  try {
    const sinceDays = Number(req.body?.days) || 90;
    // 先同步默认账号（.env，通常是美国），再同步所有已启用的额外国家账号
    const countries = db.prepare(
      "SELECT country FROM dropxl_accounts WHERE enabled = 1 AND country IS NOT NULL AND country != ''"
    ).all().map(r => r.country);
    const results = [];
    // 默认账号
    results.push(await syncOrdersFromDropxl({ sinceDays, country: null }));
    // 各国账号
    for (const c of countries) {
      try { results.push(await syncOrdersFromDropxl({ sinceDays, country: c })); }
      catch (e) { results.push({ country: c, error: e.message }); }
    }
    const merged = results.reduce((acc, r) => ({
      total: (acc.total || 0) + (r.total || 0),
      updated: (acc.updated || 0) + (r.updated || 0),
      not_found: (acc.not_found || 0) + (r.not_found || 0),
      since: r.since || acc.since,
    }), {});
    res.json({ ok: true, ...merged, details: results });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// 自动同步调度器（每 6 小时一次商品+订单双同步）
const scheduler = require('../scheduler');
router.get('/auto-sync-status', (req, res) => {
  res.json(scheduler.getStatus());
});
router.post('/auto-sync-now', permRequired('settings'), async (req, res) => {
  // 立即触发一次（不等 6 小时）
  scheduler.runOnce('manual-trigger').catch(e => console.error('[scheduler] manual run failed:', e));
  setAudit(res, { summary: '手动触发自动同步' });
  res.json({ ok: true, started: true });
});

function mapStatus(s) {
  if (!s) return 'pending_shipment';
  const v = String(s).toLowerCase();
  if (v.includes('ship') || v.includes('sent')) return 'shipped';
  if (v.includes('cancel')) return 'cancelled';
  if (v.includes('refund')) return 'refunded';
  if (v.includes('complete') || v.includes('delivered')) return 'completed';
  if (v.includes('temporary') || v.includes('draft')) return 'pending_purchase';
  return 'pending_shipment';
}

// 从 DropXL 导入历史订单（INSERT，不更新已存在的）
router.post('/orders/import-from-dropxl', async (req, res) => {
  try {
    const adminUser = db.prepare("SELECT id FROM users WHERE is_owner = 1 ORDER BY id LIMIT 1").get();
    if (!adminUser) return res.status(500).json({ error: '未找到店主账号' });
    const ownerId = adminUser.id;

    const since = req.body?.since || '2020-01-01';
    const data = await dropxl.listOrders({ submitted_at_gteq: since });
    const items = Array.isArray(data) ? data : (data?.orders || data?.items || []);

    let imported = 0, skipped = 0, failed = 0;
    const errors = [];

    const insertOrder = db.prepare(`
      INSERT INTO purchase_orders (
        user_id, order_no, customer_ref, shop_name, country,
        amazon_amount, amazon_tax_amount, shipping_fee,
        real_amount_usd, purchase_amount_usd, purchase_amount_cny,
        exchange_rate, markup_pct, distributor_refund,
        tracking_no, status, dropxl_order_id, raw_response, created_at
      ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?, ?)
    `);
    const insertItem = db.prepare(`
      INSERT INTO purchase_order_items (order_id, sku, product_name, quantity, unit_price)
      VALUES (?, ?, ?, ?, ?)
    `);

    for (const wrap of items) {
      const o = wrap?.order || wrap;
      if (!o) continue;
      const dropxlId = String(o.id || '');
      if (!dropxlId) { failed++; continue; }

      const existing = db.prepare('SELECT id FROM purchase_orders WHERE dropxl_order_id = ?').get(dropxlId);
      if (existing) { skipped++; continue; }

      // 同一订单号(= Amazon 订单号)已在本地（多为"采购商品"下单生成、但推送时未回填供应商订单号）：
      // 视为同一单，跳过并回填供应商订单号/跟踪号，避免再插入带 -<id> 后缀的重复单
      const ref = o.customer_order_reference || '';
      if (ref) {
        const local = db.prepare('SELECT id, dropxl_order_id FROM purchase_orders WHERE order_no = ?').get(ref);
        if (local) {
          if (!local.dropxl_order_id) {
            db.prepare(`UPDATE purchase_orders
              SET dropxl_order_id = ?,
                  tracking_no = CASE WHEN IFNULL(tracking_no, '') = '' THEN ? ELSE tracking_no END,
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = ?`).run(dropxlId, o.shipping_tracking || '', local.id);
          }
          skipped++;
          continue;
        }
      }
      const orderNo = ref || `DROPXL-${dropxlId}`;

      const grossTotal = Number(o.gross_total) || Number(o.total_products_after_vat) || 0;
      const tracking = o.shipping_tracking || '';
      const status = mapStatus(o.status_order_name);
      const createdAt = o.submitted_at || new Date().toISOString();

      try {
        const r = insertOrder.run(
          ownerId, orderNo, o.customer_order_reference || null,
          o.customer_company || null, o.country || null,
          grossTotal, grossTotal,
          tracking, status, dropxlId,
          JSON.stringify(o), createdAt,
        );
        const newId = r.lastInsertRowid;
        const products = o.order_products || [];
        for (const wp of products) {
          const p = wp?.order_product || wp;
          if (!p) continue;
          insertItem.run(
            newId,
            p.product_code || String(p.product_id || ''),
            p.product_name || '',
            Math.round(Number(p.quantity) || 1),
            Number(p.price) || 0,
          );
        }
        imported++;
      } catch (e) {
        failed++;
        errors.push(`${dropxlId}: ${e.message}`);
      }
    }

    res.json({
      ok: true,
      total: items.length,
      imported,
      skipped,
      failed,
      errors: errors.slice(0, 10),
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ============ 售后管理 ============
router.get('/aftersales', (req, res) => {
  const { status, q, shop_name, order_no, country, limit = 50, offset = 0 } = req.query;
  const conds = [];
  const args = [];
  if (status && status !== 'all') { conds.push('t.status = ?'); args.push(status); }
  if (country) { conds.push('t.country = ?'); args.push(country); }
  if (order_no) { conds.push('t.order_no LIKE ?'); args.push(`%${order_no.trim()}%`); }
  if (shop_name) { conds.push('po.shop_name LIKE ?'); args.push(`%${shop_name.trim()}%`); }
  if (q) {
    conds.push('(t.order_no LIKE ? OR t.title LIKE ? OR u.username LIKE ? OR po.shop_name LIKE ? OR t.supplier_order_id LIKE ? OR po.dropxl_order_id LIKE ?)');
    args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  const baseFrom = `
    FROM aftersales_tickets t
    JOIN users u ON u.id = t.user_id
    LEFT JOIN purchase_orders po ON po.order_no = t.order_no
  `;
  const rows = db.prepare(`
    SELECT t.*, u.username, u.display_name, po.shop_name, po.created_at AS order_created_at,
           po.id AS po_id, po.country AS po_country,
           COALESCE(NULLIF(t.supplier_order_id, ''), po.dropxl_order_id) AS supplier_id
    ${baseFrom}
    ${where}
    ORDER BY t.created_at DESC LIMIT ? OFFSET ?
  `).all(...args, Number(limit), Number(offset));
  // 每个工单对应订单的 SKU 商品主图（sku_images），列表显示缩略图
  attachOrderSkus(rows, { idKey: 'po_id', countryKey: 'po_country' });
  const total = db.prepare(`SELECT COUNT(*) AS c ${baseFrom} ${where}`).get(...args).c;
  // 提供候选店铺名给前端筛选下拉
  const shops = db.prepare(`
    SELECT DISTINCT po.shop_name ${baseFrom}
    WHERE po.shop_name IS NOT NULL AND po.shop_name != ''
    ORDER BY po.shop_name
  `).all().map(r => r.shop_name);
  res.json({ rows, total, shops });
});

router.get('/aftersales/:id', (req, res) => {
  const t = db.prepare(`
    SELECT t.*, u.username, u.display_name,
           COALESCE(NULLIF(t.supplier_order_id, ''), po.dropxl_order_id) AS supplier_id
    FROM aftersales_tickets t
    JOIN users u ON u.id = t.user_id
    LEFT JOIN purchase_orders po ON po.order_no = t.order_no
    WHERE t.id = ?
  `).get(req.params.id);
  if (!t) return res.status(404).json({ error: '工单不存在' });
  // 管理员打开详情即视为已读分销商的新消息
  if (t.admin_unread) db.prepare('UPDATE aftersales_tickets SET admin_unread = 0 WHERE id = ?').run(t.id);
  // mine：管理员只能撤回自己发的回复
  const messages = db.prepare('SELECT * FROM aftersales_messages WHERE ticket_id = ? ORDER BY created_at ASC').all(t.id)
    .map(m => ({ ...m, mine: !!m.is_admin && m.author === req.user.username }));
  const attachments = db.prepare('SELECT id, message_id, original_name, mimetype, size, created_at FROM aftersales_attachments WHERE ticket_id = ?').all(t.id);
  // pay_currency：关联订单的付款币种，售后退款按此币种原路退回
  res.json({ ...t, pay_currency: refundCurrencyOf(t), messages, attachments, supplier_mails: asMail.mailsForTicket(t.id) });
});

// ---- 售后工单 ↔ 供应商售后邮箱 ----
// 一键发送前预览：主题/正文（带 Order #供应商ID）、可勾选的附件、缺什么配置
router.get('/aftersales/:id/supplier-mail/preview', (req, res) => {
  try { res.json(asMail.preview(Number(req.params.id))); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/aftersales/:id/supplier-mail', async (req, res) => {
  const { body, attachment_ids, supplier_order_id } = req.body || {};
  try {
    const r = await asMail.sendToSupplier(Number(req.params.id), {
      body, attachmentIds: attachment_ids, supplierOrderId: supplier_order_id, admin: req.user.username,
    });
    setAudit(res, { target_id: String(req.params.id), summary: `售后工单 #${req.params.id} 发邮件给供应商（Order #${r.supplier_order_id}，附件 ${r.attachments} 个）` });
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// 审核供应商回信：通过 = 作为管理员消息转给分销商（可先改内容、勾选附件）；驳回 = 不转
router.post('/aftersales/supplier-mails/:mid/approve', (req, res) => {
  const { content, file_ids } = req.body || {};
  try {
    asMail.approveReply(Number(req.params.mid), { content, fileIds: file_ids, admin: req.user.username });
    setAudit(res, { target_id: String(req.params.mid), summary: `审核通过供应商回信 #${req.params.mid}，已转给分销商` });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/aftersales/supplier-mails/:mid/reject', (req, res) => {
  try {
    asMail.rejectReply(Number(req.params.mid), req.user.username);
    setAudit(res, { target_id: String(req.params.mid), summary: `驳回供应商回信 #${req.params.mid}（不转给分销商）` });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// 立即收取供应商回信（平时每 3 分钟自动收一次）
router.post('/aftersales/supplier-mail/fetch', async (req, res) => {
  res.json(await asMail.fetchNow());
});

// 管理员/BOSS 代用户提交售后工单（客服代提、历史订单补录）
router.post('/aftersales', upload.array('files', 10), (req, res) => {
  const { user_id, order_no, country, reason, description, priority } = req.body || {};
  if (!order_no || !order_no.trim()) return res.status(400).json({ error: '请填写订单号' });
  if (!reason) return res.status(400).json({ error: '请选择售后原因' });
  if (!description || !description.trim()) return res.status(400).json({ error: '请填写备注说明' });

  const no = order_no.trim();
  // 在系统全部订单里按订单号匹配（订单号全局唯一）：找到了 → 国家取订单的，工单归属下单用户（不管选的是谁）；
  // 找不到（历史单）→ 归属所选用户，国家必须手选
  const order = db.prepare('SELECT id, country, user_id FROM purchase_orders WHERE order_no = ?').get(no);
  const ownerId = order ? order.user_id : user_id;
  if (!ownerId) return res.status(400).json({ error: '系统里没有这个订单，请选择归属用户' });
  const user = db.prepare('SELECT id, username, display_name FROM users WHERE id = ?').get(ownerId);
  if (!user) return res.status(404).json({ error: '用户不存在' });
  const ticketCountry = order?.country || country || null;
  if (!ticketCountry) return res.status(400).json({ error: '系统里没有这个订单，无法自动识别国家，请选择国家' });
  const reassigned = !!(order && user_id && Number(user_id) !== Number(order.user_id));

  const tx = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO aftersales_tickets (user_id, order_id, order_no, country, title, reason, description, priority, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(user.id, order?.id || null, no, ticketCountry,
      `售后申请 - ${reason}`, reason, description, priority || '中优先级');
    const ticketId = info.lastInsertRowid;
    const insAtt = db.prepare('INSERT INTO aftersales_attachments (ticket_id, filename, original_name, mimetype, size) VALUES (?, ?, ?, ?, ?)');
    for (const f of req.files || []) {
      insAtt.run(ticketId, f.filename, Buffer.from(f.originalname, 'latin1').toString('utf8'), f.mimetype, f.size);
    }
    return ticketId;
  });

  const id = tx();
  setAudit(res, {
    target_id: String(id),
    target_name: no,
    summary: `代用户 ${user.display_name || user.username} 提交售后工单 #${id}（订单 ${no}，${reason}）`,
  });
  res.json({ ok: true, id, assigned_to: user.display_name || user.username, reassigned });
});

const AS_COUNTRIES = ['美国', '英国', '德国', '法国', '荷兰', '意大利', '西班牙', '波兰'];
router.put('/aftersales/:id', (req, res) => {
  const { status, admin_note, refund_amount, priority, country } = req.body || {};
  // 补填 / 改正工单国家（旧工单可能没国家）
  if (country !== undefined) {
    if (!AS_COUNTRIES.includes(country)) return res.status(400).json({ error: '国家不正确' });
    db.prepare('UPDATE aftersales_tickets SET country = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(country, req.params.id);
  }
  db.prepare(`
    UPDATE aftersales_tickets
    SET status = COALESCE(?, status),
        admin_note = COALESCE(?, admin_note),
        refund_amount = COALESCE(?, refund_amount),
        priority = COALESCE(?, priority),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(status, admin_note, refund_amount, priority, req.params.id);
  res.json({ ok: true });
});

// 店主删除售后工单（连带消息/附件物理记录一起清掉；附件文件本身不动避免误删别的）
router.delete('/aftersales/:id', ownerRequired, (req, res) => {
  const t = db.prepare('SELECT id FROM aftersales_tickets WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: '工单不存在' });
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM aftersales_messages WHERE ticket_id = ?').run(t.id);
    db.prepare('DELETE FROM aftersales_attachments WHERE ticket_id = ?').run(t.id);
    db.prepare('DELETE FROM aftersales_tickets WHERE id = ?').run(t.id);
  });
  tx();
  res.json({ ok: true });
});

router.post('/aftersales/:id/reply', upload.array('files', 10), (req, res) => {
  const { content } = req.body || {};
  const t = db.prepare('SELECT * FROM aftersales_tickets WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: '工单不存在' });
  const files = req.files || [];
  if (!(content && content.trim()) && files.length === 0) return res.status(400).json({ error: '请填写回复或添加附件' });
  const tx = db.transaction(() => {
    const info = db.prepare('INSERT INTO aftersales_messages (ticket_id, author, is_admin, content) VALUES (?, ?, 1, ?)').run(t.id, req.user.username, content || '');
    const msgId = info.lastInsertRowid;
    const insAtt = db.prepare('INSERT INTO aftersales_attachments (ticket_id, message_id, filename, original_name, mimetype, size) VALUES (?, ?, ?, ?, ?, ?)');
    for (const f of files) insAtt.run(t.id, msgId, f.filename, Buffer.from(f.originalname, 'latin1').toString('utf8'), f.mimetype, f.size);
    db.prepare('UPDATE aftersales_tickets SET has_new_message = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(t.id);
  });
  tx();
  res.json({ ok: true });
});

// 管理员撤回自己发送的回复
router.post('/aftersales/:id/messages/:mid/recall', (req, res) => {
  const m = db.prepare('SELECT id, is_admin, author, recalled FROM aftersales_messages WHERE id = ? AND ticket_id = ?').get(req.params.mid, req.params.id);
  if (!m) return res.status(404).json({ error: '消息不存在' });
  if (!m.is_admin || m.author !== req.user.username) return res.status(403).json({ error: '只能撤回自己发送的消息' });
  if (!m.recalled) {
    db.transaction(() => {
      db.prepare("UPDATE aftersales_messages SET recalled = 1, content = '' WHERE id = ?").run(m.id);
      db.prepare('DELETE FROM aftersales_attachments WHERE message_id = ?').run(m.id);
    })();
  }
  res.json({ ok: true });
});

// 管理员处理售后退款：直接给用户加余额并标记工单已完成。
// 按关联订单的实际付款币种原路退回（外币付的退到该外币余额），金额以该币种填写；无关联/旧订单按人民币。
router.post('/aftersales/:id/refund', (req, res) => {
  const { amount, description } = req.body || {};
  const amt = Number(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: '请输入退款金额' });
  const t = db.prepare('SELECT * FROM aftersales_tickets WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: '工单不存在' });
  const cur = refundCurrencyOf(t);

  const tx = db.transaction(() => {
    wallet.changeBalance(t.user_id, cur, amt, '退款', description || `订单退款: ${t.order_no}`, t.order_no);
    db.prepare(`
      UPDATE aftersales_tickets
      SET status = 'completed', refund_amount = ?, refund_currency = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(amt, cur, t.id);
  });
  tx();
  res.json({ ok: true, currency: cur });
});

// 售后工单关联订单的付款币种（找不到订单或旧订单未记录时为 CNY）
function refundCurrencyOf(t) {
  const o = t.order_id
    ? db.prepare('SELECT paid_currency FROM purchase_orders WHERE id = ?').get(t.order_id)
    : (t.order_no ? db.prepare('SELECT paid_currency FROM purchase_orders WHERE order_no = ?').get(t.order_no) : null);
  return o?.paid_currency || 'CNY';
}

// ============ 导出 DropXL 采购模板 ============
const XLSX_LIB = require('xlsx');
// 欧洲订单采购模板的完整表头（顺序与模板文件一致）
const EU_TEMPLATE_HEADER = [
  'order-id', 'order-item-id', 'purchase-date', 'payments-date', 'buyer-email', 'buyer-name', 'buyer-phone-number',
  'shop-sku', 'product-name-extra', 'quantity-purchased', 'currency', 'item-price', 'item-tax', 'shipping-price',
  'shipping-tax', 'ship-service-level', 'recipient-name', 'ship-address-1', 'ship-address-2', 'ship-address-3',
  'ship-city', 'ship-state', 'ship-postal-code', 'ship-country', 'ship-phone-number', 'delivery-start-date',
  'product-name', 'shop-name', 'sku', 'remark', 'is-business-order', 'purchase-order-number', 'price-designation', 'is-iba',
];

// 与订单管理列表用同一套筛选条件（状态/搜索/国家/用户/创建时间），只导出当前筛选结果。
// format='eu' 时导出欧洲订单采购模板（34 列，仅填映射列，shop-name 固定为 1）。
// 导入物流信息：按表格「订单号」匹配订单编号，回填「承运人」「物流跟踪号」。
// 承运人为 - 或空的行不处理；跟踪号为空时只更新承运人。填了跟踪号的待发货订单自动转为已发货。
const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
router.post('/orders/import-tracking', memUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '请上传文件' });
  let rows;
  try {
    const wb = XLSX_LIB.read(req.file.buffer, { type: 'buffer' });
    rows = XLSX_LIB.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  } catch (e) {
    return res.status(400).json({ error: '文件解析失败，请上传 xlsx 表格' });
  }
  if (!rows.length || !('订单号' in rows[0]) || !('承运人' in rows[0]) || !('物流跟踪号' in rows[0])) {
    return res.status(400).json({ error: '表格缺少「订单号」「承运人」「物流跟踪号」列' });
  }

  // 同一订单多行（多商品）只取第一条有效行；跟踪号去掉重复项（如 "A,A" → "A"）
  const byOrder = new Map();
  let skipped = 0;
  for (const r of rows) {
    const orderNo = String(r['订单号']).trim();
    const carrier = String(r['承运人']).trim();
    if (!orderNo) continue;
    if (!carrier || carrier === '-') { skipped++; continue; }
    if (byOrder.has(orderNo)) continue;
    const tracking = [...new Set(String(r['物流跟踪号']).split(/[,，]/).map(t => t.trim()).filter(Boolean))].join(',');
    byOrder.set(orderNo, { carrier: carrier.slice(0, 100), tracking });
  }

  const find = db.prepare('SELECT id FROM purchase_orders WHERE order_no = ?');
  const upd = db.prepare(`
    UPDATE purchase_orders
    SET shipping_carrier = ?,
        tracking_no = COALESCE(NULLIF(?, ''), tracking_no),
        status = CASE WHEN status = 'pending_shipment' AND NULLIF(?, '') IS NOT NULL THEN 'shipped' ELSE status END,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);
  let updated = 0;
  const notFound = [];
  db.transaction(() => {
    for (const [orderNo, v] of byOrder) {
      const o = find.get(orderNo);
      if (!o) { notFound.push(orderNo); continue; }
      upd.run(v.carrier, v.tracking, v.tracking, o.id);
      updated++;
    }
  })();

  setAudit(res, { summary: `导入物流信息：更新 ${updated} 单，未匹配 ${notFound.length} 单，跳过承运人为 - 的 ${skipped} 行` });
  res.json({ ok: true, updated, skipped, not_found: notFound });
});

router.post('/orders/dropxl-template-export', (req, res) => {
  const { status, q, user_id, country, start, end, format, ids } = req.body || {};
  const conds = [];
  const args = [];
  // 勾选导出：传入订单 id 时只导出勾选的订单，忽略其他筛选条件
  const pickedIds = Array.isArray(ids) ? ids.map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 5000) : [];
  if (pickedIds.length) { conds.push(`po.id IN (${pickedIds.map(() => '?').join(',')})`); args.push(...pickedIds); }
  else if (status && status !== 'all') { conds.push('po.status = ?'); args.push(status); }
  if (user_id) { conds.push('po.user_id = ?'); args.push(user_id); }
  if (country) { conds.push('po.country = ?'); args.push(country); }
  if (q) {
    conds.push('(po.order_no LIKE ? OR u.username LIKE ? OR u.display_name LIKE ? OR po.shop_name LIKE ?)');
    args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  if (start) { conds.push('po.created_at >= ?'); args.push(start); }
  if (end) { conds.push('po.created_at <= ?'); args.push(end); }
  // 至少指定一个筛选条件，避免无条件拉全表
  if (conds.length === 0) {
    return res.status(400).json({ error: '请先选择状态 / 搜索 / 时间范围再导出采购模板' });
  }
  // 这是 DropLJ（DropXL）的采购模板，DropHR 订单不导出
  conds.push("COALESCE(po.supplier, '') <> 'drophr'");
  const where = 'WHERE ' + conds.join(' AND ');

  const orders = db.prepare(`
    SELECT po.id, po.order_no, po.customer_ref,
           pos.name, pos.address1, pos.address2, pos.city, pos.state,
           pos.postal, pos.country, pos.phone, pos.buyer_email
    FROM purchase_orders po
    JOIN users u ON u.id = po.user_id
    LEFT JOIN purchase_order_shipping pos ON pos.order_id = po.id
    ${where}
    ORDER BY po.id ASC
  `).all(...args);

  if (orders.length === 0) {
    return res.status(404).json({ error: '没有符合条件的订单可导出' });
  }

  const itemsByOrder = new Map();
  const items = db.prepare(`
    SELECT order_id, sku, quantity FROM purchase_order_items
    WHERE order_id IN (${orders.map(() => '?').join(',')})
  `).all(...orders.map(o => o.id));
  for (const it of items) {
    if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, []);
    itemsByOrder.get(it.order_id).push(it);
  }

  // 展开成 DropXL 12 列 (一行 = 一个 product_code)
  const dropxlRows = [];
  for (const o of orders) {
    const its = itemsByOrder.get(o.id) || [];
    for (const it of its) {
      dropxlRows.push({
        order_reference: o.order_no,
        product_code: it.sku,
        quantity: it.quantity,
        address: o.address1 || '',
        address2: o.address2 || '',
        province: o.state || '',
        city: o.city || '',
        country: o.country || '',
        postal_code: o.postal || '',
        phone: o.phone || '',
        name: o.name || '',
        email: o.buyer_email || '',
      });
    }
  }

  if (dropxlRows.length === 0) {
    return res.status(404).json({ error: '订单存在但没有任何商品行可导出' });
  }

  // 标记这些订单为已导出
  const now = new Date().toISOString();
  const mark = db.prepare('UPDATE purchase_orders SET dropxl_exported_at = ? WHERE id = ?');
  const tx = db.transaction(() => {
    for (const o of orders) mark.run(now, o.id);
  });
  tx();

  const isEu = format === 'eu';
  const wb = XLSX_LIB.utils.book_new();
  if (isEu) {
    // DropXL 列 → 欧洲订单采购模板列；未列出的列留空
    const euRows = dropxlRows.map(r => ({
      'order-id': r.order_reference,
      'sku': r.product_code,
      'quantity-purchased': r.quantity,
      'ship-address-1': r.address,
      'ship-address-2': r.address2,
      'ship-state': r.province,
      'ship-city': r.city,
      'ship-country': r.country,
      'ship-postal-code': r.postal_code,
      'ship-phone-number': r.phone,
      'recipient-name': r.name,
      'buyer-email': r.email,
      'shop-name': 1,
    }));
    const ws = XLSX_LIB.utils.json_to_sheet(euRows, { header: EU_TEMPLATE_HEADER });
    XLSX_LIB.utils.book_append_sheet(wb, ws, '采购订单模板');
  } else {
    const ws = XLSX_LIB.utils.json_to_sheet(dropxlRows, {
      header: ['order_reference', 'product_code', 'quantity', 'address', 'address2', 'province', 'city', 'country', 'postal_code', 'phone', 'name', 'email'],
    });
    ws['!cols'] = [
      { wch: 22 }, { wch: 14 }, { wch: 8 }, { wch: 32 }, { wch: 20 }, { wch: 8 }, { wch: 16 },
      { wch: 8 }, { wch: 14 }, { wch: 22 }, { wch: 24 }, { wch: 32 },
    ];
    XLSX_LIB.utils.book_append_sheet(wb, ws, 'DropXL Purchase Orders');
  }
  const buf = XLSX_LIB.write(wb, { type: 'buffer', bookType: 'xlsx' });

  setAudit(res, { summary: `导出${isEu ? '欧洲' : ' DropXL '}采购模板：${orders.length} 个订单 / ${dropxlRows.length} 行商品` });
  const fileName = `${isEu ? 'eu' : 'dropxl'}-purchase-orders-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.xlsx`;
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// ============ 导出订单列表（管理员）============
// 与订单管理列表用同一套筛选条件（状态/搜索/用户/创建时间）导出当前筛选结果；
// all=true 时不带任何条件导出全部订单。
// 生成一律 fork 到 workers/orderExport.js：purchase_orders 可达数十万行，全部导出要
// 全表排序 + 写几十 MB xlsx，放主线程会把整站（前端静态资源 + 全部 API）卡死。
// 仅管理员可达（authRequired+adminRequired），分销商无法访问；成本相关列仅在管理员可见范围内导出。
const EXPORT_TMP_DIR = path.join(__dirname, '..', '..', 'data', 'exports-tmp');
fs.mkdirSync(EXPORT_TMP_DIR, { recursive: true });

router.post('/orders/export', (req, res) => {
  const { status, q, user_id, country, start, end, all } = req.body || {};
  const filters = {};
  if (!all) {
    if (status && status !== 'all') filters.status = status;
    if (user_id) filters.user_id = user_id;
    if (country) filters.country = country;
    if (q) filters.q = q;
    if (start) filters.start = start;
    if (end) filters.end = end;
    // 至少指定一个筛选条件，避免误点"导出订单"就拉全表（全表导出走 all=true）
    if (Object.keys(filters).length === 0) {
      return res.status(400).json({ error: '请先选择状态 / 搜索 / 时间范围再导出，或使用「导出全部订单」' });
    }
  }

  const tmpFile = path.join(EXPORT_TMP_DIR, `orders-${Date.now()}-${Math.random().toString(36).slice(2)}.xlsx`);
  const cleanup = () => { try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {} };

  const { fork } = require('child_process');
  let worker;
  try {
    worker = fork(path.join(__dirname, '..', 'workers', 'orderExport.js'));
  } catch (e) {
    return res.status(500).json({ error: '无法启动导出进程：' + e.message });
  }

  let settled = false;
  // 客户端中途取消下载时，杀掉子进程并清理临时文件
  res.on('close', () => { if (!settled) { settled = true; try { worker.kill(); } catch {} cleanup(); } });

  worker.on('message', (m) => {
    if (!m || settled) return;
    if (m.type === 'done') {
      settled = true;
      if (m.rows === 0) {
        cleanup();
        return res.status(404).json({ error: '没有符合条件的订单可导出' });
      }
      setAudit(res, { summary: `导出订单列表（${all ? '全部' : '筛选结果'}）：${m.rows} 个订单` });
      const fileName = `orders-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.xlsx`;
      res.sendFile(tmpFile, {
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${fileName}"`,
          'Cache-Control': 'private, max-age=0',
        },
      }, () => cleanup());
    } else if (m.type === 'error') {
      settled = true;
      cleanup();
      if (!res.headersSent) res.status(500).json({ error: '生成失败：' + m.error });
    }
  });
  worker.on('exit', (codeNum) => {
    if (!settled) {
      settled = true;
      cleanup();
      if (!res.headersSent) res.status(500).json({ error: `导出进程异常退出（code ${codeNum}）` });
    }
  });
  worker.on('error', (e) => {
    if (!settled) {
      settled = true;
      cleanup();
      if (!res.headersSent) res.status(500).json({ error: '导出进程错误：' + e.message });
    }
  });

  worker.send({ type: 'start', filters, isAdmin: canViewCost(req.user), filePath: tmpFile });
});

// ============ 系统设置（BOSS 或被授权 settings 权限的管理员） ============
const { getExchangeRate, setSetting, getSetting } = require('../settings');

router.get('/settings', permRequired('settings'), (req, res) => {
  const fxKey = (getSetting('juhe_fx_api_key') || '').trim();
  res.json({
    exchange_rate_cny_per_usd: getExchangeRate(),
    // 只回是否已配置 + 末 4 位，不回完整 Key
    juhe_fx_api_key_set: !!fxKey,
    juhe_fx_api_key_hint: fxKey ? `****${fxKey.slice(-4)}` : '',
  });
});

router.put('/settings', permRequired('settings'), (req, res) => {
  const { exchange_rate_cny_per_usd, juhe_fx_api_key } = req.body || {};
  if (exchange_rate_cny_per_usd !== undefined) {
    const v = Number(exchange_rate_cny_per_usd);
    if (!isFinite(v) || v <= 0) return res.status(400).json({ error: '汇率必须是正数' });
    setSetting('exchange_rate_cny_per_usd', v);
    setAudit(res, { summary: `修改人民币/美元汇率: ${v}` });
  }
  if (juhe_fx_api_key !== undefined) {
    const k = String(juhe_fx_api_key).trim();
    setSetting('juhe_fx_api_key', k);
    setAudit(res, { summary: k ? '更新汇率 API Key' : '清空汇率 API Key' });
  }
  res.json({ ok: true, exchange_rate_cny_per_usd: getExchangeRate() });
});

// ============ 售后邮箱（仅店主）：我的售后发件/收件邮箱 + 各国家供应商售后邮箱 ============
// 供应商邮箱只写不读：任何接口都不返回邮箱本身，只返回哪些国家已配置
router.get('/settings/aftersales-mail', ownerRequired, (req, res) => res.json(asMail.publicConfig()));
router.put('/settings/aftersales-mail', ownerRequired, (req, res) => {
  try {
    const body = req.body || {};
    asMail.saveConfig(body);
    if (body.suppliers) asMail.saveSupplierEmails(body.suppliers);
    setAudit(res, { summary: '更新售后邮箱设置' });
    res.json({ ok: true, ...asMail.publicConfig() });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// 测试：SMTP 登录 + IMAP 收一次
router.post('/settings/aftersales-mail/test', ownerRequired, async (req, res) => {
  const c = asMail.getConfig();
  const out = { smtp: null, imap: null };
  if (asMail.canSend(c)) {
    const t = require('nodemailer').createTransport({ host: c.smtpHost, port: c.smtpPort, secure: c.smtpSecure, auth: { user: c.user, pass: c.pass }, connectionTimeout: 15000 });
    try { await t.verify(); out.smtp = 'ok'; } catch (e) { out.smtp = String(e.message || e); } finally { t.close(); }
  } else out.smtp = '未配置';
  out.imap = asMail.canReceive(c) ? ((r) => (r.ok ? 'ok' : r.error))(await asMail.fetchNow()) : '未配置';
  res.json(out);
});

// ============ SMTP 邮件设置（仅店主：用于 BOSS 密码找回，管理员可改会导致验证码被截获） ============
router.get('/settings/smtp', ownerRequired, (req, res) => {
  const { getSmtpConfig } = require('../mailer');
  const c = getSmtpConfig();
  res.json({
    smtp_host: c.host, smtp_port: c.port, smtp_secure: c.secure,
    smtp_user: c.user, smtp_from: c.from,
    // 密码不回传完整值，只回是否已配置
    smtp_pass_set: !!c.pass,
  });
});

router.put('/settings/smtp', ownerRequired, (req, res) => {
  const { smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass, smtp_from } = req.body || {};
  if (smtp_host !== undefined) setSetting('smtp_host', String(smtp_host).trim());
  if (smtp_port !== undefined) {
    const p = Number(smtp_port);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) return res.status(400).json({ error: '端口必须是 1-65535 的整数' });
    setSetting('smtp_port', p);
  }
  if (smtp_secure !== undefined) setSetting('smtp_secure', smtp_secure ? '1' : '0');
  if (smtp_user !== undefined) setSetting('smtp_user', String(smtp_user).trim());
  if (smtp_pass !== undefined && smtp_pass !== '') setSetting('smtp_pass', String(smtp_pass));
  if (smtp_from !== undefined) setSetting('smtp_from', String(smtp_from).trim());
  setAudit(res, { summary: '更新 SMTP 邮件设置' });
  res.json({ ok: true });
});

// 发一封测试邮件到 BOSS 自己的预留邮箱，验证 SMTP 配置可用
router.post('/settings/smtp-test', ownerRequired, async (req, res) => {
  const { sendMail } = require('../mailer');
  const me = db.prepare('SELECT email FROM users WHERE id = ?').get(req.user.id);
  const to = String(me?.email || '').trim();
  if (!to.includes('@')) return res.status(400).json({ error: '请先在 个人资料 中填写你的邮箱' });
  try {
    await sendMail({ to, subject: '【B2BSXLJ】SMTP 测试邮件', text: '收到此邮件说明 SMTP 配置正确，管理员密码找回功能可用。' });
    res.json({ ok: true, message: `测试邮件已发送到 ${to}` });
  } catch (e) {
    // 带上实际收件地址：550 类"收件人不存在"报错多半是个人资料邮箱写错/混入全角字符
    res.status(502).json({ error: `发送失败（收件人 ${to}）：` + e.message });
  }
});

module.exports = router;
module.exports.syncOrdersFromDropxl = syncOrdersFromDropxl;
