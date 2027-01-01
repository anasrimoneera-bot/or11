// DropHR（HomeRoots）：产品展示（所有登录用户）+ 系统设置（有「系统设置」权限的管理员）：上传 Feed 文件导入产品、
// 订单用的 API 配置 / 测试 / 立即查订单状态
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const db = require('../db');
const { authRequired, permRequired, ownerRequired } = require('../middleware/auth');
const hr = require('../homeroots');
const CATEGORY_ZH = require('../homerootsCategoryZh');
const jobs = require('../homerootsJobs');
const { priceFactor, toPrice } = require('./catalog');

const router = express.Router();
router.use(authRequired);

// Feed 文件先存到临时目录（Product Info Feed 三百多 MB），导入子进程用完就删
const FEED_TMP = path.join(__dirname, '..', '..', 'data', 'uploads-tmp');
fs.mkdirSync(FEED_TMP, { recursive: true });
const feedUpload = multer({
  storage: multer.diskStorage({
    destination: FEED_TMP,
    filename: (req, file, cb) => cb(null, `homeroots-feed-${Date.now()}-${Math.random().toString(36).slice(2)}${/\.xlsx$/i.test(file.originalname) ? '.xlsx' : '.csv'}`),
  }),
  limits: { fileSize: 1024 * 1024 * 1024, files: 3 },
  fileFilter: (req, file, cb) => cb(null, /\.(csv|xlsx)$/i.test(file.originalname)),
});

const parse = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };
// 价格 = 进货价（当前价 + 运费）× (1+增值税%) × (1+美国加价%) × (1+用户加价%)，只返回最终价
const priced = (p, factor) => { const c = hr.costOf(p); return c != null ? toPrice(c, factor) : null; };

// 分类导航：HomeRoots 分类树（同步时存表）+ 每个分类的产品数（含下级，往上逐级加）；只返回有产品的分类
const Q_CATS = db.prepare('SELECT c_id AS id, name, parent FROM homeroots_categories WHERE active = 1');
// 只算在售的（在最近一份库存价格 feed 里的）
const Q_CAT_COUNTS = db.prepare(`SELECT category_id AS id, COUNT(*) AS total, IFNULL(SUM(stock > 0), 0) AS in_stock
  FROM homeroots_products WHERE active = 1 AND category_id IS NOT NULL GROUP BY category_id`);
const Q_ALL_COUNT = db.prepare('SELECT COUNT(*) AS total, IFNULL(SUM(stock > 0), 0) AS in_stock FROM homeroots_products WHERE active = 1');
// 分类中文名：BOSS 手工改的优先，其次内置译名；都没有返回 null（页面显示英文）
const Q_ZH = db.prepare('SELECT c_id, zh FROM homeroots_category_zh');
const zhMap = () => new Map(Q_ZH.all().map(r => [r.c_id, r.zh]));
const zhOf = (id, overrides) => overrides.get(id) || CATEGORY_ZH[id] || null;

router.get('/categories', (req, res) => {
  const overrides = zhMap();
  const byId = new Map(Q_CATS.all().map(c => [c.id, { ...c, zh: zhOf(c.id, overrides), total: 0, in_stock: 0 }]));
  for (const r of Q_CAT_COUNTS.all()) {
    for (let n = byId.get(r.id), depth = 0; n && depth < 10; n = byId.get(n.parent), depth++) {
      n.total += r.total;
      n.in_stock += r.in_stock;
    }
  }
  res.json({ ...Q_ALL_COUNT.get(), categories: [...byId.values()].filter(c => c.total > 0) });
});

// 某个分类及其全部下级的 c_id（产品挂在最底层分类上）
function categoryWithChildren(id) {
  const kids = new Map();
  for (const c of Q_CATS.all()) { if (!kids.has(c.parent)) kids.set(c.parent, []); kids.get(c.parent).push(c.id); }
  const out = [id];
  for (let i = 0; i < out.length && out.length < 2000; i++) out.push(...(kids.get(out[i]) || []));
  return out;
}

// 分类路径：英文「Bed & Bath > Mattresses」+ 中文「卧室与卫浴 > 床垫」（没译名的那级用英文）
function categoryPath(id) {
  const byId = new Map(Q_CATS.all().map(c => [c.id, c]));
  const overrides = zhMap();
  const en = [], zh = [];
  for (let n = byId.get(id), depth = 0; n && depth < 10; n = byId.get(n.parent), depth++) {
    en.unshift(n.name);
    zh.unshift(zhOf(n.id, overrides) || n.name);
  }
  return en.length ? { en: en.join(' > '), zh: zh.join(' > ') } : null;
}

router.get('/products', (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Math.min(Math.max(Number(req.query.limit) || 24, 1), 60);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const conds = ['active = 1'];
  const args = [];
  if (req.query.in_stock === '1') conds.push('stock > 0');
  const cat = Number(req.query.category);
  if (Number.isInteger(cat) && cat > 0) {
    const ids = categoryWithChildren(cat);
    conds.push(`category_id IN (${ids.map(() => '?').join(',')})`);
    args.push(...ids);
  }
  if (q) { conds.push('(sku LIKE ? OR title LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  const where = `WHERE ${conds.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS c FROM homeroots_products ${where}`).get(...args).c;
  const rows = db.prepare(`SELECT sku, title, stock, images, price, sales_price, sales_start, sales_end, shipping_cost
    FROM homeroots_products ${where} ORDER BY ocid LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const factor = priceFactor(hr.COUNTRY, req.user.id);
  res.json({
    total,
    rows: rows.map(p => ({ sku: p.sku, title: p.title, stock: p.stock, image_url: hr.firstImage(p.images), price: priced(p, factor) })),
  });
});

// 同一组父子变体（parent_child feed）里在售的全部款式；只有自己一个就不返回
const Q_FAMILY = db.prepare(`SELECT p.ocid, p.sku, p.title, p.stock, p.images, p.price, p.sales_price, p.sales_start, p.sales_end, p.shipping_cost, f.variants
  FROM homeroots_families f JOIN homeroots_products p ON p.ocid = f.ocid
  WHERE f.parent_sku = (SELECT parent_sku FROM homeroots_families WHERE ocid = ?) AND p.active = 1 ORDER BY p.ocid`);

router.get('/products/:sku', (req, res) => {
  const ocid = hr.ocidOf(req.params.sku) ?? (Number.isInteger(Number(req.params.sku)) ? Number(req.params.sku) : null);
  const p = ocid == null ? null : db.prepare('SELECT * FROM homeroots_products WHERE ocid = ?').get(ocid);
  if (!p) return res.status(404).json({ error: '没有这个 DropHR 产品' });
  if (!p.active) return res.status(404).json({ error: '这个产品 HomeRoots 已不再代发（不在最新的 feed 里）' });
  const factor = priceFactor(hr.COUNTRY, req.user.id);
  const family = Q_FAMILY.all(ocid);
  res.json({
    family: family.length > 1
      ? family.map(m => ({ sku: m.sku, title: m.title, stock: m.stock, image_url: hr.firstImage(m.images), price: priced(m, factor), variants: parse(m.variants, []) }))
      : [],
    sku: p.sku, barcode: p.barcode, title: p.title, description: p.description,
    bullets: parse(p.bullets, []), images: parse(p.images, []), attributes: parse(p.attributes, []), specs: parse(p.specs, {}),
    stock: p.stock, eta: p.stock > 0 ? null : p.eta, leadtime: p.leadtime, inventory_at: p.inventory_at,
    price: priced(p, factor),
    category_id: p.category_id, ...(() => {
      const path = p.category_id ? categoryPath(p.category_id) : null;
      return { category_path: path?.en || null, category_path_zh: path?.zh || null };
    })(),
  });
});

// BOSS 改某个分类的中文名（留空 = 恢复内置译名），同 DropLJ 产品页的 ✎
router.put('/admin/category-zh/:id', ownerRequired, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: '分类不对' });
  const zh = String(req.body?.zh || '').trim().slice(0, 50);
  if (zh) db.prepare('INSERT INTO homeroots_category_zh (c_id, zh) VALUES (?, ?) ON CONFLICT(c_id) DO UPDATE SET zh = excluded.zh').run(id, zh);
  else db.prepare('DELETE FROM homeroots_category_zh WHERE c_id = ?').run(id);
  res.json({ ok: true, zh: zh || CATEGORY_ZH[id] || null });
});

// ---------- 系统设置：订单用的 API 配置（Token 只写不读，只返回是否已配置和末 4 位）----------
const settingsPerm = permRequired('settings');
function publicConfig() {
  const c = hr.config();
  return { has_token: !!c.token, token_tail: c.token ? c.token.slice(-4) : '', base_url: c.base, default_base_url: hr.DEFAULT_BASE, enabled: c.enabled };
}

router.get('/admin/config', settingsPerm, (req, res) => res.json({ ...publicConfig(), sync: jobs.status() }));

router.put('/admin/config', settingsPerm, (req, res) => {
  const { token, clear_token, base_url, enabled } = req.body || {};
  if (typeof token === 'string' && token.trim()) hr.setSetting('homeroots_token', token.trim());
  if (clear_token === true) hr.setSetting('homeroots_token', '');
  if (base_url !== undefined) {
    const b = String(base_url || '').trim();
    if (b && !/^https:\/\/[^\s/]+/i.test(b)) return res.status(400).json({ error: 'API 地址要以 https:// 开头' });
    hr.setSetting('homeroots_base_url', b);
  }
  if (enabled !== undefined) hr.setSetting('homeroots_enabled', enabled ? '1' : '0');
  res.json({ ok: true, ...publicConfig() });
});

// 测试连接：用一个不存在的 PO 查订单状态（Token 不对会返回 401 / 403）
router.post('/admin/test', settingsPerm, async (req, res) => {
  if (!hr.hasApi()) return res.status(400).json({ ok: false, error: '请先填写 Personal Access Token' });
  try {
    await hr.orderStatus(`ERP-CONNECTION-TEST-${Date.now()}`);
    res.json({ ok: true });
  } catch (e) {
    // 查不到这个 PO（404 / 422）也说明 Token 能用
    if ([404, 422].includes(e.status)) return res.json({ ok: true });
    res.json({ ok: false, error: e.message });
  }
});

// 立即查一次已推送订单的状态 / 跟踪号
router.post('/admin/sync-orders', settingsPerm, async (req, res) => {
  if (!hr.hasApi()) return res.status(400).json({ error: '请先填写 Personal Access Token' });
  try { res.json({ ok: true, ...(await jobs.syncOrders()) }); } catch (e) { res.status(502).json({ error: e.message }); }
});

// 上传 HomeRoots 后台导出的 Feed 文件（1~3 个，CSV / XLSX，按表头认类型），后台子进程导入，进度看 /admin/config 的 sync.running
router.post('/admin/feed', settingsPerm, (req, res) => {
  if (jobs.status().running) return res.status(409).json({ error: '正在导入上一批 Feed，请等它导完' });
  feedUpload.array('files', 3)(req, res, (err) => {
    const files = (req.files || []).map(f => ({ path: f.path, name: f.originalname }));
    if (err) {
      files.forEach(f => fs.rm(f.path, { force: true }, () => {}));
      return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? '单个文件超过 1GB' : err.message || '上传失败' });
    }
    if (!files.length) return res.status(400).json({ error: '请选择 Feed 文件（.csv / .xlsx）' });
    if (jobs.status().running) {
      files.forEach(f => fs.rm(f.path, { force: true }, () => {}));
      return res.status(409).json({ error: '正在导入上一批 Feed，请等它导完' });
    }
    jobs.startFeedImport(files, req.user.username);
    res.json({ ok: true, files: files.map(f => f.name) });
  });
});

module.exports = router;
