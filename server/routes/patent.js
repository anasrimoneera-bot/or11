// 外观专利检测（DropLJ / DropHR 商品详情页，月亮树以图检索主图）：管理员发起（每次扣月亮树 200 积分），
// 结果按商品保存，所有登录用户都能看；同一商品检测过就不再自动扣费，要重新检测得管理员手动点。
const express = require('express');
const axios = require('axios');
const db = require('../db');
const { authRequired, adminRequired, permRequired } = require('../middleware/auth');
const moon = require('../moonPatent');
const hr = require('../homeroots');
const { resolveCountry, findItem } = require('./catalog');

const router = express.Router();
router.use(authRequired);

// 能检测的来源：find(country, code) → { images（第一张 = 详情页主图）, name } 或 null
const Q_HR = db.prepare('SELECT title, images FROM homeroots_products WHERE ocid = ?');
const SOURCES = {
  droplj: {
    find: (country, code) => { const r = findItem(country, code); return r && { images: r.images, name: r.title || r.name }; },
  },
  drophr: {
    find: (country, code) => {
      const p = Q_HR.get(hr.ocidOf(code));
      if (!p) return null;
      let images = [];
      try { images = JSON.parse(p.images || '[]'); } catch { images = []; }
      return { images: images.filter(u => typeof u === 'string' && u), name: p.title };
    },
  },
};
// 请求里的 source / country / code → 统一成存库用的键；DropHR 只有美国，SKU 统一成 HR + ocid
function target(q) {
  const source = Object.hasOwn(SOURCES, q?.source) ? q.source : 'droplj';
  const country = resolveCountry(q?.country);
  let code = String(q?.code || '').trim();
  if (!country || !code) return null;
  if (source === 'drophr') {
    const ocid = hr.ocidOf(code);
    if (ocid == null || country !== hr.COUNTRY) return null;
    code = hr.skuOf(ocid);
  }
  return { source, country, code };
}

const POLL_GAP_MS = Number(process.env.MOON_POLL_GAP_MS ?? 5000); // 同一任务两次查结果的最短间隔
const STALE_PENDING_MS = 10 * 60 * 1000;                           // 分析超过 10 分钟还没结果，允许重新提交
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const now = () => new Date().toISOString();

const Q_GET = db.prepare(`SELECT c.*, COALESCE(u.display_name, u.username) AS created_by_name
  FROM patent_checks c LEFT JOIN users u ON u.id = c.created_by WHERE c.source = ? AND c.country = ? AND c.code = ?`);
const Q_COUNT = db.prepare("SELECT COUNT(*) AS total, IFNULL(SUM(status = 'done'), 0) AS done FROM patent_checks");
const HITS_PAGE = 24;
// 结果格式版本：2 = 图片补全成完整地址、带全部视图。旧版本的检测打开时免费重新取一次结果（不重新检测、不扣费）
const HITS_V = 2;
const Q_HITS = db.prepare('SELECT hit FROM patent_check_hits WHERE source = ? AND country = ? AND code = ? AND rank > ? ORDER BY rank LIMIT ?');
const hitsOf = (row, offset, limit) => Q_HITS.all(row.source, row.country, row.code, offset, limit).map(r => JSON.parse(r.hit));
const Q_CLEAR_HITS = db.prepare('DELETE FROM patent_check_hits WHERE source = ? AND country = ? AND code = ?');
const Q_ADD_HIT = db.prepare('INSERT INTO patent_check_hits (source, country, code, rank, hit) VALUES (?, ?, ?, ?, ?)');

// results = 最相近的前 HITS_PAGE 个；其余用 /check/hits 翻页
function view(row, isAdmin) {
  if (!row) return null;
  return {
    status: row.status, countries: row.countries, image_url: row.image_url,
    total: row.total, top_score: row.top_score, saved: row.saved || 0,
    results: row.status === 'done' ? hitsOf(row, 0, HITS_PAGE) : [], error: row.error,
    created_at: row.created_at, updated_at: row.updated_at,
    ...(isAdmin ? { created_by_name: row.created_by_name } : {}),
  };
}

// 结果写库：期间重新检测过（patent_id 变了）就不写
const saveDone = db.transaction((row, r) => {
  const cur = db.prepare('SELECT patent_id FROM patent_checks WHERE source = ? AND country = ? AND code = ?').get(row.source, row.country, row.code);
  if (cur?.patent_id !== row.patent_id) return;
  Q_CLEAR_HITS.run(row.source, row.country, row.code);
  r.rows.forEach((h, i) => Q_ADD_HIT.run(row.source, row.country, row.code, i + 1, JSON.stringify(h)));
  db.prepare(`UPDATE patent_checks SET status = 'done', total = ?, top_score = ?, saved = ?, hits_v = ?, error = NULL, updated_at = ?
              WHERE source = ? AND country = ? AND code = ?`)
    .run(r.total, r.rows[0]?.score ?? null, r.rows.length, HITS_V, now(), row.source, row.country, row.code);
});

// 分析中的任务 / 旧格式的结果：最多每 POLL_GAP_MS 查一次月亮树。只更新还是同一个任务的行（期间重新检测过就不覆盖）。
// 旧结果重新取失败时保留旧结果，月亮树明确报错就不再重取
const polling = new Set();
async function poll(row) {
  const key = `${row.source}|${row.country}|${row.code}`;
  if (polling.has(key) || (row.polled_at && Date.now() - Date.parse(row.polled_at) < POLL_GAP_MS)) return;
  polling.add(key);
  const where = 'WHERE source = ? AND country = ? AND code = ? AND patent_id = ?';
  const ids = [row.source, row.country, row.code, row.patent_id];
  try {
    db.prepare(`UPDATE patent_checks SET polled_at = ? ${where}`).run(now(), ...ids);
    const r = await moon.results(row.patent_id);
    if (r.pending) {
      if (row.status === 'pending') db.prepare(`UPDATE patent_checks SET error = NULL ${where}`).run(...ids);
      return;
    }
    saveDone.immediate(row, r);
  } catch (e) {
    // 网络 / 限速 / Key 问题：任务还在，记下原因下次再查；月亮树说分析失败才算失败
    if (row.status === 'done') { if (!e.transient) db.prepare(`UPDATE patent_checks SET hits_v = ? ${where}`).run(HITS_V, ...ids); }
    else if (e.transient) db.prepare(`UPDATE patent_checks SET error = ? ${where}`).run(e.message, ...ids);
    else db.prepare(`UPDATE patent_checks SET status = 'failed', error = ?, updated_at = ? ${where}`).run(e.message, now(), ...ids);
  } finally {
    polling.delete(key);
  }
}

router.get('/check', async (req, res) => {
  const t = target(req.query);
  if (!t) return res.status(400).json({ error: '参数错误' });
  let row = Q_GET.get(t.source, t.country, t.code);
  const stale = row?.status === 'done' && (row.hits_v || 1) < HITS_V;
  if ((row?.status === 'pending' || stale) && row.patent_id && moon.hasApi()) {
    await poll(row);
    row = Q_GET.get(t.source, t.country, t.code);
  }
  res.json({
    check: view(row, !!req.user.is_admin),
    can_run: !!req.user.is_admin,
    configured: moon.hasApi(),
    countries: moon.COUNTRY_CODES[t.country] || null,
  });
});

// 翻页看全部结果（按相似度排名，offset 从 0 开始）
router.get('/check/hits', (req, res) => {
  const t = target(req.query);
  if (!t) return res.status(400).json({ error: '参数错误' });
  const row = Q_GET.get(t.source, t.country, t.code);
  const offset = Math.max(Math.floor(Number(req.query.offset) || 0), 0);
  const limit = Math.min(Math.max(Math.floor(Number(req.query.limit) || HITS_PAGE), 1), 100);
  if (row?.status !== 'done') return res.json({ offset, saved: 0, rows: [] });
  res.json({ offset, saved: row.saved || 0, rows: hitsOf(row, offset, limit) });
});

// 月亮树只收 jpg / png / webp / gif / bmp：按文件头判断，不信 Content-Type
function sniff(b) {
  const head = (s, e) => b.subarray(s, e).toString('latin1');
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return ['image/jpeg', 'jpg'];
  if (head(0, 8) === '\x89PNG\r\n\x1a\n') return ['image/png', 'png'];
  if (head(0, 4) === 'GIF8') return ['image/gif', 'gif'];
  if (head(0, 4) === 'RIFF' && head(8, 12) === 'WEBP') return ['image/webp', 'webp'];
  if (head(0, 2) === 'BM') return ['image/bmp', 'bmp'];
  return null;
}

async function downloadImage(url) {
  const fail = (msg) => Object.assign(new Error(msg), { status: 400 });
  if (!/^https?:\/\//i.test(url)) throw fail('主图地址不是网址，不能检测');
  let r;
  try {
    r = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000, maxContentLength: MAX_IMAGE_BYTES, maxRedirects: 5 });
  } catch (e) {
    throw fail(`主图下载失败：${e.response ? `HTTP ${e.response.status}` : e.message}`);
  }
  const buffer = Buffer.from(r.data);
  const type = sniff(buffer);
  if (!type) throw fail('主图格式月亮树不支持（只支持 jpg / png / webp / gif / bmp）');
  return { buffer, mime: type[0], ext: type[1] };
}

// 新任务替换这个商品之前的检测和结果
const startCheck = db.transaction(({ source, country, code }, imageUrl, countries, patentId, userId) => {
  const t = now();
  Q_CLEAR_HITS.run(source, country, code);
  db.prepare(`INSERT INTO patent_checks (source, country, code, image_url, countries, patent_id, status, created_by, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
              ON CONFLICT(source, country, code) DO UPDATE SET image_url = excluded.image_url, countries = excluded.countries,
                patent_id = excluded.patent_id, status = 'pending', total = NULL, top_score = NULL, saved = NULL, error = NULL,
                created_by = excluded.created_by, created_at = excluded.created_at, polled_at = NULL, updated_at = excluded.updated_at`)
    .run(source, country, code, imageUrl, countries, patentId, userId, t, t);
});

// 发起检测（扣月亮树 200 积分）：检测过的要带 force 才重新检测；正在提交 / 分析中的不重复提交
const submitting = new Set();
router.post('/check', adminRequired, async (req, res) => {
  const tg = target(req.body);
  if (!tg) return res.status(400).json({ error: '参数错误' });
  const { country, code } = tg;
  if (!moon.hasApi()) return res.status(400).json({ error: '还没配置月亮树 API Key（系统设置 → 外观专利检测）' });
  const countries = moon.COUNTRY_CODES[country];
  if (!countries) return res.status(400).json({ error: `${country} 暂不支持专利检测` });
  const existing = Q_GET.get(tg.source, country, code);
  if (existing?.status === 'pending' && Date.now() - Date.parse(existing.created_at) < STALE_PENDING_MS) {
    return res.status(409).json({ error: '这个商品正在检测中，请稍后查看结果' });
  }
  if (existing?.status === 'done' && req.body?.force !== true) {
    return res.status(409).json({ error: '这个商品已经检测过，要重新检测请点「重新检测」' });
  }
  const item = SOURCES[tg.source].find(country, code);
  if (!item) return res.status(404).json({ error: '商品不存在' });
  const imageUrl = item.images[0];
  if (!imageUrl) return res.status(400).json({ error: '这个商品没有主图，不能检测' });

  const key = `${tg.source}|${country}|${code}`;
  if (submitting.has(key)) return res.status(409).json({ error: '正在提交，请稍后' });
  submitting.add(key);
  try {
    const img = await downloadImage(imageUrl);
    const patentId = await moon.submit({ ...img, filename: `${code}.${img.ext}`, countries, name: `${code} ${item.name || ''}`.trim() });
    startCheck.immediate(tg, imageUrl, countries, patentId, req.user.id);
    res.json({ check: view(Q_GET.get(tg.source, country, code), true) });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message });
  } finally {
    submitting.delete(key);
  }
});

// ---------------- 系统设置：月亮树 API Key（只写不读，只返回末 4 位）----------------
const settingsPerm = permRequired('settings');
const publicConfig = () => {
  const c = moon.config();
  return { has_key: !!c.key, key_tail: c.key ? c.key.slice(-4) : '', base_url: c.base, default_base_url: moon.DEFAULT_BASE, checks: Q_COUNT.get() };
};

router.get('/admin/config', settingsPerm, (req, res) => res.json(publicConfig()));

router.put('/admin/config', settingsPerm, (req, res) => {
  const { key, clear_key, base_url } = req.body || {};
  if (base_url !== undefined) {
    const b = String(base_url || '').trim();
    if (b && !/^https:\/\/[^\s/]+/i.test(b)) return res.status(400).json({ error: 'API 地址要以 https:// 开头' });
    moon.setSetting('moon_base_url', b);
  }
  if (typeof key === 'string' && key.trim()) moon.setSetting('moon_api_key', key.trim());
  if (clear_key === true) moon.setSetting('moon_api_key', '');
  res.json({ ok: true, ...publicConfig() });
});

// 测试连接：查积分余额（免费）
router.post('/admin/test', settingsPerm, async (req, res) => {
  if (!moon.hasApi()) return res.status(400).json({ ok: false, error: '请先填写 API Key' });
  try {
    const q = await moon.quota();
    res.json({ ok: true, balance: q.balance ?? null, today: q.today || null });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

module.exports = router;
