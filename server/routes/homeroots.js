// DropHR（HomeRoots）：产品展示（所有登录用户）+ 系统设置里的 API 配置 / 测试 / 同步（有「系统设置」权限的管理员）
const express = require('express');
const db = require('../db');
const { authRequired, permRequired } = require('../middleware/auth');
const hr = require('../homeroots');
const jobs = require('../homerootsJobs');
const { priceFactor, toPrice } = require('./catalog');

const router = express.Router();
router.use(authRequired);

const parse = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };
// 价格 = 进货价（当前价 + 运费）× (1+增值税%) × (1+美国加价%) × (1+用户加价%)，只返回最终价
const priced = (p, factor) => { const c = hr.costOf(p); return c != null ? toPrice(c, factor) : null; };

router.get('/products', (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Math.min(Math.max(Number(req.query.limit) || 24, 1), 60);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const conds = [];
  const args = [];
  if (req.query.in_stock === '1') conds.push('stock > 0');
  if (q) { conds.push('(sku LIKE ? OR title LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM homeroots_products ${where}`).get(...args).c;
  const rows = db.prepare(`SELECT sku, title, stock, images, price, sales_price, sales_start, sales_end, shipping_cost
    FROM homeroots_products ${where} ORDER BY ocid LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const factor = priceFactor(hr.COUNTRY, req.user.id);
  res.json({
    total,
    rows: rows.map(p => ({ sku: p.sku, title: p.title, stock: p.stock, image_url: hr.firstImage(p.images), price: priced(p, factor) })),
  });
});

router.get('/products/:sku', (req, res) => {
  const ocid = hr.ocidOf(req.params.sku) ?? (Number.isInteger(Number(req.params.sku)) ? Number(req.params.sku) : null);
  const p = ocid == null ? null : db.prepare('SELECT * FROM homeroots_products WHERE ocid = ?').get(ocid);
  if (!p) return res.status(404).json({ error: '没有这个 DropHR 产品' });
  res.json({
    sku: p.sku, barcode: p.barcode, title: p.title, description: p.description,
    bullets: parse(p.bullets, []), images: parse(p.images, []), attributes: parse(p.attributes, []), specs: parse(p.specs, {}),
    stock: p.stock, eta: p.stock > 0 ? null : p.eta, leadtime: p.leadtime, inventory_at: p.inventory_at,
    price: priced(p, priceFactor(hr.COUNTRY, req.user.id)),
  });
});

// ---------- 系统设置：API 配置（Token 只写不读，只返回是否已配置和末 4 位）----------
const settingsPerm = permRequired('settings');
function publicConfig() {
  const c = hr.config();
  return {
    has_token: !!c.token, token_tail: c.token ? c.token.slice(-4) : '',
    base_url: c.base, default_base_url: hr.DEFAULT_BASE, enabled: c.enabled,
    category_ids: c.categoryIds.join(', '), statuses: c.statuses.join(', '),
  };
}

router.get('/admin/config', settingsPerm, (req, res) => res.json({ ...publicConfig(), sync: jobs.status() }));

router.put('/admin/config', settingsPerm, (req, res) => {
  const { token, clear_token, base_url, enabled, category_ids, statuses } = req.body || {};
  if (typeof token === 'string' && token.trim()) hr.setSetting('homeroots_token', token.trim());
  if (clear_token === true) hr.setSetting('homeroots_token', '');
  if (base_url !== undefined) {
    const b = String(base_url || '').trim();
    if (b && !/^https:\/\/[^\s/]+/i.test(b)) return res.status(400).json({ error: 'API 地址要以 https:// 开头' });
    hr.setSetting('homeroots_base_url', b);
  }
  if (enabled !== undefined) hr.setSetting('homeroots_enabled', enabled ? '1' : '0');
  if (category_ids !== undefined) {
    const ids = String(category_ids || '').split(/[\s,，]+/).filter(Boolean);
    if (ids.some(x => !/^\d+$/.test(x))) return res.status(400).json({ error: '分类 ID 只能是数字，多个用逗号隔开' });
    hr.setSetting('homeroots_category_ids', ids.join(','));
  }
  if (statuses !== undefined) {
    const list = String(statuses || '').toLowerCase().split(/[\s,，]+/).filter(Boolean);
    const allowed = ['basic', 'bronze', 'silver', 'gold', 'platinum', 'diamond'];
    if (list.some(x => !allowed.includes(x))) return res.status(400).json({ error: `产品等级只能是：${allowed.join(' / ')}` });
    hr.setSetting('homeroots_statuses', list.join(','));
  }
  res.json({ ok: true, ...publicConfig() });
});

// 测试连接：取产品列表第 1 页
router.post('/admin/test', settingsPerm, async (req, res) => {
  if (!hr.hasApi()) return res.status(400).json({ ok: false, error: '请先填写 Personal Access Token' });
  const c = hr.config();
  try {
    // 产品列表必须带 分类 + 等级：没填分类就用分类树里的，依次试各等级，找到有产品的为止（最多 6 次请求）
    const cats = c.categoryIds.length
      ? c.categoryIds.map(id => ({ id, name: '' }))
      : hr.leafCategories(await hr.categoryTree());
    if (!cats.length) return res.json({ ok: false, error: '取不到 HomeRoots 分类，请在下面填要同步的分类 ID' });
    let found = null;
    for (const status of c.statuses.length ? c.statuses : hr.STATUSES) {
      const data = await hr.listProducts({ page: 1, category_id: cats[0].id, status });
      const items = Array.isArray(data?.data) ? data.data : [];
      found = { status, total: data?.meta?.total ?? items.length, sample: items[0]?.title || null };
      if (items.length) break;
    }
    res.json({ ok: true, categories: cats.length, category: cats[0], ...found });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

router.post('/admin/sync', settingsPerm, (req, res) => {
  if (!hr.hasApi()) return res.status(400).json({ error: '请先填写 Personal Access Token' });
  if (jobs.status().running) return res.status(409).json({ error: '正在同步中，请稍后' });
  jobs.startSync(req.user.username);
  res.json({ ok: true });
});

module.exports = router;
