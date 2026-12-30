// 高端实木家具：产品展示 + 管理员上传图片 ZIP / 供应商 CSV + AI 工具查图片地址
const express = require('express');
const multer = require('multer');
const db = require('../db');
const { authRequired, adminRequired } = require('../middleware/auth');
const { TMP_DIR, WEIGHT_UNIT, saveZipUploads, imageUrls, parseSupplierCsv, saveSourceCsv, backfillSpecs } = require('../solidwood');
const { priceFactor, toPrice, resolveCountry } = require('./catalog');

const router = express.Router();
const COUNTRIES = ['美国', '英国'];
const CURRENCY = { 美国: '$', 英国: '£' };
const CODE = { 美国: 'US', 英国: 'UK' };
backfillSpecs(db);

const zipUpload = multer({
  storage: multer.diskStorage({
    destination: TMP_DIR,
    filename: (req, file, cb) => cb(null, `solidwood-${Date.now()}-${Math.random().toString(36).slice(2)}.zip`),
  }),
  limits: { fileSize: 500 * 1024 * 1024, files: 500 },
  fileFilter: (req, file, cb) => cb(null, /\.zip$/i.test(file.originalname)),
});
const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

function withUpload(mw) {
  return (req, res, next) => mw(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: '单个文件超过上限' });
    return res.status(400).json({ error: err.message || '上传失败' });
  });
}

// 产品展示（所有登录用户）。表很小（每国几百行），整国返回，前端自己筛。
router.get('/products', authRequired, (req, res) => {
  const country = COUNTRIES.includes(req.query.country) ? req.query.country : COUNTRIES[0];
  const rows = db.prepare(`SELECT p.sku, p.title, p.stock, p.price, i.files FROM solidwood_products p
    LEFT JOIN solidwood_images i ON i.sku = p.sku WHERE p.country = ? ORDER BY p.sku`).all(country);
  const counts = Object.fromEntries(db.prepare(
    'SELECT country, COUNT(*) AS n FROM solidwood_products GROUP BY country').all().map(r => [r.country, r.n]));
  // 与亚马逊产品页同一个算法：原价 × (1+增值税%) × (1+国家加价%) × (1+用户加价%)，只返回最终价
  const factor = priceFactor(country, req.user.id);
  res.json({
    country,
    code: CODE[country],
    currency: CURRENCY[country],
    countries: COUNTRIES.map(c => ({ country: c, count: counts[c] || 0 })),
    image_skus: db.prepare('SELECT COUNT(*) AS n FROM solidwood_images').get().n,
    rows: rows.map(r => ({
      sku: r.sku, title: r.title, stock: r.stock, images: imageUrls(r.sku, r.files),
      price: r.price ? toPrice(r.price, factor) : null,
    })),
  });
});

// 产品详情：图片、价格（算好的最终价）、库存、描述、参数（尺寸 / 包装 / 重量 / 组装 / 配送 / 材质 / 颜色）
router.get('/products/:country/:sku', authRequired, (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!COUNTRIES.includes(country)) return res.status(404).json({ error: '没有这个国家的 DropHW 产品' });
  const sku = String(req.params.sku || '').trim().toUpperCase();
  const r = db.prepare(`SELECT p.sku, p.title, p.stock, p.price, p.description, p.specs, p.updated_at, i.files
    FROM solidwood_products p LEFT JOIN solidwood_images i ON i.sku = p.sku WHERE p.country = ? AND p.sku = ?`).get(country, sku);
  if (!r) return res.status(404).json({ error: `${country}没有这个产品：${sku}` });
  let specs = null;
  try { specs = r.specs ? JSON.parse(r.specs) : null; } catch { specs = null; }
  res.json({
    country, code: CODE[country], currency: CURRENCY[country],
    sku: r.sku, title: r.title, stock: r.stock, description: r.description || '',
    price: r.price ? toPrice(r.price, priceFactor(country, req.user.id)) : null,
    images: imageUrls(r.sku, r.files), specs, updated_at: r.updated_at,
  });
});

// 上传图片 ZIP（管理员 / BOSS），可一次多个
router.post('/admin/images', authRequired, adminRequired, withUpload(zipUpload.array('files', 500)), async (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: '请选择 ZIP 文件' });
  try {
    const r = await saveZipUploads(files, req.user.username, db);
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message || '解压失败' });
  }
});

// 上传某国供应商 CSV（管理员 / BOSS）：整国替换，只动 solidwood_products
router.post('/admin/products/:country', authRequired, adminRequired, withUpload(csvUpload.single('file')), (req, res) => {
  const country = req.params.country;
  if (!COUNTRIES.includes(country)) return res.status(400).json({ error: `只支持：${COUNTRIES.join(' / ')}` });
  if (!req.file) return res.status(400).json({ error: '请选择 CSV 文件' });
  let parsed;
  try { parsed = parseSupplierCsv(req.file.buffer, { weightUnit: WEIGHT_UNIT[country] }); } catch (e) { return res.status(400).json({ error: e.message }); }
  if (parsed.currency && parsed.currency !== CURRENCY[country]) {
    return res.status(400).json({ error: `这份表的价格是 ${parsed.currency}，不像${country}的表，请确认国家` });
  }
  if (!parsed.rows.length) return res.status(400).json({ error: '表里没有产品' });
  const now = new Date().toISOString();
  const ins = db.prepare(`INSERT INTO solidwood_products (country, sku, title, stock, description, price, specs, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  // 爆款分析：和上一份表比，库存少了的记下减少量（新产品、补货、不再供货的都不记）
  const addDrop = db.prepare(`INSERT INTO stock_drops (source, country, code, day, qty) VALUES ('drophw', ?, ?, ?, ?)
    ON CONFLICT(source, country, code, day) DO UPDATE SET qty = stock_drops.qty + excluded.qty`);
  db.transaction(() => {
    const oldStock = new Map(db.prepare('SELECT sku, stock FROM solidwood_products WHERE country = ?').all(country).map(r => [r.sku, r.stock]));
    db.prepare('DELETE FROM solidwood_products WHERE country = ?').run(country);
    for (const r of parsed.rows) {
      ins.run(country, r.sku, r.title, r.stock, r.description, r.price, r.specs, now);
      const old = oldStock.get(r.sku);
      if (old > r.stock) addDrop.run(country, r.sku, now.slice(0, 10), old - r.stock);
    }
    db.prepare("DELETE FROM stock_drops WHERE source = 'drophw' AND country = ? AND day < date('now', '-30 day')").run(country);
  }).immediate(); // 先读后写：一开始就拿写锁，否则同步子进程同时在写时会直接报 database is locked
  saveSourceCsv(CODE[country], req.file.buffer);
  const withImg = db.prepare(`SELECT COUNT(*) AS n FROM solidwood_products p JOIN solidwood_images i ON i.sku = p.sku
    WHERE p.country = ?`).get(country).n;
  res.json({ ok: true, country, count: parsed.rows.length, with_images: withImg });
});

// AI 工具生成销售总表时按 SKU 查图片地址（不用登录：图片本身就是公开给亚马逊抓的）
router.post('/image-links', (req, res) => {
  const skus = Array.isArray(req.body?.skus) ? req.body.skus : [];
  if (skus.length > 5000) return res.status(400).json({ error: '一次最多 5000 个 SKU' });
  const get = db.prepare('SELECT files FROM solidwood_images WHERE sku = ?');
  const images = {};
  for (const s of skus) {
    const sku = String(s || '').trim().toUpperCase();
    if (!sku || images[sku]) continue;
    const row = get.get(sku);
    if (row) images[sku] = imageUrls(sku, row.files, true);
  }
  res.json({ images });
});

module.exports = router;
