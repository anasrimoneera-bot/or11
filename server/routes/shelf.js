const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { fork } = require('child_process');
const db = require('../db');
const { authRequired } = require('../middleware/auth');
const { buildScope, Q_HAS_MASTER } = require('../catalogScope');
const { resolveCountry } = require('./catalog');
const { shelfOwner } = require('../shelfOwner');

// ERP 选品 → AI 工具「一键上架更新（ERP选品）」。
//  · 用户在产品展示勾选 SKU / 整个分类 → 生成选品码（只存 SKU 编号，不含价格/成本）
//  · AI 工具凭选品码拉 SKU 清单、回报进度（/pick/:code）
//  · AI 工具下载商品报告后回传该店铺已上架 SKU（/listed，凭店铺同步码或选品码）
const router = express.Router();

const MAX_SKUS = 50000;                // 一个选品码最多多少 SKU
const PICK_TTL_DAYS = 7;               // 选品码有效期：最后一次使用后 7 天
const MAX_LISTED = 600000;             // 一次回传的已上架 SKU 上限
const PICK_COUNTRIES = ['美国', '德国', '英国']; // 只在这几个国家上架，其它国家不能生成选品码
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 0/O/1/I 免看错

const randCode = (n) => Array.from(crypto.randomBytes(n), b => ALPHABET[b % ALPHABET.length]).join('');
const normCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const fmtCode = (c) => `${c.slice(0, 5)}-${c.slice(5)}`;
const expiry = () => new Date(Date.now() + PICK_TTL_DAYS * 86400000).toISOString();
const now = () => new Date().toISOString();

const Q_PICK = db.prepare('SELECT * FROM shelf_selections WHERE pick_code = ?');
const livePick = (code) => {
  const r = Q_PICK.get(normCode(code));
  return r && (!r.expires_at || r.expires_at > now()) ? r : null;
};

// ---------------- 登录用户 ----------------

// 店铺同步码：没有就生成一个（代 BOSS 选品的管理员用 BOSS 的店铺数据，不需要自己的同步码）
router.get('/sync-key', authRequired, (req, res) => {
  const { proxyFor } = shelfOwner(req.user);
  if (proxyFor) return res.json({ key: null, proxy_for: proxyFor });
  let key = db.prepare('SELECT shelf_sync_key FROM users WHERE id = ?').get(req.user.id)?.shelf_sync_key;
  if (!key) {
    key = `SK-${randCode(20)}`;
    db.prepare('UPDATE users SET shelf_sync_key = ? WHERE id = ?').run(key, req.user.id);
  }
  res.json({ key });
});

// 重置同步码（旧码立即失效；已回传的数据保留）
router.post('/sync-key/reset', authRequired, (req, res) => {
  const key = `SK-${randCode(20)}`;
  db.prepare('UPDATE users SET shelf_sync_key = ? WHERE id = ?').run(key, req.user.id);
  res.json({ key });
});

// 高端实木家具（source = 'solidwood'）：从它自己的产品表选，只要有图片的（没主图上不了架）。
// 返回与 buildScope 相同形状的 { key, from, fromArgs }，下面的勾选 / 随机共用。
function solidwoodScope(country, f) {
  let from = 'FROM solidwood_products p JOIN solidwood_images i ON i.sku = p.sku WHERE p.country = ?';
  const fromArgs = [country];
  if (f.inStock) from += ' AND p.stock > 0';
  if (f.q) {
    from += ' AND (instr(lower(p.sku), lower(?)) > 0 OR instr(lower(p.title), lower(?)) > 0)';
    fromArgs.push(f.q, f.q);
  }
  return { key: 'p.sku', from, fromArgs };
}

// 勾选的 DropLJ 商品带上同组父子体：同一 F-SKU 的全部子体（只收本国家可售范围里的）。只有上传了总表的国家有 F-SKU。
// 返回 { codes（原来的 + 补上的）, added（补上了几个）}
function withFamilies(country, codes) {
  if (!codes.length || !Q_HAS_MASTER.get(country)) return { codes, added: 0 };
  const inList = (n) => Array(n).fill('?').join(',');
  const fams = new Set();
  for (let i = 0; i < codes.length; i += 500) {
    const chunk = codes.slice(i, i + 500);
    db.prepare(`SELECT DISTINCT family FROM country_master_skus WHERE country = ? AND family IS NOT NULL AND sku IN (${inList(chunk.length)})`)
      .all(country, ...chunk).forEach(r => fams.add(r.family));
  }
  const out = new Set(codes);
  const sc = buildScope(country, {});
  const list = [...fams];
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    db.prepare(`SELECT ${sc.key} AS code ${sc.from} AND m.family IN (${inList(chunk.length)})`)
      .all(...sc.fromArgs, ...chunk).forEach(r => out.add(String(r.code)));
  }
  return { codes: [...out], added: out.size - codes.length };
}

// 生成选品码：skus = 手动勾选的 SKU（默认带上同组父子体，with_family: false 不带）；filters = 「选中整个分类」的筛选条件（服务端展开）
router.post('/selections', authRequired, (req, res) => {
  const country = resolveCountry(req.body?.country);
  if (!country) return res.status(400).json({ error: '请选择国家' });
  if (!PICK_COUNTRIES.includes(country)) return res.status(400).json({ error: `选品码只支持 ${PICK_COUNTRIES.join(' / ')}` });
  const owner = shelfOwner(req.user).id;
  const scope = req.body?.source === 'solidwood' ? solidwoodScope : buildScope;
  const set = new Set();
  const manual = Array.isArray(req.body?.skus) ? req.body.skus.map(s => String(s).trim()).filter(Boolean) : [];
  if (manual.length > MAX_SKUS) return res.status(400).json({ error: `一次最多 ${MAX_SKUS} 个 SKU` });

  // 手动勾选的：只收本国家可售范围里的（与产品展示一致）
  let familyAdded = 0;
  if (manual.length) {
    const sc = scope(country, {});
    const picked = new Set();
    for (let i = 0; i < manual.length; i += 500) {
      const chunk = manual.slice(i, i + 500);
      db.prepare(`SELECT ${sc.key} AS code ${sc.from} AND ${sc.key} IN (${chunk.map(() => '?').join(',')})`)
        .all(...sc.fromArgs, ...chunk).forEach(r => picked.add(String(r.code)));
    }
    let codes = [...picked];
    if (req.body?.source !== 'solidwood' && req.body?.with_family !== false) ({ codes, added: familyAdded } = withFamilies(country, codes));
    codes.forEach(c => set.add(c));
    if (set.size > MAX_SKUS) return res.status(400).json({ error: `带上同组父子体后超过 ${MAX_SKUS} 个 SKU，请少选一些` });
  }
  const filters = Array.isArray(req.body?.filters) ? req.body.filters.slice(0, 50) : [];
  for (const f of filters) {
    const store = String(f.store || '').trim();
    const sc = scope(country, {
      q: String(f.q || '').trim(),
      category: f.category === undefined || f.category === null ? null : String(f.category),
      inStock: !!f.in_stock, userId: owner, store, unlisted: !!store && !!f.unlisted,
    });
    // random = 从这个范围里随机抽 N 个（每次生成选品码重新抽）；否则整个范围。LIMIT 防止整国几十万行一次读进来
    const random = Math.floor(Number(f.random) || 0);
    if (random < 0 || random > MAX_SKUS) return res.status(400).json({ error: `随机数量要在 1 ~ ${MAX_SKUS} 之间` });
    // by_family（产品展示按父子合并时）：随机抽 N 个产品，同一 F-SKU 的子体算一个，抽中的带上它在范围内的全部子体
    const byFamily = random > 0 && !!f.by_family && !!sc.family;
    const sql = byFamily
      ? `SELECT ${sc.key} AS code ${sc.from} AND ${sc.family.key} IN (
           SELECT k FROM (SELECT DISTINCT ${sc.family.key} AS k ${sc.from}) ORDER BY RANDOM() LIMIT ?) LIMIT ?`
      : random
        ? `SELECT ${sc.key} AS code ${sc.from} ORDER BY RANDOM() LIMIT ?`
        : `SELECT ${sc.key} AS code ${sc.from} LIMIT ?`;
    const params = byFamily ? [...sc.fromArgs, ...sc.fromArgs, random, MAX_SKUS + 1] : [...sc.fromArgs, random || MAX_SKUS + 1];
    for (const r of db.prepare(sql).all(...params)) {
      set.add(String(r.code));
      if (set.size > MAX_SKUS) return res.status(400).json({ error: `选中的 SKU 超过 ${MAX_SKUS} 个，请分几次生成选品码` });
    }
  }
  if (!set.size) return res.status(400).json({ error: '没有选中任何可售 SKU' });
  res.json({ ...saveSelection(owner, req.user.id, country, req.body?.name, [...set]), family_added: familyAdded });
});

function saveSelection(owner, createdBy, country, rawName, skus) {
  let code;
  do { code = randCode(10); } while (Q_PICK.get(code));
  const name = String(rawName || '').trim().slice(0, 60) || null;
  db.prepare(`INSERT INTO shelf_selections (user_id, created_by, country, pick_code, name, skus, sku_count, status, created_at, updated_at, expires_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
    .run(owner, createdBy, country, code, name, JSON.stringify(skus), skus.length, now(), now(), expiry());
  return { pick_code: fmtCode(code), sku_count: skus.length, country, expires_at: expiry() };
}

// 爆款分析 → 给所选店铺各生成一个选品码：每个店铺只放这些爆款里该店铺还没上架的。
// skus = 勾选的爆款；all = 当前天数排名里的全部爆款。DropLJ 默认带上同组父子体（with_family: false 不带）。
// DropHR 暂不接入 AI 工具，不能生成。
router.post('/bestseller-selections', authRequired, (req, res) => {
  const catalog = require('./catalog');
  const source = req.body?.source === 'drophw' ? 'drophw' : req.body?.source === 'droplj' ? 'droplj' : null;
  if (!source) return res.status(400).json({ error: '这个来源暂不能生成选品码' });
  const country = resolveCountry(req.body?.country);
  if (!PICK_COUNTRIES.includes(country)) return res.status(400).json({ error: `选品码只支持 ${PICK_COUNTRIES.join(' / ')}` });
  const days = catalog.BEST_WINDOWS.includes(Number(req.body?.days)) ? Number(req.body.days) : 7;
  const stores = [...new Set((Array.isArray(req.body?.stores) ? req.body.stores : []).map(s => String(s).trim()).filter(Boolean))].slice(0, 20);
  if (!stores.length) return res.status(400).json({ error: '请选择要生成选品码的店铺' });

  // 只收排名里的 SKU（DropLJ 排名本来就只含可售范围；DropHW 另外要有主图，同产品页随机选品）。
  // 筛选（至少减少几件 / 排除库存为 0）和页面上一样，all: true = 符合筛选的全部爆款
  const ranked = catalog.rankedFor(source, country, days, catalog.bestFilters(req.body)).map(r => r.code);
  const wanted = req.body?.all === true ? null : new Set((Array.isArray(req.body?.skus) ? req.body.skus : []).map(s => String(s).trim()));
  let candidates = wanted ? ranked.filter(c => wanted.has(c)) : ranked;
  if (source === 'drophw' && candidates.length) {
    const withImg = new Set();
    for (let i = 0; i < candidates.length; i += 500) {
      const chunk = candidates.slice(i, i + 500);
      db.prepare(`SELECT sku FROM solidwood_images WHERE sku IN (${chunk.map(() => '?').join(',')})`).all(...chunk).forEach(r => withImg.add(r.sku));
    }
    candidates = candidates.filter(c => withImg.has(c));
  }
  if (!candidates.length) return res.status(400).json({ error: '没有选中可上架的爆款' });
  let familyAdded = 0;
  if (source === 'droplj' && req.body?.with_family !== false) ({ codes: candidates, added: familyAdded } = withFamilies(country, candidates));

  const owner = shelfOwner(req.user).id;
  const listed = catalog.listedIn(owner, country, stores, candidates);
  const base = String(req.body?.name || '').trim().slice(0, 40) || `爆款 近${days}天`;
  const results = stores.map((store) => {
    const skus = candidates.filter(c => !listed.get(store).has(c));
    if (!skus.length) return { store, skipped: '选中的爆款这个店铺都已上架' };
    if (skus.length > MAX_SKUS) return { store, skipped: `超过 ${MAX_SKUS} 个 SKU，请少选一些` };
    return { store, ...saveSelection(owner, req.user.id, country, `${base} · ${store}`, skus) };
  });
  res.json({ results, family_added: familyAdded });
});

// 我的选品码（最近 50 个）
router.get('/selections', authRequired, (req, res) => {
  const rows = db.prepare(`SELECT s.id, s.country, s.pick_code, s.name, s.sku_count, s.status, s.stats, s.last_shop, s.created_at, s.updated_at, s.expires_at,
                                  COALESCE(u.display_name, u.username) AS created_by_name
                           FROM shelf_selections s LEFT JOIN users u ON u.id = s.created_by
                           WHERE s.user_id = ? ORDER BY s.id DESC LIMIT 50`).all(shelfOwner(req.user).id);
  res.json({
    rows: rows.map(r => {
      let stats = null;
      try { stats = r.stats ? JSON.parse(r.stats) : null; } catch { stats = null; }
      return { ...r, pick_code: fmtCode(r.pick_code), stats, expired: !!r.expires_at && r.expires_at <= now() };
    }),
  });
});

router.delete('/selections/:id', authRequired, (req, res) => {
  const r = db.prepare('DELETE FROM shelf_selections WHERE id = ? AND user_id = ?').run(Number(req.params.id), shelfOwner(req.user).id);
  res.json({ ok: r.changes > 0 });
});

// ---------------- AI 工具（凭选品码 / 同步码，不用登录 ERP）----------------

// 拉选品：返回国家 + SKU 编号清单；首次拉取标记「已领取」，每次使用顺延有效期
router.get('/pick/:code', (req, res) => {
  const r = livePick(req.params.code);
  if (!r) return res.status(404).json({ error: '选品码不存在或已过期' });
  db.prepare(`UPDATE shelf_selections SET status = CASE WHEN status = 'pending' THEN 'claimed' ELSE status END,
              claimed_at = COALESCE(claimed_at, ?), expires_at = ? WHERE id = ?`).run(now(), expiry(), r.id);
  res.json({ pick_code: fmtCode(r.pick_code), country: r.country, name: r.name, sku_count: r.sku_count, skus: JSON.parse(r.skus) });
});

// AI 工具回报进度：status = running / done；stats = 各项计数（已在店铺 / 无库存 / 本轮处理 …）
const STATUSES = new Set(['claimed', 'running', 'done']);
router.post('/pick/:code/status', (req, res) => {
  const r = livePick(req.params.code);
  if (!r) return res.status(404).json({ error: '选品码不存在或已过期' });
  const status = String(req.body?.status || '');
  if (!STATUSES.has(status)) return res.status(400).json({ error: '状态无效' });
  const stats = req.body?.stats && typeof req.body.stats === 'object' ? JSON.stringify(req.body.stats).slice(0, 4000) : r.stats;
  const shop = String(req.body?.shop || '').trim().slice(0, 100) || r.last_shop;
  db.prepare('UPDATE shelf_selections SET status = ?, stats = ?, last_shop = ?, updated_at = ?, expires_at = ? WHERE id = ?')
    .run(status, stats, shop, now(), expiry(), r.id);
  res.json({ ok: true });
});

// 回传店铺已上架 SKU（整份替换）。X-Shelf-Key = 店铺同步码，或该用户一个有效的选品码
const importing = new Set();
router.post('/listed', (req, res) => {
  const key = String(req.get('x-shelf-key') || '').trim();
  let userId = null;
  if (key) {
    userId = db.prepare('SELECT id FROM users WHERE shelf_sync_key = ?').get(key)?.id
      || livePick(key)?.user_id || null;
  }
  if (!userId) return res.status(401).json({ error: '同步码 / 选品码无效' });
  const shop = String(req.body?.shop || '').trim().slice(0, 100);
  const country = resolveCountry(req.body?.country);
  const codes = req.body?.codes;
  if (!shop || !country || !Array.isArray(codes)) return res.status(400).json({ error: '参数错误' });
  if (codes.length > MAX_LISTED) return res.status(400).json({ error: `一次最多 ${MAX_LISTED} 个 SKU` });
  const clean = [...new Set(codes.map(c => String(c).trim()).filter(c => c && c.length <= 64))];
  const reportName = String(req.body?.report_name || '').slice(0, 200);

  // 同一份报告重复回传（AI 工具 24 小时内复用报告）→ 不重写
  const meta = db.prepare('SELECT report_name, sku_count FROM store_listed_meta WHERE user_id = ? AND shop = ? AND country = ?').get(userId, shop, country);
  if (meta && reportName && meta.report_name === reportName && meta.sku_count === clean.length) {
    return res.json({ ok: true, skipped: true, sku_count: clean.length });
  }
  const lock = `${userId}|${shop}|${country}`;
  if (importing.has(lock)) return res.status(409).json({ error: '该店铺正在更新，请稍后' });
  importing.add(lock);
  // 几十万行写入放子进程，不卡主进程
  const child = fork(path.join(__dirname, '..', 'workers', 'listedImport.js'));
  let answered = false;
  const finish = (status, body) => {
    if (answered) return;
    answered = true; importing.delete(lock);
    res.status(status).json(body);
  };
  child.on('message', (m) => {
    if (m.type === 'done') finish(200, { ok: true, sku_count: m.count });
    else if (m.type === 'error') finish(500, { error: m.error });
  });
  child.on('exit', () => finish(500, { error: '更新失败' }));
  child.send({ userId, shop, country, reportName, codes: clean });
});

// AI 工具登记店铺名单（凭店铺同步码），整份替换。
// 产品展示的「店铺上架状态」下拉据此列出全部店铺，没回传过数据的显示「暂无数据」。
router.post('/stores', (req, res) => {
  const key = String(req.get('x-shelf-key') || '').trim();
  const userId = key ? db.prepare('SELECT id FROM users WHERE shelf_sync_key = ?').get(key)?.id : null;
  if (!userId) return res.status(401).json({ error: '同步码无效' });
  const shops = req.body?.shops;
  if (!Array.isArray(shops) || shops.length > 500) return res.status(400).json({ error: '参数错误' });
  const clean = [...new Set(shops.map(s => String(s).trim().slice(0, 100)).filter(Boolean))];
  const t = now();
  db.transaction(() => {
    db.prepare('DELETE FROM shelf_stores WHERE user_id = ?').run(userId);
    const ins = db.prepare('INSERT INTO shelf_stores (user_id, shop, updated_at) VALUES (?, ?, ?)');
    clean.forEach(s => ins.run(userId, s, t));
  })();
  res.json({ ok: true, count: clean.length });
});

module.exports = router;
