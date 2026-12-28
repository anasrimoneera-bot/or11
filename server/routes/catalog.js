const express = require('express');
const db = require('../db');
const { authRequired } = require('../middleware/auth');
const { vatFactor } = require('../vat');
const { brandText } = require('../brand');
const { displayPath, zhLeaf, zhPath } = require('../categoryI18n');
const { buildScope, Q_HAS_MASTER } = require('../catalogScope');

// 产品展示（分销商可用）：商品资料优先取销售总表（标题 / 属性 / 描述 / 分类 / 图片1-9），
// 未上传总表的国家回落到 API 同步的名称 / 分类；库存取库存文件（dropxl_products）。
// 价格只返回加价后的采购价（原价 × (1+增值税%) × (1+国家加价%) × (1+用户加价%)），绝不返回 B2B 原价、加价%、增值税率。
const { shelfOwner } = require('../shelfOwner');
const { userMarkupFactor } = require('../userMarkup');
const router = express.Router();
router.use(authRequired);

const COUNTRY_TO_CODE = { 美国: 'US', 英国: 'GB', 德国: 'DE', 法国: 'FR', 荷兰: 'NL', 意大利: 'IT', 西班牙: 'ES', 波兰: 'PL' };
const COUNTRY_CODE_TO_NAME = Object.fromEntries(Object.entries(COUNTRY_TO_CODE).map(([k, v]) => [v, k]));
function resolveCountry(input) {
  // 也认 AI 工具的 UK
  if (String(input || '').trim().toUpperCase() === 'UK') return '英国';
  const s = String(input || '').trim();
  if (COUNTRY_TO_CODE[s]) return s;
  return COUNTRY_CODE_TO_NAME[s.toUpperCase()] || null;
}

const Q_MARKUP = db.prepare('SELECT markup_pct FROM country_markup WHERE country = ?');
const Q_ZH = db.prepare('SELECT category, zh FROM category_zh WHERE country = ?');
const zhOverrides = (country) => new Map(Q_ZH.all(country).map(r => [r.category, r.zh]));
const Q_STATS = db.prepare('SELECT category, total, in_stock FROM product_category_stats WHERE country = ? ORDER BY total DESC');
// 再乘当前登录用户自己的加价（BOSS 设、管理员开关；没开 = 1），分销商只看到最终价
const priceFactor = (country, userId) => vatFactor(country) * (1 + (Number(Q_MARKUP.get(country)?.markup_pct) || 0) / 100) * userMarkupFactor(userId);
const toPrice = (b2b, factor) => Math.round((Number(b2b) || 0) * factor * 100) / 100;

// 第一级分类（含未分类 ''）的行加起来就是全部商品数；更深层级的行是它们的子集
const isTopLevel = (path) => !path.includes(' > ');

// 分类树（读快照表，不扫商品表）：返回每一级路径前缀及其计数，前端拼成树
router.get('/categories', (req, res) => {
  const country = resolveCountry(req.query.country);
  if (!country) return res.status(400).json({ error: '请选择国家' });
  const rows = Q_STATS.all(country);
  const overrides = zhOverrides(country);
  const top = rows.filter(r => isTopLevel(r.category));
  res.json({
    total: top.reduce((s, r) => s + r.total, 0),
    in_stock: top.reduce((s, r) => s + r.in_stock, 0),
    // zh：该级分类的中文名（没有译名时为 null，前端显示原文）
    // name 是库里的原始分类（筛选用）；label 是修好乱码后的显示名，zh 按修好后的名称取
    categories: rows.map(r => {
      const fixed = displayPath(country, r.category);
      return { name: r.category, label: brandText(fixed), zh: zhLeaf(country, fixed, overrides), total: r.total, in_stock: r.in_stock };
    }),
  });
});

// 商品详情
router.get('/item', (req, res) => {
  const country = resolveCountry(req.query.country);
  const code = String(req.query.code || '').trim();
  if (!country || !code) return res.status(400).json({ error: '参数错误' });
  const r = db.prepare(`
    SELECT p.code, p.stock, p.b2b_price, p.name, p.category_path AS api_category, p.image_url AS api_image,
           m.sku AS master_sku, m.title, m.category_path, m.properties, m.description, m.images, m.image_url
    FROM dropxl_products p
    LEFT JOIN country_master_skus m ON m.country = p.country AND m.sku = p.code
    WHERE p.country = ? AND p.code = ?
  `).get(country, code);
  // 上传了总表的国家只开放总表里的 SKU（与列表一致）
  if (!r || (Q_HAS_MASTER.get(country) && !r.master_sku)) return res.status(404).json({ error: '商品不存在' });
  let images = [];
  try { images = r.images ? JSON.parse(r.images) : []; } catch { images = []; }
  if (!images.length) images = [r.image_url || r.api_image].filter(Boolean);
  const categoryPath = r.category_path || (r.api_category ? r.api_category.split('/').join(' > ') : null);
  res.json({
    country,
    code: r.code,
    name: brandText(r.title || r.name),
    category_path: brandText(categoryPath), // 原始分类（链接筛选用）
    category_label: brandText(displayPath(country, categoryPath)), // 修好乱码后的显示名
    category_zh: zhPath(country, displayPath(country, categoryPath), zhOverrides(country)),
    properties: brandText(r.properties),
    description: brandText(r.description),
    images,
    stock: r.stock,
    price: toPrice(r.b2b_price, priceFactor(country, req.user.id)),
  });
});

router.get('/', (req, res) => {
  const country = resolveCountry(req.query.country);
  if (!country) return res.status(400).json({ error: '请选择国家' });
  const q = String(req.query.q || '').trim();
  const category = req.query.category === undefined ? null : String(req.query.category);
  const inStock = req.query.in_stock === '1';
  const limit = Math.min(Math.max(Number(req.query.limit) || 24, 1), 60);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  // 店铺上架状态：store = AI 工具回传的店铺名（只看自己账号的）；unlisted=1 只看该店铺没上架的
  const store = String(req.query.store || '').trim();
  const unlisted = !!store && req.query.unlisted === '1';
  const owner = shelfOwner(req.user).id;
  const sc = buildScope(country, { q, category, inStock, userId: owner, store, unlisted });
  const { hasMaster, key } = sc;

  const rows = db.prepare(`
    SELECT ${key} AS code, ${hasMaster ? 'COALESCE(m.title, p.name)' : 'p.name'} AS name,
           ${hasMaster ? 'm.category_path' : 'p.category_path'} AS category_path,
           p.stock, p.b2b_price, ${hasMaster ? 'COALESCE(m.image_url, p.image_url)' : 'p.image_url'} AS image_url
    ${sc.from}
    ORDER BY CAST(${key} AS INTEGER) ASC, ${key} ASC
    LIMIT ? OFFSET ?
  `).all(...sc.fromArgs, limit, offset);

  // 总数：无关键词搜索时读分类计数快照；快照尚未生成或有关键词时才实时计数
  let total = null;
  if (!q) {
    const stats = Q_STATS.all(country);
    if (stats.length) {
      const pick = category === null ? stats.filter(s => isTopLevel(s.category)) : stats.filter(s => s.category === category);
      total = pick.reduce((s, r) => s + (inStock ? r.in_stock : r.total), 0);
      // 只看未上架：快照总数 − 本范围内该店铺已上架数（从已上架表出发计数，不扫整个分类）
      if (unlisted) total = Math.max(0, total - db.prepare(sc.listedCountSql).get(...sc.listedCountArgs).c);
    }
  }
  if (total === null) total = db.prepare(`SELECT COUNT(*) AS c ${sc.from}`).get(...sc.fromArgs).c;

  // 当前页哪些已在该店铺上架（最多 60 个主键查询）
  let listed = new Set();
  if (store && rows.length) {
    const ph = rows.map(() => '?').join(',');
    listed = new Set(db.prepare(`SELECT code FROM store_listed_skus WHERE user_id = ? AND shop = ? AND country = ? AND code IN (${ph})`)
      .all(owner, store, country, ...rows.map(r => r.code)).map(r => r.code));
  }

  const factor = priceFactor(country, req.user.id);
  res.json({
    country,
    total,
    rows: rows.map(({ b2b_price, ...r }) => ({
      ...r, name: brandText(r.name), category_path: brandText(r.category_path),
      price: toPrice(b2b_price, factor),
      ...(store ? { listed: listed.has(r.code) } : {}),
    })),
  });
});

// 当前账号的店铺：AI 工具登记的全部店铺 + 在该国家回传过上架数据的店铺。
// 没回传过数据的 sku_count 为 null（前端显示「暂无数据」）。
router.get('/stores', (req, res) => {
  const country = resolveCountry(req.query.country);
  if (!country) return res.status(400).json({ error: '请选择国家' });
  const { id: owner, proxyFor } = shelfOwner(req.user);
  res.json({
    proxy_for: proxyFor,
    stores: db.prepare(`
      WITH names AS (
        SELECT shop FROM shelf_stores WHERE user_id = ?
        UNION SELECT shop FROM store_listed_meta WHERE user_id = ? AND country = ?
      )
      SELECT n.shop, m.sku_count, m.report_name, m.updated_at
      FROM names n
      LEFT JOIN store_listed_meta m ON m.user_id = ? AND m.country = ? AND m.shop = n.shop
      ORDER BY n.shop`)
      .all(owner, owner, country, owner, country),
  });
});

module.exports = router;
module.exports.resolveCountry = resolveCountry;
module.exports.priceFactor = priceFactor;
module.exports.toPrice = toPrice;
