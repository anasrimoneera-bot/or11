const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const XLSX = require('xlsx');
const ExcelJS = require('exceljs');
const db = require('../db');
const dropxl = require('../dropxl');
const { authRequired, adminRequired, ownerRequired } = require('../middleware/auth');
const { vatFactor } = require('../vat');
const { brandText } = require('../brand');
const { setAudit } = require('../middleware/audit');
const { displayPath } = require('../categoryI18n');
const { MASTER_FORMAT } = require('../masterFormat');
const supplierPacer = require('../supplierPacer');

const router = express.Router();
// 商品库存价格管理：店主 + 管理员可访问（分销商无 admin 权限，进不来）
router.use(authRequired, adminRequired);

const INVENTORY_DIR = path.join(__dirname, '..', '..', 'data', 'inventory');
if (!fs.existsSync(INVENTORY_DIR)) fs.mkdirSync(INVENTORY_DIR, { recursive: true });
const MASTER_DIR = path.join(__dirname, '..', '..', 'data', 'master');
if (!fs.existsSync(MASTER_DIR)) fs.mkdirSync(MASTER_DIR, { recursive: true });

const COUNTRIES = ['美国', '英国', '德国', '法国', '荷兰', '意大利', '西班牙', '波兰'];
const COUNTRY_TO_CODE = { 美国: 'US', 英国: 'GB', 德国: 'DE', 法国: 'FR', 荷兰: 'NL', 意大利: 'IT', 西班牙: 'ES', 波兰: 'PL' };
const COUNTRY_CODE_TO_NAME = Object.fromEntries(Object.entries(COUNTRY_TO_CODE).map(([k, v]) => [v, k]));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

// 总表可能 20+ 万行（如德国），最大放宽到 500MB 并落盘避免内存撑爆
const TMP_UPLOAD_DIR = path.join(__dirname, '..', '..', 'data', 'uploads-tmp');
if (!fs.existsSync(TMP_UPLOAD_DIR)) fs.mkdirSync(TMP_UPLOAD_DIR, { recursive: true });
const masterUpload = multer({
  storage: multer.diskStorage({
    destination: TMP_UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}.xlsx`),
  }),
  limits: { fileSize: 500 * 1024 * 1024 },
});
// 包装一层，把 multer 的 LIMIT_FILE_SIZE 等错误转成 JSON 响应
function masterUploadMw(req, res, next) {
  masterUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: '文件超过 500MB 限制；建议拆成多个文件分批上传，或联系后端调整阈值' });
    }
    return res.status(400).json({ error: err.message || '上传失败' });
  });
}

function resolveCountry(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (COUNTRIES.includes(s)) return s;
  return COUNTRY_CODE_TO_NAME[s.toUpperCase()] || null;
}

// 解析上传的 DropXL 国家库存 xlsx（3 列：SKU / B2B_price / Stock）
function parseInventoryXlsx(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) throw new Error('文件不含工作表');
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
  return rows.map(r => {
    // 字段名不区分大小写匹配
    const lower = {};
    for (const k of Object.keys(r)) lower[String(k).toLowerCase().trim()] = r[k];
    const sku = String(lower['sku'] ?? '').trim();
    const price = Number(lower['b2b_price'] ?? lower['price'] ?? 0) || 0;
    const stock = Number(lower['stock'] ?? lower['quantity'] ?? 0) || 0;
    return sku ? { sku, price, stock } : null;
  }).filter(Boolean);
}

// ============ 国家 API 同步（内存任务） ============
// 任务 key 用国家中文名；同一国家同一时间只允许 1 个任务
const apiSyncJobs = new Map();
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 商品库存 API 同步：fork 到独立子进程跑，主进程事件循环不被阻塞(DropXL 慢/超时
// 一次可达 30-45 分钟也不卡网站)。子进程通过 IPC 回报进度,主进程更新 job 状态。
// 返回 Promise，子进程退出时 resolve(供 scheduler / sync-all 串行 await)。
function runCountryApiSync(country, job) {
  return new Promise((resolve) => {
    const { fork } = require('child_process');
    let worker;
    try {
      worker = fork(path.join(__dirname, '..', 'workers', 'productSync.js'));
    } catch (e) {
      job.status = 'failed';
      job.error = '无法启动同步子进程: ' + e.message;
      job.finishedAt = new Date().toISOString();
      return resolve();
    }
    let settled = false;
    worker.on('message', (m) => {
      if (!m) return;
      // 每次请求供应商前要时间片（所有国家共用一个节奏，见 supplierPacer.js）
      if (m.type === 'slot') {
        supplierPacer.request(() => { if (worker.connected) worker.send({ type: 'go' }); });
        return;
      }
      // 供应商返回 503 / 429：所有国家一起暂停
      if (m.type === 'throttled') {
        supplierPacer.pause(m.ms);
        return;
      }
      if (m.type === 'progress') {
        job.fetched = m.fetched;
        job.upserted = m.upserted;
        job.progress = { fetched: m.fetched, total: m.total ?? m.fetched, ...(m.retrying ? { retrying: m.retrying } : {}) };
      } else if (m.type === 'done') {
        settled = true;
        job.status = 'done';
        job.fetched = m.fetched ?? job.fetched;
        job.upserted = m.upserted ?? job.upserted;
        job.in_stock = m.in_stock;
        job.total = m.total;
        job.finishedAt = new Date().toISOString();
      } else if (m.type === 'error') {
        settled = true;
        job.status = 'failed';
        job.error = m.error;
        job.finishedAt = new Date().toISOString();
        console.error('[product-sync] worker error', country, m.error);
      }
    });
    worker.on('exit', (code) => {
      if (!settled) {
        job.status = 'failed';
        job.error = `同步子进程异常退出（code ${code}）`;
        job.finishedAt = new Date().toISOString();
        console.error('[product-sync] worker exited abnormally', country, 'code', code);
      }
      resolve();
    });
    worker.on('error', (e) => {
      if (!settled) {
        settled = true;
        job.status = 'failed';
        job.error = '同步子进程错误: ' + e.message;
        job.finishedAt = new Date().toISOString();
      }
      resolve();
    });
    worker.send({ type: 'start', country, startedBy: job.startedBy });
  });
}

// 一键同步全部国家：在内存中串行调用各国 API 同步任务
router.post('/sync-all', async (req, res) => {
  for (const c of COUNTRIES) {
    if (apiSyncJobs.get(c)?.status === 'running') {
      return res.status(409).json({ error: `${c} 同步任务已在运行中，请等待完成` });
    }
  }
  // 启动 8 个串行 job：第 1 个跑完才跑第 2 个，避免对 DropXL 限速并发
  const now = new Date().toISOString();
  for (const c of COUNTRIES) {
    apiSyncJobs.set(c, {
      country: c, countryCode: COUNTRY_TO_CODE[c],
      status: 'pending', progress: { fetched: 0, total: null },
      fetched: 0, upserted: 0, error: null,
      startedAt: now, finishedAt: null, startedBy: req.user.username,
    });
  }
  setAudit(res, { summary: `启动 DropXL API 全量同步（8 个国家串行）` });
  res.json({ ok: true, countries: COUNTRIES });

  // 异步串行运行，不阻塞响应
  (async () => {
    for (const c of COUNTRIES) {
      const job = apiSyncJobs.get(c);
      job.status = 'running';
      job.startedAt = new Date().toISOString();
      await runCountryApiSync(c, job);
    }
  })();
});

router.post('/sync-country/:country', async (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  if (apiSyncJobs.get(country)?.status === 'running') {
    return res.status(409).json({ error: `${country} 同步任务已在运行中` });
  }
  const job = {
    country, countryCode: COUNTRY_TO_CODE[country],
    status: 'running',
    progress: { fetched: 0, total: null },
    fetched: 0, upserted: 0,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    startedBy: req.user.username,
  };
  apiSyncJobs.set(country, job);
  setAudit(res, { target_name: country, summary: `启动 ${country} DropXL API 同步` });
  runCountryApiSync(country, job);
  res.json({ ok: true, country });
});

router.get('/sync-country', (req, res) => {
  res.json(Array.from(apiSyncJobs.values()));
});

router.get('/sync-country/:country', (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  const j = apiSyncJobs.get(country);
  if (!j) return res.status(404).json({ error: '该国家暂无同步任务' });
  res.json(j);
});

// ============ 国家库存上传（仅店主） ============
router.post('/inventory-upload/:country', upload.single('file'), (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  if (!req.file) return res.status(400).json({ error: '请选择文件' });

  let rows;
  try {
    rows = parseInventoryXlsx(req.file.buffer);
  } catch (e) {
    return res.status(400).json({ error: '解析失败：' + e.message });
  }
  if (rows.length === 0) return res.status(400).json({ error: '文件中未找到有效行（需含 SKU 列）' });

  // 原始文件落盘，分销商下载时原样下发
  const code = COUNTRY_TO_CODE[country];
  const storedFilename = `${code}.xlsx`;
  const storedPath = path.join(INVENTORY_DIR, storedFilename);
  fs.writeFileSync(storedPath, req.file.buffer);

  const now = new Date().toISOString();
  const inStock = rows.filter(r => r.stock > 0).length;

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM dropxl_products WHERE country = ?').run(country);
    const ins = db.prepare('INSERT OR REPLACE INTO dropxl_products (country, code, b2b_price, stock, uploaded_at) VALUES (?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(country, r.sku, r.price, r.stock, now);
    db.prepare(`
      INSERT INTO inventory_uploads (country, original_filename, stored_filename, rows_count, in_stock_count, uploaded_by, uploaded_at, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'upload')
    `).run(country, req.file.originalname, storedFilename, rows.length, inStock, req.user.username, now);
  });
  tx();

  setAudit(res, {
    target_name: country,
    summary: `上传 ${country} 库存：${rows.length} 条（有库存 ${inStock}），文件 ${req.file.originalname}`,
  });
  res.json({ ok: true, country, rows: rows.length, in_stock: inStock });
});

// 每个国家的最近一次更新状态（上传 or API 同步取最新）
router.get('/inventory-status', (req, res) => {
  // db_total / db_in_stock 直接取最近一次上传/同步记录里的快照计数，
  // 不再每次都 COUNT(*) 扫描 dropxl_products 全表。该接口在前端同步期间每 3 秒
  // 轮询一次，旧写法对 55 万行做 16 次相关子查询(~90ms/次)同步阻塞事件循环，
  // 是"一点 API 同步整站卡死"的主因之一。每次上传/同步完成都会写入与全表一致的
  // 计数(全量替换 or upsert 后重新 COUNT)，故快照值在稳定态等价于实时计数。
  const rows = db.prepare(`
    SELECT iu.country, iu.original_filename, iu.rows_count, iu.in_stock_count,
           iu.uploaded_by, iu.uploaded_at, iu.source,
           iu.rows_count AS db_total, iu.in_stock_count AS db_in_stock
    FROM inventory_uploads iu
    INNER JOIN (
      SELECT country, MAX(uploaded_at) AS mx FROM inventory_uploads GROUP BY country
    ) latest ON latest.country = iu.country AND latest.mx = iu.uploaded_at
    ORDER BY iu.country
  `).all();
  const map = Object.fromEntries(rows.map(r => [r.country, r]));
  const list = COUNTRIES.map(c => {
    const job = apiSyncJobs.get(c);
    return {
      country: c,
      code: COUNTRY_TO_CODE[c],
      ...(map[c] || {
        rows_count: 0, in_stock_count: 0, db_total: 0, db_in_stock: 0,
        uploaded_at: null, uploaded_by: null, original_filename: null, source: null,
      }),
      api_sync_status: job?.status || null,
      api_sync_progress: job ? { fetched: job.fetched, total: job.progress?.total } : null,
    };
  });
  res.json(list);
});

// 店主侧下载源文件（验证用）
router.get('/inventory-file/:country', (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  const code = COUNTRY_TO_CODE[country];
  const file = path.join(INVENTORY_DIR, `${code}.xlsx`);
  if (!fs.existsSync(file)) return res.status(404).json({ error: '该国家尚未上传库存文件' });
  const latest = db.prepare(`
    SELECT original_filename FROM inventory_uploads
    WHERE country = ? ORDER BY uploaded_at DESC LIMIT 1
  `).get(country);
  res.download(file, latest?.original_filename || `${code}-inventory.xlsx`);
});

// ============ 商品列表（按国家筛选，必填国家） ============
router.get('/', (req, res) => {
  const {
    country, q = '', min_price = '', max_price = '', category,
    min_stock = '', max_stock = '', stock_filter = 'all',
    limit = 50, offset = 0,
  } = req.query;

  const country_zh = resolveCountry(country);
  if (!country_zh) return res.status(400).json({ error: '请指定国家 (country=美国/US/...)' });
  // 增值税仅 BOSS 可见：BOSS 看原价 + 税率；管理员看到的 B2B 价直接是含税价（价格筛选也按含税价）
  const isOwner = !!req.user.is_owner;
  const vf = vatFactor(country_zh);
  const priceDiv = isOwner ? 1 : vf;

  // 该国是否上传了总表？没有则不过滤（向后兼容老数据），有则只显示总表里的 SKU
  const hasMaster = db.prepare('SELECT 1 FROM country_master_uploads WHERE country = ? LIMIT 1').get(country_zh);

  const conds = ['p.country = ?'];
  const args = [country_zh];
  if (hasMaster) {
    // INNER JOIN 白名单：只返回总表里有的 SKU
    conds.push('m.sku IS NOT NULL');
  }
  if (q.trim()) { conds.push('(p.code LIKE ? OR p.name LIKE ? OR m.title LIKE ?)'); args.push(`%${q.trim()}%`, `%${q.trim()}%`, `%${q.trim()}%`); }
  // 有总表时分类 / 名称取总表（与产品展示一致）
  if (category) { conds.push(`${hasMaster ? 'm' : 'p'}.category = ?`); args.push(String(category)); }
  if (min_price !== '' && !isNaN(Number(min_price))) { conds.push('p.b2b_price >= ?'); args.push(Number(min_price) / priceDiv); }
  if (max_price !== '' && !isNaN(Number(max_price))) { conds.push('p.b2b_price <= ?'); args.push(Number(max_price) / priceDiv); }
  if (min_stock !== '' && !isNaN(Number(min_stock))) { conds.push('p.stock >= ?'); args.push(Number(min_stock)); }
  if (max_stock !== '' && !isNaN(Number(max_stock))) { conds.push('p.stock <= ?'); args.push(Number(max_stock)); }
  if (stock_filter === 'in_stock') { conds.push('p.stock > 0'); }
  else if (stock_filter === 'out_of_stock') { conds.push('p.stock = 0'); }
  const where = 'WHERE ' + conds.join(' AND ');

  const joinClause = `
    FROM dropxl_products p
    LEFT JOIN country_master_skus m ON m.country = p.country AND m.sku = p.code
  `;
  const total = db.prepare(`SELECT COUNT(*) AS c ${joinClause} ${where}`).get(...args).c;
  const rows = db.prepare(`
    SELECT p.country, p.code, COALESCE(m.title, p.name) AS name, COALESCE(m.category_path, p.category_path) AS category_path, p.b2b_price, p.stock,
           COALESCE(m.image_url, p.image_url) AS image_url,
           p.uploaded_at
    ${joinClause}
    ${where}
    ORDER BY CAST(p.code AS INTEGER) ASC, p.code ASC
    LIMIT ? OFFSET ?
  `).all(...args, Number(limit), Number(offset));

  const markup = db.prepare('SELECT markup_pct FROM country_markup WHERE country = ?').get(country_zh);
  const mf = 1 + (Number(markup?.markup_pct) || 0) / 100;
  for (const r of rows) {
    r.name = brandText(r.name);
    r.category_path = brandText(r.category_path);
    r.display_price = r.b2b_price * vf * mf;
    if (!isOwner) r.b2b_price *= vf;
  }

  res.json({
    rows,
    total,
    country: country_zh,
    markup_pct: markup?.markup_pct ?? null,
    ...(isOwner ? { vat_pct: Math.round((vf - 1) * 1e6) / 1e4 } : {}),
  });
});

// 单查（给批量采购匹配用）：必须同时给 country + code
router.get('/by-code/:country/:code', (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  const row = db.prepare('SELECT * FROM dropxl_products WHERE country = ? AND code = ?').get(country, req.params.code);
  if (!row) return res.status(404).json({ error: '未找到商品' });
  res.json(row);
});

// ============ 国家加价规则 ============
router.get('/country-markup', (req, res) => {
  const rows = db.prepare('SELECT country, markup_pct, updated_at FROM country_markup ORDER BY country').all();
  res.json(rows);
});

router.put('/country-markup/:country', (req, res) => {
  const { markup_pct } = req.body || {};
  const v = Number(markup_pct);
  if (!isFinite(v) || v < 0) return res.status(400).json({ error: '加价百分比必须是非负数' });
  const country = req.params.country;
  const cur = db.prepare('SELECT markup_pct FROM country_markup WHERE country = ?').get(country);
  if (cur) {
    db.prepare('UPDATE country_markup SET markup_pct = ?, updated_at = CURRENT_TIMESTAMP WHERE country = ?').run(v, country);
    setAudit(res, { target_name: country, summary: `${country} 加价: ${cur.markup_pct}% → ${v}%` });
  } else {
    db.prepare('INSERT INTO country_markup (country, markup_pct) VALUES (?, ?)').run(country, v);
    setAudit(res, { target_name: country, summary: `新增 ${country} 加价规则: ${v}%` });
  }
  res.json({ ok: true });
});

// ============ 国家增值税（仅 BOSS） ============
router.get('/country-vat', ownerRequired, (req, res) => {
  res.json(db.prepare('SELECT country, vat_pct, updated_at FROM country_vat ORDER BY country').all());
});

router.put('/country-vat/:country', ownerRequired, (req, res) => {
  const v = Number(req.body?.vat_pct);
  if (!isFinite(v) || v < 0 || v > 100) return res.status(400).json({ error: '增值税率必须在 0–100 之间' });
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  const cur = db.prepare('SELECT vat_pct FROM country_vat WHERE country = ?').get(country);
  db.prepare(`INSERT INTO country_vat (country, vat_pct) VALUES (?, ?)
    ON CONFLICT(country) DO UPDATE SET vat_pct = excluded.vat_pct, updated_at = CURRENT_TIMESTAMP`).run(country, v);
  setAudit(res, { target_name: country, summary: `${country} 增值税: ${Number(cur?.vat_pct) || 0}% → ${v}%` });
  res.json({ ok: true });
});

// ============ DropXL 多国账户凭据管理 ============

// 列出所有国家的账户状态（不返回明文 token，仅返回是否已配置）
router.get('/dropxl-accounts', (req, res) => {
  const rows = db.prepare(`
    SELECT country, email, base_url, enabled, last_test_at, last_test_ok, last_test_error, updated_at,
           CASE WHEN token IS NOT NULL AND length(token) > 0 THEN 1 ELSE 0 END AS has_token
    FROM dropxl_accounts
  `).all();
  const byCountry = new Map(rows.map(r => [r.country, r]));
  const result = COUNTRIES.map(c => byCountry.get(c) || { country: c, email: null, has_token: 0, enabled: 0 });
  res.json(result);
});

// 更新某国账户凭据
router.put('/dropxl-accounts/:country', (req, res) => {
  const country = decodeURIComponent(req.params.country);
  if (!COUNTRIES.includes(country)) return res.status(400).json({ error: '不支持的国家' });
  const { email, token, base_url, enabled } = req.body || {};
  if (!email || !token) return res.status(400).json({ error: '邮箱和 token 必填' });
  const existing = db.prepare('SELECT country FROM dropxl_accounts WHERE country = ?').get(country);
  if (existing) {
    db.prepare(`
      UPDATE dropxl_accounts
      SET email = ?, token = ?, base_url = ?, enabled = ?, updated_at = CURRENT_TIMESTAMP
      WHERE country = ?
    `).run(email, token, base_url || null, enabled === false ? 0 : 1, country);
  } else {
    db.prepare(`
      INSERT INTO dropxl_accounts (country, email, token, base_url, enabled)
      VALUES (?, ?, ?, ?, ?)
    `).run(country, email, token, base_url || null, enabled === false ? 0 : 1);
  }
  setAudit(res, { target_name: country, summary: `更新 ${country} DropXL 账户凭据` });
  res.json({ ok: true });
});

// 测试某国账户凭据：调一次 listProducts(limit=1) 看是否能拿到数据
router.post('/dropxl-accounts/:country/test', async (req, res) => {
  const country = decodeURIComponent(req.params.country);
  if (!COUNTRIES.includes(country)) return res.status(400).json({ error: '不支持的国家' });
  const r = await dropxl.testCredentials(country);
  db.prepare(`
    UPDATE dropxl_accounts
    SET last_test_at = CURRENT_TIMESTAMP, last_test_ok = ?, last_test_error = ?
    WHERE country = ?
  `).run(r.ok ? 1 : 0, r.ok ? null : (r.error || '未知错误'), country);
  res.json(r);
});

// 删除某国账户凭据
router.delete('/dropxl-accounts/:country', (req, res) => {
  const country = decodeURIComponent(req.params.country);
  db.prepare('DELETE FROM dropxl_accounts WHERE country = ?').run(country);
  setAudit(res, { target_name: country, summary: `删除 ${country} DropXL 账户凭据` });
  res.json({ ok: true });
});

// ============ 各国销售白名单"总表"管理 ============
// 总表：店主上传的精选 SKU 名单 + 主图链接（A 列）
// 商品库存价格管理 / 批量采购匹配 / 分销商下载 都以总表为白名单过滤

// 表头归一化：去掉 BOM/零宽/不间断空格等隐藏字符再比较，避免「列名明明是 SKU 却识别不到」
function normalizeHeader(v) {
  return String(v == null ? '' : v)
    .replace(/[﻿​‌‍ ]/g, ' ') // BOM/零宽/不间断空格 → 普通空格
    .trim()
    .toLowerCase();
}

// exceljs 单元格值 → 纯文本（兼容数字 / 富文本 / 公式结果 / 超链接对象）
function cellText(v) {
  if (v == null) return '';
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map(t => t.text || '').join('');
    if (v.text != null) return String(v.text);
    if (v.hyperlink != null) return String(v.hyperlink);
    if (v.result != null) return String(v.result);
    return '';
  }
  return String(v);
}

const SKU_RE = /(^|[^a-z])sku([^a-z]|$)/;
const IMG_RE = /(^|[^a-z])image([^a-z]|$)/;
function matchSkuHeader(norm) { return norm === 'sku' || SKU_RE.test(norm); }
function matchImgHeader(norm) {
  return norm === 'image 1' || norm === 'image' || norm === 'image_url' || norm === 'image1' || IMG_RE.test(norm);
}

// 流式读总表（exceljs WorkbookReader）：内存恒定 ~百 MB，可处理 24 万+ 行、
// 含超长 HTML 描述列的大文件。XLSX.readFile 会把整张表读成一个超大字符串，
// 超过 V8 ~512MB 字符串上限会直接报错，且峰值内存动辄数 GB，撑不住这种文件。
// 单遍扫描：先在前 25 行里定位含 SKU 的表头行，之后逐行 yield {sku, image_url}。
async function* iterMasterXlsxRows(filePath) {
  const wb = new ExcelJS.stream.xlsx.WorkbookReader(filePath, {
    sharedStrings: 'cache', styles: 'ignore', hyperlinks: 'ignore', worksheets: 'emit',
  });
  let sheetDone = false;
  for await (const ws of wb) {
    if (sheetDone) break; // 只读第一个工作表
    sheetDone = true;

    let skuCol = -1, imgCol = -1, headerFound = false, scanned = 0;
    let diagHeaders = [];

    for await (const row of ws) {
      if (!headerFound) {
        scanned++;
        const cells = [];
        row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
          const raw = cellText(cell.value).trim();
          if (raw) cells.push({ col: colNumber, raw, norm: normalizeHeader(cell.value) });
        });
        for (const c of cells) {
          if (skuCol < 0 && matchSkuHeader(c.norm)) skuCol = c.col;
          if (imgCol < 0 && matchImgHeader(c.norm)) imgCol = c.col;
        }
        if (cells.length && diagHeaders.length === 0) diagHeaders = cells.map(c => c.raw);
        if (skuCol >= 0) { headerFound = true; continue; } // 表头行本身不算数据
        if (scanned >= 25) {
          const found = diagHeaders.length ? `检测到的表头：${diagHeaders.slice(0, 30).join(' | ')}` : '前 25 行均为空';
          throw new Error(`未找到 SKU 列（${found}）。请确认总表含名为 "SKU" 的列`);
        }
        continue;
      }
      const sku = cellText(row.getCell(skuCol).value).trim();
      if (!sku) continue;
      let img = null;
      if (imgCol >= 0) {
        const u = cellText(row.getCell(imgCol).value).trim();
        if (/^https?:\/\//i.test(u)) img = u;
      }
      yield { sku, image_url: img };
    }

    if (!headerFound) {
      const found = diagHeaders.length ? `检测到的表头：${diagHeaders.slice(0, 30).join(' | ')}` : '工作表为空';
      throw new Error(`未找到 SKU 列（${found}）。请确认总表含名为 "SKU" 的列`);
    }
  }
}

// 内存中跟踪每个国家的总表导入进度（用于前端轮询）
// key=country, value={ status: 'parsing'|'writing'|'done'|'failed', rows, error, started_at, finished_at }
const masterImportJobs = new Map();

// 启动总表导入（或删行）子进程并把进度写进 job；子进程结束（成功或失败）时 resolve
function runMasterImportWorker(job, startMsg, workerFile = 'masterImport.js') {
  const { country } = startMsg;
  job.status = 'writing';
  return new Promise((resolve) => {
    const { fork } = require('child_process');
    const worker = fork(path.join(__dirname, '..', 'workers', workerFile));
    let settled = false;
    worker.on('message', (m) => {
      if (!m) return;
      if (m.type === 'progress') {
        job.rows = m.rows;
      } else if (m.type === 'done') {
        settled = true;
        job.status = 'done';
        job.rows = m.rows;
        job.finished_at = new Date().toISOString();
      } else if (m.type === 'error') {
        settled = true;
        job.status = 'failed';
        job.error = m.error;
        console.error('[master-upload] worker error', country, m.error);
      }
    });
    worker.on('exit', (codeNum) => {
      // 子进程异常退出（如内存不足崩溃）且未上报 done/error
      if (!settled) {
        job.status = 'failed';
        job.error = `导入进程异常退出（code ${codeNum}）。文件可能过大导致内存不足，请稍后重试或缩减总表列数。`;
        console.error('[master-upload] worker exited abnormally', country, 'code', codeNum);
      }
      resolve();
    });
    worker.on('error', (e) => {
      settled = true;
      job.status = 'failed';
      job.error = '无法启动导入子进程：' + e.message;
      console.error('[master-upload] fork error', country, e);
      resolve();
    });
    worker.send({ type: 'start', ...startMsg });
  });
}

// 从产品展示删除商品（仅 BOSS）：立即从总表数据里删掉这些 SKU（产品展示 / 库存价格下载随即不再出现），
// 再在子进程里把已保存的总表 xlsx 中对应行删掉、更新行数与分类计数，之后下载或重新导入总表都不会带回这些商品。
// 分类中文名（仅 BOSS）：给内置词典里没有 / 译得不准的分类设置中文名；zh 留空则恢复默认译名
router.put('/category-zh/:country', ownerRequired, (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  const raw = String(req.body?.category || '').trim();
  const zh = String(req.body?.zh || '').trim();
  if (!raw) return res.status(400).json({ error: '缺少分类' });
  if (zh.length > 50) return res.status(400).json({ error: '中文名最多 50 个字' });
  if (!db.prepare('SELECT 1 FROM product_category_stats WHERE country = ? AND category = ?').get(country, raw)) {
    return res.status(404).json({ error: '分类不存在' });
  }
  // 按修好乱码后的分类名存，库里存量数据修复后仍然对得上
  const category = displayPath(country, raw);
  if (zh) {
    db.prepare(`INSERT INTO category_zh (country, category, zh, updated_by) VALUES (?, ?, ?, ?)
      ON CONFLICT(country, category) DO UPDATE SET zh = excluded.zh, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`)
      .run(country, category, zh, req.user.username);
  } else {
    db.prepare('DELETE FROM category_zh WHERE country = ? AND category = ?').run(country, category);
  }
  setAudit(res, { target_name: `${country} ${category}`, summary: zh ? `分类中文名设为「${zh}」` : '分类中文名恢复默认' });
  res.json({ ok: true });
});

router.post('/master-delete/:country', ownerRequired, (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  const skus = [...new Set((Array.isArray(req.body?.skus) ? req.body.skus : []).map(s => String(s).trim()).filter(Boolean))];
  if (!skus.length) return res.status(400).json({ error: '请选择要删除的商品' });
  if (skus.length > 500) return res.status(400).json({ error: '一次最多删除 500 个商品' });
  const meta = db.prepare('SELECT * FROM country_master_uploads WHERE country = ?').get(country);
  if (!meta) return res.status(400).json({ error: '该国家尚未上传销售总表' });
  if (['parsing', 'writing'].includes(masterImportJobs.get(country)?.status)) {
    return res.status(409).json({ error: `${country} 总表正在处理中，请稍后再试` });
  }
  const del = db.prepare('DELETE FROM country_master_skus WHERE country = ? AND sku = ?');
  // 分类计数快照同步扣减（每一级分类前缀都减），删除后列表总数与分类数量立刻正确；
  // 子进程处理完总表文件后还会整体重算一次
  const info = db.prepare(`
    SELECT m.category_path, p.stock FROM country_master_skus m
    JOIN dropxl_products p ON p.country = m.country AND p.code = m.sku
    WHERE m.country = ? AND m.sku = ?
  `);
  const dec = db.prepare('UPDATE product_category_stats SET total = total - 1, in_stock = in_stock - ? WHERE country = ? AND category = ?');
  // 删除前整行放进回收站（30 天内可恢复）；总表文件里的那一行由删行子进程补进来
  const batchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const deletedAt = new Date().toISOString();
  const full = db.prepare('SELECT * FROM country_master_skus WHERE country = ? AND sku = ?');
  const keep = db.prepare('INSERT INTO master_recycle (country, sku, batch_id, db_row, deleted_by, deleted_at) VALUES (?, ?, ?, ?, ?, ?)');
  let deleted = 0;
  db.transaction(() => {
    purgeRecycle();
    for (const s of skus) {
      const row = full.get(country, s);
      if (row) keep.run(country, s, batchId, JSON.stringify(row), req.user.username, deletedAt);
      const r = info.get(country, s);
      if (r) {
        const parts = String(r.category_path || '').split(' > ').map(x => x.trim()).filter(Boolean);
        const keys = parts.length ? parts.map((_, i) => parts.slice(0, i + 1).join(' > ')) : [''];
        for (const k of keys) dec.run(r.stock > 0 ? 1 : 0, country, k);
      }
      deleted += del.run(country, s).changes;
    }
  })();

  const filePath = meta.stored_filename ? path.join(MASTER_DIR, meta.stored_filename) : null;
  if (filePath && fs.existsSync(filePath)) {
    const job = { status: 'writing', rows: 0, error: null, original_filename: meta.original_filename, started_at: new Date().toISOString() };
    masterImportJobs.set(country, job);
    runMasterImportWorker(job, { type: 'prune', country, filePath, skus, batchId }, 'masterPrune.js');
  }
  setAudit(res, { target_name: country, summary: `从 ${country} 销售总表删除 ${deleted} 个商品（可在回收站恢复）：${skus.join(', ')}` });
  res.json({ ok: true, deleted });
});

// ---------------- 销售总表回收站（仅 BOSS） ----------------
const RECYCLE_DAYS = 30;
function purgeRecycle() {
  const cutoff = new Date(Date.now() - RECYCLE_DAYS * 86400000).toISOString();
  db.prepare('DELETE FROM master_recycle WHERE deleted_at < ? OR restored_at IS NOT NULL').run(cutoff);
}

// 回收站列表：30 天内删除、还没恢复的
router.get('/master-recycle/:country', ownerRequired, (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  purgeRecycle();
  const rows = db.prepare(`SELECT id, sku, batch_id, db_row, xlsx_row IS NOT NULL AS has_file_row, deleted_by, deleted_at
                           FROM master_recycle WHERE country = ? ORDER BY deleted_at DESC, id LIMIT 5000`).all(country);
  res.json({
    days: RECYCLE_DAYS,
    rows: rows.map(({ db_row, ...r }) => {
      let title = null;
      try { title = JSON.parse(db_row)?.title || null; } catch {}
      return { ...r, title, has_file_row: !!r.has_file_row };
    }),
  });
});

// 恢复：先把数据库行放回（产品展示立即出现），再在子进程里把行补回总表文件、刷新分类计数。
// 总表在删除后重新上传过、里面已经有这个 SKU 的，不覆盖新数据，只从回收站移除。
router.post('/master-recycle/:country/restore', ownerRequired, (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger))];
  if (!ids.length) return res.status(400).json({ error: '请选择要恢复的商品' });
  if (ids.length > 5000) return res.status(400).json({ error: '一次最多恢复 5000 个' });
  if (['parsing', 'writing'].includes(masterImportJobs.get(country)?.status)) {
    return res.status(409).json({ error: `${country} 总表正在处理中，请稍后再试` });
  }
  const items = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    items.push(...db.prepare(`SELECT * FROM master_recycle WHERE country = ? AND restored_at IS NULL AND id IN (${chunk.map(() => '?').join(',')})`)
      .all(country, ...chunk));
  }
  if (!items.length) return res.status(400).json({ error: '这些商品已恢复或已超过保留期' });
  const cols = new Set(db.prepare('PRAGMA table_info(country_master_skus)').all().map(c => c.name));
  const exists = db.prepare('SELECT 1 FROM country_master_skus WHERE country = ? AND sku = ?');
  const mark = db.prepare('UPDATE master_recycle SET restored_at = ?, restored_by = ? WHERE id = ?');
  const at = new Date().toISOString();
  let restored = 0, skipped = 0;
  const fileRows = [];
  db.transaction(() => {
    for (const it of items) {
      if (exists.get(country, it.sku)) { skipped++; mark.run(at, req.user.username, it.id); continue; }
      let row = {};
      try { row = JSON.parse(it.db_row) || {}; } catch {}
      row.country = country; row.sku = it.sku;
      const keys = Object.keys(row).filter(k => cols.has(k));
      db.prepare(`INSERT OR IGNORE INTO country_master_skus (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
        .run(...keys.map(k => row[k]));
      mark.run(at, req.user.username, it.id);
      restored++;
      if (it.xlsx_row) fileRows.push({ sku: it.sku, header: it.xlsx_header, row: it.xlsx_row });
    }
  })();

  // 总表文件补行 + 分类计数在子进程里做，不阻塞主进程
  const meta = db.prepare('SELECT stored_filename, original_filename FROM country_master_uploads WHERE country = ?').get(country);
  const filePath = meta?.stored_filename ? path.join(MASTER_DIR, meta.stored_filename) : null;
  if (restored) {
    const job = { status: 'writing', rows: 0, error: null, original_filename: meta?.original_filename, started_at: new Date().toISOString() };
    masterImportJobs.set(country, job);
    runMasterImportWorker(job, { type: 'restore', country, filePath: filePath && fs.existsSync(filePath) ? filePath : null, items: fileRows }, 'masterRestore.js');
  }
  setAudit(res, { target_name: country, summary: `从回收站恢复 ${country} 销售总表 ${restored} 个商品${skipped ? `（${skipped} 个总表里已有，跳过）` : ''}：${items.map(i => i.sku).join(', ')}` });
  res.json({ ok: true, restored, skipped });
});

// 启动时自动补导：已上传但还没按当前格式（商品资料 + 父子变体，见 masterFormat.js）导入过的总表，
// 直接用服务器上已保存的总表文件重新导入，无需重新上传。逐个国家串行，跑在子进程里不阻塞主进程。
async function reimportStoredMasters() {
  const rows = db.prepare('SELECT * FROM country_master_uploads WHERE COALESCE(detail_imported, 0) < ?').all(MASTER_FORMAT);
  for (const m of rows) {
    const filePath = m.stored_filename ? path.join(MASTER_DIR, m.stored_filename) : null;
    if (!filePath || !fs.existsSync(filePath)) continue;
    if (['parsing', 'writing'].includes(masterImportJobs.get(m.country)?.status)) continue;
    const job = { status: 'writing', rows: 0, error: null, original_filename: m.original_filename, started_at: new Date().toISOString() };
    masterImportJobs.set(m.country, job);
    console.log(`[master-reimport] ${m.country} 开始补导商品资料`);
    await runMasterImportWorker(job, {
      country: m.country, filePath, storedFilename: m.stored_filename,
      originalFilename: m.original_filename, username: m.uploaded_by, uploadedAt: m.uploaded_at,
    });
    console.log(`[master-reimport] ${m.country} ${job.status}${job.error ? '：' + job.error : ''}（${job.rows} 行）`);
  }
}

// 上传/替换某国总表（大文件 流式 sparse 读 + 批次写入，避免内存撑爆）
router.post('/master-upload/:country', masterUploadMw, (req, res) => {
  const country = resolveCountry(req.params.country);
  const cleanup = () => { if (req.file?.path && fs.existsSync(req.file.path)) { try { fs.unlinkSync(req.file.path); } catch {} } };
  if (!country) { cleanup(); return res.status(400).json({ error: '不支持的国家' }); }
  if (!req.file) return res.status(400).json({ error: '请选择文件' });
  if (['parsing', 'writing'].includes(masterImportJobs.get(country)?.status)) {
    cleanup(); return res.status(409).json({ error: `${country} 总表正在导入中，请稍后再试` });
  }

  const code = COUNTRY_TO_CODE[country];
  const tempPath = req.file.path;
  const storedFilename = `${code}.xlsx`;
  const storedPath = path.join(MASTER_DIR, storedFilename);

  // 立即响应客户端：上传完成，进入后台导入阶段
  // 客户端轮询 GET /admin/products/master-upload-status/:country 查询进度
  masterImportJobs.set(country, {
    status: 'parsing', rows: 0, error: null,
    original_filename: req.file.originalname,
    started_at: new Date().toISOString(),
  });
  res.json({ ok: true, country, queued: true });

  // 解析+入库放到独立子进程跑：解析再大/再重(甚至 OOM)也只影响子进程，
  // 主服务事件循环不被阻塞，网站照常响应。
  setImmediate(() => {
    const job = masterImportJobs.get(country);
    const username = req.user.username;
    const originalFilename = req.file.originalname;
    try {
      // 先把上传的临时文件原子重命名到正式目录（供下载源文件用）
      try { fs.renameSync(tempPath, storedPath); }
      catch {
        fs.copyFileSync(tempPath, storedPath);
        try { fs.unlinkSync(tempPath); } catch {}
      }
      runMasterImportWorker(job, { country, filePath: storedPath, storedFilename, originalFilename, username });
    } catch (e) {
      job.status = 'failed';
      job.error = String(e.message || e);
      console.error('[master-upload] failed', country, e);
      cleanup();
    }
  });
});

// 总表导入进度查询（前端轮询）
router.get('/master-upload-status/:country', (req, res) => {
  const country = resolveCountry(req.params.country);
  if (!country) return res.status(400).json({ error: '不支持的国家' });
  const job = masterImportJobs.get(country);
  if (!job) return res.json({ status: 'idle' });
  res.json(job);
});

// 各国总表上传状态
router.get('/master-status', (req, res) => {
  const rows = db.prepare(`
    SELECT country, original_filename, rows_count, uploaded_by, uploaded_at
    FROM country_master_uploads
  `).all();
  const map = Object.fromEntries(rows.map(r => [r.country, r]));
  res.json(Object.keys(COUNTRY_TO_CODE).map(c => {
    const job = masterImportJobs.get(c);
    return {
      country: c,
      code: COUNTRY_TO_CODE[c],
      available: !!map[c],
      rows_count: map[c]?.rows_count || 0,
      uploaded_at: map[c]?.uploaded_at || null,
      original_filename: map[c]?.original_filename || null,
      // 导入任务实时状态（前端轮询用）
      import_status: job?.status || null,   // null/parsing/writing/done/failed
      import_rows: job?.rows || 0,
      import_error: job?.error || null,
    };
  }));
});

module.exports = router;
// 供 scheduler 调用：自动同步时复用同一套 job 跟踪逻辑
module.exports.runCountryApiSync = runCountryApiSync;
module.exports.apiSyncJobs = apiSyncJobs;
module.exports.reimportStoredMasters = reimportStoredMasters;
// 供测试用：总表流式行迭代
module.exports.iterMasterXlsxRows = iterMasterXlsxRows;
