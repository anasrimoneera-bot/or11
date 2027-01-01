const express = require('express');
const db = require('../db');
const { authRequired } = require('../middleware/auth');
const { vatFactor } = require('../vat');
const { brandText } = require('../brand');
const { displayPath, zhLeaf, zhPath } = require('../categoryI18n');
const { buildScope, Q_HAS_MASTER, FAMILY_KEY } = require('../catalogScope');
const { imageUrls: solidwoodImages } = require('../solidwood');
const homeroots = require('../homeroots');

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
const Q_STATS = db.prepare('SELECT category, total, in_stock, families, families_in_stock FROM product_category_stats WHERE country = ? ORDER BY total DESC');
// 再乘当前登录用户自己的加价（BOSS 设、管理员开关；没开 = 1），分销商只看到最终价
const priceFactor = (country, userId) => vatFactor(country) * (1 + (Number(Q_MARKUP.get(country)?.markup_pct) || 0) / 100) * userMarkupFactor(userId);
const toPrice = (b2b, factor) => Math.round((Number(b2b) || 0) * factor * 100) / 100;

// 第一级分类（含未分类 ''）的行加起来就是全部商品数；更深层级的行是它们的子集
const isTopLevel = (path) => !path.includes(' > ');

// 同一组父子变体（同一 F-SKU）的全部子体，按 SKU 排序；只要库存表里有的（与列表一致）。
// 固定走 F-SKU 索引：不指定的话会为了 ORDER BY 走排序索引把整国扫一遍
const familyMembers = (country, families) => db.prepare(`
  SELECT m.family, m.sku AS code, m.color, m.size, COALESCE(m.title, p.name) AS title,
         COALESCE(m.image_url, p.image_url) AS image_url, p.stock, p.b2b_price
  FROM country_master_skus m INDEXED BY idx_master_family
  CROSS JOIN dropxl_products p ON p.country = m.country AND p.code = m.sku
  WHERE m.country = ? AND m.family IN (${families.map(() => '?').join(',')})
  ORDER BY CAST(m.sku AS INTEGER), m.sku
`).all(country, ...families);

// 只看未上架时「子体全都已上架的产品数」：翻页时 1 分钟内同样的条件直接用上次的结果
const fullyListedCache = new Map();
function fullyListedFamilies(fam) {
  const k = fam.fullyListedSql + JSON.stringify(fam.fullyListedArgs);
  const hit = fullyListedCache.get(k);
  if (hit && Date.now() - hit.at < 60_000) return hit.c;
  const c = db.prepare(fam.fullyListedSql).get(...fam.fullyListedArgs).c;
  if (fullyListedCache.size > 200) fullyListedCache.clear();
  fullyListedCache.set(k, { c, at: Date.now() });
  return c;
}

// 卡片上列出的子体规格：颜色不止一种就列颜色，否则尺寸不止一种就列尺寸
function variantLabels(vs) {
  const uniq = (k) => [...new Set(vs.map(v => v[k]).filter(Boolean))];
  const colors = uniq('color');
  if (colors.length > 1) return colors;
  const sizes = uniq('size');
  return sizes.length > 1 ? sizes : [];
}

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

// 一个 DropLJ 商品（上传了总表的国家只开放总表里的 SKU，与列表一致）；images = 详情页显示的图片，第一张是主图
function findItem(country, code) {
  const r = db.prepare(`
    SELECT p.code, p.stock, p.b2b_price, p.name, p.category_path AS api_category, p.image_url AS api_image,
           m.sku AS master_sku, m.title, m.category_path, m.properties, m.description, m.images, m.image_url,
           m.family, m.color, m.size
    FROM dropxl_products p
    LEFT JOIN country_master_skus m ON m.country = p.country AND m.sku = p.code
    WHERE p.country = ? AND p.code = ?
  `).get(country, code);
  if (!r || (Q_HAS_MASTER.get(country) && !r.master_sku)) return null;
  let images = [];
  try { images = r.images ? JSON.parse(r.images) : []; } catch { images = []; }
  if (!images.length) images = [r.image_url || r.api_image].filter(Boolean);
  return { ...r, images };
}

// 商品详情
router.get('/item', (req, res) => {
  const country = resolveCountry(req.query.country);
  const code = String(req.query.code || '').trim();
  if (!country || !code) return res.status(400).json({ error: '参数错误' });
  const r = findItem(country, code);
  if (!r) return res.status(404).json({ error: '商品不存在' });
  const { images } = r;
  const categoryPath = r.category_path || (r.api_category ? r.api_category.split('/').join(' > ') : null);
  const factor = priceFactor(country, req.user.id);
  // 同一组父子变体的全部子体（只有 1 个就是单品，不返回）
  let family = r.family ? familyMembers(country, [r.family]) : [];
  family = family.length > 1
    ? family.map(({ family: _f, b2b_price, ...v }) => ({ ...v, title: brandText(v.title), price: toPrice(b2b_price, factor) }))
    : [];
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
    price: toPrice(r.b2b_price, factor),
    color: r.color || null,
    size: r.size || null,
    family,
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
  // group=1：按父子关系合并（同一 F-SKU 的子体一张卡片）。只有上传了总表的国家有 F-SKU
  let grouped = req.query.group === '1' && !!sc.family;

  // 总数：无关键词搜索时读分类计数快照；快照尚未生成或有关键词时才实时计数。
  // total = SKU 数，famTotal = 产品数（按父子合并）
  let total = null;
  let famTotal = null;
  if (!q) {
    const stats = Q_STATS.all(country);
    if (stats.length) {
      const pick = category === null ? stats.filter(s => isTopLevel(s.category)) : stats.filter(s => s.category === category);
      total = pick.reduce((s, r) => s + (inStock ? r.in_stock : r.total), 0);
      if (grouped && pick.every(r => r.families != null)) {
        famTotal = pick.reduce((s, r) => s + (inStock ? r.families_in_stock : r.families), 0);
      }
      // 只看未上架：快照总数 − 本范围内该店铺已上架数（从已上架表出发计数，不扫整个分类）
      if (unlisted) {
        total = Math.max(0, total - db.prepare(sc.listedCountSql).get(...sc.listedCountArgs).c);
        if (famTotal !== null) famTotal = Math.max(0, famTotal - fullyListedFamilies(sc.family));
      }
      // 快照还没有产品数（刚升级、计数子进程还没跑完）：先按 SKU 显示，不实时数整个国家
      if (famTotal === null) grouped = false;
    }
  }
  if (total === null) {
    const c = db.prepare(`SELECT COUNT(*) AS c${grouped ? `, COUNT(DISTINCT ${FAMILY_KEY}) AS f` : ''} ${sc.from}`).get(...sc.fromArgs);
    total = c.c;
    if (grouped) famTotal = c.f;
  }

  const rows = grouped
    // 每组只取范围内排在最前的子体当代表，分页按组
    ? db.prepare(`
        SELECT m.sku AS code, COALESCE(m.title, p.name) AS name, m.category_path, p.stock, p.b2b_price,
               COALESCE(m.image_url, p.image_url) AS image_url, m.family
        ${sc.family.pageFrom}
        ORDER BY CAST(m.sku AS INTEGER) ASC, m.sku ASC
        LIMIT ? OFFSET ?
      `).all(...sc.family.pageArgs, limit, offset)
    : db.prepare(`
        SELECT ${key} AS code, ${hasMaster ? 'COALESCE(m.title, p.name)' : 'p.name'} AS name,
               ${hasMaster ? 'm.category_path' : 'p.category_path'} AS category_path,
               p.stock, p.b2b_price, ${hasMaster ? 'COALESCE(m.image_url, p.image_url)' : 'p.image_url'} AS image_url
        ${sc.from}
        ORDER BY CAST(${key} AS INTEGER) ASC, ${key} ASC
        LIMIT ? OFFSET ?
      `).all(...sc.fromArgs, limit, offset);

  // 按父子合并：当前页每组的全部子体（最多 60 组，按 F-SKU 走索引）
  const members = new Map();
  if (grouped) {
    const fams = [...new Set(rows.map(r => r.family).filter(Boolean))];
    if (fams.length) {
      for (const v of familyMembers(country, fams)) {
        if (!members.has(v.family)) members.set(v.family, []);
        members.get(v.family).push(v);
      }
    }
  }
  const variantsOf = (r) => (r.family && members.get(r.family)) || [r];

  // 当前页哪些已在该店铺上架（按父子合并时查每组的全部子体）
  let listed = new Set();
  if (store && rows.length) {
    const codes = grouped ? rows.flatMap(r => variantsOf(r).map(v => v.code)) : rows.map(r => r.code);
    for (let i = 0; i < codes.length; i += 500) {
      const chunk = codes.slice(i, i + 500);
      db.prepare(`SELECT code FROM store_listed_skus WHERE user_id = ? AND shop = ? AND country = ? AND code IN (${chunk.map(() => '?').join(',')})`)
        .all(owner, store, country, ...chunk).forEach(x => listed.add(x.code));
    }
  }

  const factor = priceFactor(country, req.user.id);
  res.json({
    country,
    grouped,
    total: grouped ? famTotal : total,
    sku_total: total,
    rows: rows.map(({ b2b_price, family, ...r }) => {
      const base = { ...r, name: brandText(r.name), category_path: brandText(r.category_path), price: toPrice(b2b_price, factor) };
      if (!grouped) return { ...base, ...(store ? { listed: listed.has(r.code) } : {}) };
      const vs = variantsOf({ ...r, family, b2b_price });
      const prices = vs.map(v => toPrice(v.b2b_price, factor));
      const listedN = store ? vs.filter(v => listed.has(v.code)).length : 0;
      return {
        ...base,
        price: Math.min(...prices),
        price_max: Math.max(...prices),
        stock: vs.reduce((s, v) => s + (Number(v.stock) || 0), 0),
        variants: vs.length,
        in_stock_variants: vs.filter(v => v.stock > 0).length,
        codes: vs.map(v => v.code),
        labels: variantLabels(vs).slice(0, 8),
        ...(store ? { listed: listedN === vs.length, listed_count: listedN } : {}),
      };
    }),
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

// 爆款分析：按最近 N 天供应商库存减少量排名（库存减少 ≈ 卖出）；期间库存没减少的商品不参与。
// 近 N 天 = 今天（UTC）及之前 N-1 天。每个供货来源分开排，只排该来源产品列表里还在的商品。
const BEST_WINDOWS = [3, 7, 10, 15];
const Q_LAST_SYNC = db.prepare("SELECT MAX(uploaded_at) AS at FROM inventory_uploads WHERE country = ? AND source = 'api'");
const Q_LAST_UPLOAD = db.prepare('SELECT MAX(uploaded_at) AS at FROM inventory_uploads WHERE country = ?');
const Q_HW_UPDATED = db.prepare('SELECT MAX(updated_at) AS at FROM solidwood_products WHERE country = ?');
const Q_HR_UPDATED = db.prepare('SELECT MAX(inventory_at) AS at FROM homeroots_products');
const Q_DROPS_SINCE = db.prepare('SELECT MIN(day) AS day FROM stock_drops WHERE source = ? AND country = ?');
const dayCut = (n) => new Date(Date.now() - (n - 1) * 86400000).toISOString().slice(0, 10);
const inList = (codes) => codes.map(() => '?').join(',');

// lastChange：库存最近一次更新的时间（排名缓存键）；version：缓存键里另外要跟着变的；scopeJoin：只排列表里还在的商品；info：当前页商品资料
const BEST_SOURCES = {
  droplj: {
    countries: Object.keys(COUNTRY_TO_CODE),
    lastChange: (country) => Q_LAST_SYNC.get(country).at,
    // 手工上传库存表也会改库存（不产生减少记录），排名里带的当前库存要跟着刷新
    version: (country) => Q_LAST_UPLOAD.get(country).at,
    scopeJoin: (country) => (Q_HAS_MASTER.get(country) ? 'JOIN country_master_skus m ON m.country = d.country AND m.sku = d.code' : ''),
    info: (country, codes) => {
      const hasMaster = !!Q_HAS_MASTER.get(country);
      return db.prepare(`
        SELECT p.code, p.stock, p.b2b_price,
               ${hasMaster ? 'COALESCE(m.title, p.name)' : 'p.name'} AS name,
               ${hasMaster ? 'COALESCE(m.image_url, p.image_url)' : 'p.image_url'} AS image_url
        FROM dropxl_products p
        ${hasMaster ? 'LEFT JOIN country_master_skus m ON m.country = p.country AND m.sku = p.code' : ''}
        WHERE p.country = ? AND p.code IN (${inList(codes)})
      `).all(country, ...codes).map(r => ({ ...r, name: brandText(r.name) }));
    },
  },
  drophw: {
    countries: ['美国', '英国'],
    lastChange: (country) => Q_HW_UPDATED.get(country).at,
    scopeJoin: () => 'JOIN solidwood_products m ON m.country = d.country AND m.sku = d.code',
    info: (country, codes) => db.prepare(`
      SELECT p.sku AS code, p.title AS name, p.stock, p.price AS b2b_price, i.files
      FROM solidwood_products p LEFT JOIN solidwood_images i ON i.sku = p.sku
      WHERE p.country = ? AND p.sku IN (${inList(codes)})
    `).all(country, ...codes).map(({ files, ...r }) => ({ ...r, image_url: solidwoodImages(r.code, files)[0] || null })),
  },
  drophr: {
    countries: [homeroots.COUNTRY],
    lastChange: () => Q_HR_UPDATED.get().at,
    // BOSS 删除 / 恢复产品后排名要重算
    version: () => homeroots.deletedVersion(),
    scopeJoin: () => `JOIN homeroots_products m ON m.sku = d.code AND ${homeroots.shown('m.')}`,
    info: (country, codes) => db.prepare(`
      SELECT sku, title, stock, images, price, sales_price, sales_start, sales_end, shipping_cost
      FROM homeroots_products WHERE sku IN (${inList(codes)})
    `).all(...codes).map(p => ({
      code: p.sku, name: p.title, stock: p.stock, image_url: homeroots.firstImage(p.images), b2b_price: homeroots.costOf(p),
    })),
  },
};

// 各来源当前库存从哪取（排名里带上，用来「排除库存为 0 的」）
const STOCK_OF = {
  droplj: { join: 'LEFT JOIN dropxl_products sp ON sp.country = d.country AND sp.code = d.code', expr: 'sp.stock' },
  drophw: { join: '', expr: 'm.stock' },
  drophr: { join: '', expr: 'm.stock' },
};

// 排名只在库存更新后变：按 来源 + 国家 + 最近更新时间 + 日期 缓存，翻页 / 切天数不重算
const bestCache = new Map();
const rankKey = (source, country) => {
  const src = BEST_SOURCES[source];
  return `${src.lastChange(country)}|${src.version ? src.version(country) : ''}|${dayCut(1)}`;
};
function dropRanking(source, country) {
  const src = BEST_SOURCES[source];
  const key = rankKey(source, country);
  const hit = bestCache.get(`${source}|${country}`);
  if (hit && hit.key === key) return hit.rows;
  const cuts = BEST_WINDOWS.map(dayCut);
  const rows = db.prepare(`
    SELECT d.code, ${BEST_WINDOWS.map(n => `SUM(CASE WHEN d.day >= ? THEN d.qty ELSE 0 END) AS d${n}`).join(', ')},
           MAX(${STOCK_OF[source].expr}) AS stock
    FROM stock_drops d
    ${src.scopeJoin(country)} ${STOCK_OF[source].join}
    WHERE d.source = ? AND d.country = ? AND d.day >= ?
    GROUP BY d.code
  `).all(...cuts, source, country, cuts[cuts.length - 1]);
  bestCache.set(`${source}|${country}`, { key, rows });
  return rows;
}

// 按所选天数排好的爆款（这段时间减少量为 0 的去掉）。
// minDrop = 这段时间至少减少几件；inStock = 排除当前库存为 0 的
function rankedFor(source, country, days, { minDrop = 1, inStock = false } = {}) {
  const col = `d${days}`;
  const min = Math.max(1, Math.floor(Number(minDrop) || 1));
  return dropRanking(source, country)
    .filter(r => r[col] >= min && (!inStock || r.stock > 0))
    .sort((a, b) => b[col] - a[col] || b.d15 - a.d15 || a.code.localeCompare(b.code));
}
// 请求里的筛选（GET 的 query / POST 的 body 一样的字段名）
const bestFilters = (q) => ({ minDrop: Number(q?.min_drop) || 1, inStock: q?.in_stock === '1' || q?.in_stock === true });

// 这些 SKU 在各店铺里哪些已上架：Map(店铺 → Set(已上架的 SKU))。逐店铺按 (用户, 店铺, 国家, SKU) 主键查；
// 整个排名的结果按 店铺上架数据的更新时间 + 排名 缓存（「只看未上架」翻页时不重查）
const listedCache = new Map();
const Q_LISTED_META = db.prepare('SELECT updated_at FROM store_listed_meta WHERE user_id = ? AND shop = ? AND country = ?');
function listedIn(owner, country, shops, codes, cacheKey = null) {
  const out = new Map();
  for (const shop of shops) {
    const key = cacheKey && `${owner}|${shop}|${country}|${Q_LISTED_META.get(owner, shop, country)?.updated_at}|${cacheKey}`;
    if (key && listedCache.has(key)) { out.set(shop, listedCache.get(key)); continue; }
    const set = new Set();
    for (let i = 0; i < codes.length; i += 500) {
      const chunk = codes.slice(i, i + 500);
      db.prepare(`SELECT code FROM store_listed_skus WHERE user_id = ? AND shop = ? AND country = ? AND code IN (${chunk.map(() => '?').join(',')})`)
        .all(owner, shop, country, ...chunk).forEach(r => set.add(r.code));
    }
    if (key) { if (listedCache.size > 100) listedCache.clear(); listedCache.set(key, set); }
    out.set(shop, set);
  }
  return out;
}
const parseShops = (v) => [...new Set(String(v || '').split(',').map(s => s.trim()).filter(Boolean))].slice(0, 20);

// stores = 逗号分隔的店铺名：每行带上在这些店铺是否已上架；unlisted=1 只留在其中至少一个店铺没上架的
router.get('/bestsellers', (req, res) => {
  const source = BEST_SOURCES[req.query.source] ? req.query.source : 'droplj';
  const src = BEST_SOURCES[source];
  const country = resolveCountry(req.query.country);
  if (!country || !src.countries.includes(country)) return res.status(400).json({ error: '请选择国家' });
  const days = BEST_WINDOWS.includes(Number(req.query.days)) ? Number(req.query.days) : 7;
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const shops = parseShops(req.query.stores);
  const owner = shelfOwner(req.user).id;
  const filters = bestFilters(req.query);
  let ranked = rankedFor(source, country, days, filters);
  if (shops.length && req.query.unlisted === '1') {
    const listed = listedIn(owner, country, shops, ranked.map(r => r.code),
      `${source}|${days}|${filters.minDrop}|${filters.inStock}|${rankKey(source, country)}`);
    ranked = ranked.filter(r => shops.some(s => !listed.get(s).has(r.code)));
  }
  const page = ranked.slice(offset, offset + limit);
  const pageListed = shops.length && page.length ? listedIn(owner, country, shops, page.map(r => r.code)) : null;

  const info = new Map(page.length ? src.info(country, page.map(r => r.code)).map(r => [r.code, r]) : []);
  const factor = priceFactor(country, req.user.id);
  res.json({
    source,
    country,
    days,
    total: ranked.length,
    tracked_since: Q_DROPS_SINCE.get(source, country).day,
    last_sync: src.lastChange(country),
    rows: page.map((r, i) => {
      const p = info.get(r.code) || {};
      return {
        rank: offset + i + 1,
        code: r.code,
        name: p.name || null,
        image_url: p.image_url || null,
        stock: p.stock ?? null,
        price: p.b2b_price != null ? toPrice(p.b2b_price, factor) : null,
        ...Object.fromEntries(BEST_WINDOWS.map(n => [`d${n}`, r[`d${n}`]])),
        ...(pageListed ? { listed: Object.fromEntries(shops.map(s => [s, pageListed.get(s).has(r.code)])) } : {}),
      };
    }),
  });
});

module.exports = router;
module.exports.resolveCountry = resolveCountry;
module.exports.findItem = findItem;
module.exports.BEST_WINDOWS = BEST_WINDOWS;
module.exports.rankedFor = rankedFor;
module.exports.bestFilters = bestFilters;
module.exports.listedIn = listedIn;
module.exports.priceFactor = priceFactor;
module.exports.toPrice = toPrice;
