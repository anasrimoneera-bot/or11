// DropHR（HomeRoots）：产品展示（所有登录用户）+ 系统设置（有「系统设置」权限的管理员）：上传 Feed 文件导入产品、
// 订单用的 API 配置 / 测试 / 立即查订单状态
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const db = require('../db');
const { authRequired, permRequired, ownerRequired } = require('../middleware/auth');
const { audit, setAudit } = require('../middleware/audit');
const hr = require('../homeroots');
const CATEGORY_ZH = require('../homerootsCategoryZh');
const jobs = require('../homerootsJobs');
const { priceFactor, toPrice } = require('./catalog');

const router = express.Router();
router.use(authRequired);

// Feed 文件先存到临时目录（dropshipping.csv 三百多 MB；网页会先 gzip 成 .csv.gz 再传），导入子进程用完就删
const FEED_TMP = path.join(__dirname, '..', '..', 'data', 'uploads-tmp');
fs.mkdirSync(FEED_TMP, { recursive: true });
const FEED_EXT = /\.(csv|csv\.gz|xlsx)$/i;
const feedUpload = multer({
  storage: multer.diskStorage({
    destination: FEED_TMP,
    filename: (req, file, cb) => cb(null, `homeroots-feed-${Date.now()}-${Math.random().toString(36).slice(2)}.${FEED_EXT.exec(file.originalname)[1].toLowerCase()}`),
  }),
  limits: { fileSize: 1024 * 1024 * 1024, files: 4 },
  fileFilter: (req, file, cb) => cb(null, FEED_EXT.test(file.originalname)),
});

const parse = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };
// 价格 = 进货价（当前价 + 运费）× (1+增值税%) × (1+美国加价%) × (1+用户加价%)，只返回最终价
const priced = (p, factor) => { const c = hr.costOf(p); return c != null ? toPrice(c, factor) : null; };

// 分类导航：HomeRoots 分类树（同步时存表）+ 每个分类的产品数（含下级，往上逐级加）；只返回有产品的分类
const Q_CATS = db.prepare('SELECT c_id AS id, name, parent FROM homeroots_categories WHERE active = 1');
// 同一组父子变体算一个产品；没有父子的单品自己算一个
const FAM = "COALESCE(family, 'o:' || ocid)";
// 只算在售的（在最近一份库存价格 feed 里、没被删除的）。total / in_stock = SKU 数，groups = 产品数（按父子合并）
const Q_CAT_COUNTS = db.prepare(`SELECT category_id AS id, COUNT(*) AS total, IFNULL(SUM(stock > 0), 0) AS in_stock, COUNT(DISTINCT ${FAM}) AS groups
  FROM homeroots_products WHERE ${hr.shown()} AND category_id IS NOT NULL GROUP BY category_id`);
const Q_ALL_COUNT = db.prepare(`SELECT COUNT(*) AS total, IFNULL(SUM(stock > 0), 0) AS in_stock, COUNT(DISTINCT ${FAM}) AS groups
  FROM homeroots_products WHERE ${hr.shown()}`);
// 计数只在导入 feed、删除 / 恢复产品后才变：按最近一次导入 + 删除缓存
let countCache = null;
function counts() {
  const key = `${hr.dataVersion()}|${hr.deletedVersion()}`;
  if (!countCache || countCache.key !== key) countCache = { key, all: Q_ALL_COUNT.get(), cats: Q_CAT_COUNTS.all() };
  return countCache;
}
// 分类中文名：BOSS 手工改的优先，其次内置译名；都没有返回 null（页面显示英文）
const Q_ZH = db.prepare('SELECT c_id, zh FROM homeroots_category_zh');
const zhMap = () => new Map(Q_ZH.all().map(r => [r.c_id, r.zh]));
const zhOf = (id, overrides) => overrides.get(id) || CATEGORY_ZH[id] || null;

router.get('/categories', (req, res) => {
  const overrides = zhMap();
  const c = counts();
  const byId = new Map(Q_CATS.all().map(x => [x.id, { ...x, zh: zhOf(x.id, overrides), total: 0, in_stock: 0, groups: 0 }]));
  for (const r of c.cats) {
    for (let n = byId.get(r.id), depth = 0; n && depth < 10; n = byId.get(n.parent), depth++) {
      n.total += r.total;
      n.in_stock += r.in_stock;
      n.groups += r.groups;
    }
  }
  res.json({ ...c.all, categories: [...byId.values()].filter(x => x.total > 0) });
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
  const conds = [hr.shown()];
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
  const factor = priceFactor(hr.COUNTRY, req.user.id);
  const card = (p) => ({ sku: p.sku, title: p.title, stock: p.stock, image_url: hr.firstImage(p.images), price: priced(p, factor) });
  if (req.query.group !== '1') {
    const total = db.prepare(`SELECT COUNT(*) AS c FROM homeroots_products ${where}`).get(...args).c;
    const rows = db.prepare(`SELECT sku, title, stock, images, price, sales_price, sales_start, sales_end, shipping_cost
      FROM homeroots_products ${where} ORDER BY ocid LIMIT ? OFFSET ?`).all(...args, limit, offset);
    return res.json({ grouped: false, total, sku_total: total, rows: rows.map(card) });
  }
  res.json(groupedPage(where, args, limit, offset, card, factor));
});

// 按父子关系合并（同 DropLJ）：同一组子体一张卡片，代表 = 这组在当前筛选范围里编号最小的那个
// （「只看有库存 / 分类 / 搜索」都按组里有一个符合就显示）；卡片的款数、价格区间、库存合计、款式按整组在售的子体算
const Q_MEMBERS = (n) => db.prepare(`SELECT p.family, p.sku, p.stock, p.price, p.sales_price, p.sales_start, p.sales_end, p.shipping_cost, f.variants
  FROM homeroots_products p LEFT JOIN homeroots_families f ON f.ocid = p.ocid
  WHERE p.family IN (${Array(n).fill('?').join(',')}) AND ${hr.shown('p.')} ORDER BY p.ocid`);
// 产品数 / SKU 数和这一页在同一次扫描里算（搜索标题要扫全表，不再单独数一遍）
function groupedPage(where, args, limit, offset, card, factor) {
  const page = db.prepare(`SELECT fam, rep, COUNT(*) OVER () AS total, SUM(n) OVER () AS skus FROM (
      SELECT ${FAM} AS fam, MIN(ocid) AS rep, COUNT(*) AS n FROM homeroots_products ${where} GROUP BY fam)
    ORDER BY rep LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const { total, skus } = page.length ? page[0]
    : db.prepare(`SELECT COUNT(DISTINCT ${FAM}) AS total, COUNT(*) AS skus FROM homeroots_products ${where}`).get(...args);
  const reps = page.length
    ? new Map(db.prepare(`SELECT ocid, sku, title, stock, images, price, sales_price, sales_start, sales_end, shipping_cost
        FROM homeroots_products WHERE ocid IN (${page.map(() => '?').join(',')})`).all(...page.map(r => r.rep)).map(p => [p.ocid, p]))
    : new Map();
  const fams = page.map(r => r.fam).filter(f => !f.startsWith('o:'));
  const members = new Map();
  if (fams.length) for (const m of Q_MEMBERS(fams.length).all(...fams)) {
    if (!members.has(m.family)) members.set(m.family, []);
    members.get(m.family).push(m);
  }
  const rows = page.map(({ fam, rep }) => {
    const p = reps.get(rep);
    const vs = members.get(fam) || [p];
    // codes = 这张卡片的全部 SKU（BOSS 勾选删除时一整组一起勾）
    if (vs.length <= 1) return { ...card(p), variants: 1, codes: [p.sku] };
    const prices = vs.map(v => priced(v, factor)).filter(v => v != null);
    const labels = [...new Set(vs.map(v => parse(v.variants, [])[0]?.value).filter(Boolean))];
    return {
      ...card(p),
      price: prices.length ? Math.min(...prices) : null,
      price_max: prices.length ? Math.max(...prices) : null,
      stock: vs.reduce((s, v) => s + (Number(v.stock) || 0), 0),
      variants: vs.length,
      in_stock_variants: vs.filter(v => v.stock > 0).length,
      labels: labels.slice(0, 8),
      codes: vs.map(v => v.sku),
    };
  });
  return { grouped: true, total, sku_total: skus, rows };
}

// 同一组父子变体（parent_child feed）里在售的全部款式；只有自己一个就不返回
const Q_FAMILY = db.prepare(`SELECT p.ocid, p.sku, p.title, p.stock, p.images, p.price, p.sales_price, p.sales_start, p.sales_end, p.shipping_cost, f.variants
  FROM homeroots_families f JOIN homeroots_products p ON p.ocid = f.ocid
  WHERE f.parent_sku = (SELECT parent_sku FROM homeroots_families WHERE ocid = ?) AND ${hr.shown('p.')} ORDER BY p.ocid`);

// SKU（HR 开头或纯数字 ocid）→ ocid
const toOcid = (s) => hr.ocidOf(s) ?? (/^\d+$/.test(String(s).trim()) ? Number(String(s).trim()) : null);

router.get('/products/:sku', (req, res) => {
  const ocid = toOcid(req.params.sku);
  const p = ocid == null ? null : db.prepare('SELECT * FROM homeroots_products WHERE ocid = ?').get(ocid);
  if (!p) return res.status(404).json({ error: '没有这个 DropHR 产品' });
  if (p.deleted_at) return res.status(404).json({ error: '这个产品已从 DropHR 删除' });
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

// ---------- BOSS 删除产品（产品展示勾选删除）/ 已删除的产品 / 恢复 ----------
// 删掉的标 deleted_at，哪里都不显示；导入 feed 不碰它，所以以后重新上传也不会再出现，只能在这里恢复
const MAX_PICK = 5000;
const inList = (n) => Array(n).fill('?').join(',');
const chunks = (arr, n = 500) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const pickedOcids = (body) => [...new Set((Array.isArray(body?.skus) ? body.skus : []).map(toOcid).filter(v => v != null))];
const busyImporting = (res) => jobs.running() && res.status(409).json({ error: '正在导入 Feed 文件，请导完再操作' });

// 一个产品（父子组）在售的款式全删了时，同组目前不在 feed 里的款式也一起删：不然以后 feed 里又有它们，这个产品又冒出来
function hiddenSiblings(ocids) {
  const picked = new Set(ocids);
  const fams = new Set();
  for (const c of chunks(ocids)) {
    db.prepare(`SELECT DISTINCT family FROM homeroots_products WHERE ocid IN (${inList(c.length)}) AND family IS NOT NULL`)
      .all(...c).forEach(r => fams.add(r.family));
  }
  const extra = [];
  for (const c of chunks([...fams])) {
    const byFam = new Map();
    for (const m of db.prepare(`SELECT ocid, family, active FROM homeroots_products WHERE family IN (${inList(c.length)}) AND deleted_at IS NULL`).all(...c)) {
      if (!byFam.has(m.family)) byFam.set(m.family, []);
      byFam.get(m.family).push(m);
    }
    for (const list of byFam.values()) {
      if (list.every(m => !m.active || picked.has(m.ocid))) extra.push(...list.filter(m => !m.active && !picked.has(m.ocid)).map(m => m.ocid));
    }
  }
  return extra;
}

router.post('/admin/delete-products', ownerRequired, audit, (req, res) => {
  if (busyImporting(res)) return;
  const ocids = pickedOcids(req.body);
  if (!ocids.length) return res.status(400).json({ error: '请勾选要删除的产品' });
  if (ocids.length > MAX_PICK) return res.status(400).json({ error: `一次最多删除 ${MAX_PICK} 个 SKU` });
  const at = new Date().toISOString();
  let deleted = 0, siblings = 0;
  db.transaction(() => {
    const extra = hiddenSiblings(ocids);
    siblings = extra.length;
    for (const c of chunks([...ocids, ...extra])) {
      deleted += db.prepare(`UPDATE homeroots_products SET deleted_at = ?, deleted_by = ? WHERE ocid IN (${inList(c.length)}) AND deleted_at IS NULL`)
        .run(at, req.user.username, ...c).changes;
    }
  }).immediate();
  hr.setSetting('homeroots_deleted_v', at);
  const list = ocids.slice(0, 50).map(hr.skuOf).join(', ') + (ocids.length > 50 ? ' …' : '');
  setAudit(res, { summary: `删除 DropHR 产品 ${deleted} 个${siblings ? `（含同组 ${siblings} 个不在 feed 里的款式）` : ''}：${list}` });
  res.json({ ok: true, deleted, hidden_siblings: siblings });
});

router.get('/admin/deleted-products', ownerRequired, (req, res) => {
  const total = db.prepare('SELECT COUNT(*) AS c FROM homeroots_products WHERE deleted_at IS NOT NULL').get().c;
  const rows = db.prepare(`SELECT sku, title, images, active, deleted_at, deleted_by FROM homeroots_products
    WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, ocid LIMIT ${MAX_PICK}`).all();
  res.json({
    total,
    rows: rows.map(r => ({ sku: r.sku, title: r.title, image_url: hr.firstImage(r.images), on_sale: !!r.active, deleted_at: r.deleted_at, deleted_by: r.deleted_by })),
  });
});

// 恢复：在最新 feed 里的马上显示，不在的等以后的 feed 里有才显示
router.post('/admin/restore-products', ownerRequired, audit, (req, res) => {
  if (busyImporting(res)) return;
  const ocids = pickedOcids(req.body);
  if (!ocids.length) return res.status(400).json({ error: '请勾选要恢复的产品' });
  if (ocids.length > MAX_PICK) return res.status(400).json({ error: `一次最多恢复 ${MAX_PICK} 个 SKU` });
  let restored = 0, notOnSale = 0;
  db.transaction(() => {
    for (const c of chunks(ocids)) {
      notOnSale += db.prepare(`SELECT COUNT(*) AS n FROM homeroots_products WHERE ocid IN (${inList(c.length)}) AND deleted_at IS NOT NULL AND active = 0`).get(...c).n;
      restored += db.prepare(`UPDATE homeroots_products SET deleted_at = NULL, deleted_by = NULL WHERE ocid IN (${inList(c.length)}) AND deleted_at IS NOT NULL`)
        .run(...c).changes;
    }
  }).immediate();
  hr.setSetting('homeroots_deleted_v', new Date().toISOString());
  const list = ocids.slice(0, 50).map(hr.skuOf).join(', ') + (ocids.length > 50 ? ' …' : '');
  setAudit(res, { summary: `恢复已删除的 DropHR 产品 ${restored} 个：${list}` });
  res.json({ ok: true, restored, not_on_sale: notOnSale });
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

// 上传 HomeRoots 后台导出的 Feed 文件（1~4 个，CSV / CSV.GZ / XLSX，按表头认类型），后台子进程导入，进度看 /admin/config 的 sync.running
router.post('/admin/feed', settingsPerm, (req, res) => {
  if (jobs.status().running) return res.status(409).json({ error: '正在导入上一批 Feed，请等它导完' });
  feedUpload.array('files', 4)(req, res, (err) => {
    const files = (req.files || []).map(f => ({ path: f.path, name: f.originalname.replace(/\.gz$/i, ''), gz: /\.gz$/i.test(f.originalname) }));
    if (err) {
      files.forEach(f => fs.rm(f.path, { force: true }, () => {}));
      const error = { LIMIT_FILE_SIZE: '单个文件超过 1GB', LIMIT_FILE_COUNT: '一次最多 4 个文件' }[err.code] || err.message || '上传失败';
      return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error });
    }
    if (!files.length) return res.status(400).json({ error: '请选择 Feed 文件（.csv / .xlsx，最多 4 个）' });
    if (jobs.status().running) {
      files.forEach(f => fs.rm(f.path, { force: true }, () => {}));
      return res.status(409).json({ error: '正在导入上一批 Feed，请等它导完' });
    }
    jobs.startFeedImport(files, req.user.username);
    res.json({ ok: true, files: files.map(f => f.name) });
  });
});

module.exports = router;
