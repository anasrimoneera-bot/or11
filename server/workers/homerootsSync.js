// DropHR（HomeRoots）产品同步子进程：① 翻产品列表存资料 ② 逐个查价格库存（库存比上次少的记入爆款分析）。
// 由 server/homeroots.js 的 startSync 用 child_process.fork 启动：
//   收到 { type:'start' }；回发 { type:'progress', phase, done, total } / { type:'done', result } / { type:'error', error }
const db = require('../db');
const hr = require('../homeroots');

// 同时发 CONCURRENCY 个请求，所有请求开始之间至少隔 MIN_GAP_MS（最多约 1000/MIN_GAP_MS 次/秒）。
// HomeRoots 返回 429 / 503（限速）时全部暂停一会儿，并发数减半（最少 1）；之后每 5 分钟没再限速就加回 1 个。
const CONCURRENCY = Math.max(1, Number(process.env.HOMEROOTS_CONCURRENCY) || 6);
const MIN_GAP_MS = Number(process.env.HOMEROOTS_MIN_INTERVAL_MS) || 150;
const MAX_PAGES = 5000; // 一个分类最多翻这么多页（每页 50）
process.on('disconnect', () => process.exit(1));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const send = (m) => { if (process.send) process.send(m); };

const RECOVER_MS = 5 * 60 * 1000;
let limit = CONCURRENCY, active = 0, nextAt = 0, pausedUntil = 0, calmSince = 0;
const waiting = [];
async function acquire() {
  if (limit < CONCURRENCY && Date.now() - calmSince > RECOVER_MS) {
    limit++;
    calmSince = Date.now();
    const w = waiting.shift(); if (w) w();
  }
  while (active >= limit) await new Promise(r => waiting.push(r));
  active++;
  for (;;) {
    const at = Math.max(nextAt, pausedUntil);
    const now = Date.now();
    if (at <= now) { nextAt = now + MIN_GAP_MS; return; }
    await sleep(at - now);
  }
}
function release() { active--; const w = waiting.shift(); if (w) w(); }
function throttled(ms) {
  pausedUntil = Math.max(pausedUntil, Date.now() + ms);
  calmSince = Date.now() + ms;
  if (limit > 1) { limit = Math.max(1, Math.floor(limit / 2)); console.warn(`[homeroots-sync] HomeRoots 限速，暂停 ${Math.round(ms / 1000)}s，并发降到 ${limit}`); }
}

// 超时 / 限速 / 临时故障：等一会儿再试（10s、20s、40s，之后 60s，最多 8 次）；别的错误直接抛
const RETRY_BASE_MS = Number(process.env.HOMEROOTS_RETRY_BASE_MS) || 10000;
async function paced(fn) {
  for (let i = 0; ; i++) {
    await acquire();
    let err;
    try { return await fn(); } catch (e) { err = e; } finally { release(); }
    if (!err.retryable || i >= 8) throw err;
    const wait = Math.min(RETRY_BASE_MS * 2 ** i, RETRY_BASE_MS * 6);
    if (err.status === 429 || err.status === 503) throttled(wait); else await sleep(wait);
  }
}

// 用 CONCURRENCY 个并行任务处理 items；任何一个抛错就不再领新任务，等手上的做完后把错误抛出
async function pool(items, fn) {
  let next = 0, failure = null;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (!failure && next < items.length) {
      const i = next++;
      try { await fn(items[i], i); } catch (e) { failure = failure || e; }
    }
  }));
  if (failure) throw failure;
}
// Token 不对 / 没权限：后面每个请求都会一样失败，整轮停下
const isAuthError = (e) => e.status === 401 || e.status === 403;

const json = (v) => (v == null ? null : JSON.stringify(v));
const upsertContent = db.prepare(`
  INSERT INTO homeroots_products (ocid, sku, barcode, title, description, bullets, images, attributes, specs, category_id, list_seen_at)
  VALUES (@ocid, @sku, @barcode, @title, @description, @bullets, @images, @attributes, @specs, @category_id, @seen)
  ON CONFLICT(ocid) DO UPDATE SET barcode = excluded.barcode, title = excluded.title, description = excluded.description,
    bullets = excluded.bullets, images = excluded.images, attributes = excluded.attributes, specs = excluded.specs,
    category_id = excluded.category_id, list_seen_at = excluded.list_seen_at
`);
const updInventory = db.prepare(`
  UPDATE homeroots_products SET price = ?, sales_price = ?, sales_start = ?, sales_end = ?, shipping_cost = ?,
    stock = ?, eta = ?, leadtime = ?, inventory_at = ? WHERE ocid = ?
`);
const addDrop = db.prepare(`INSERT INTO stock_drops (source, country, code, day, qty) VALUES ('drophr', ?, ?, ?, ?)
  ON CONFLICT(source, country, code, day) DO UPDATE SET qty = stock_drops.qty + excluded.qty`);
const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));

// 要翻的 分类 × 等级：没填分类 = HomeRoots 分类树里全部最底层分类；没填等级 = 全部 6 个等级
// 分类树整表替换存下来（产品页的分类导航用名字和上下级）；拿不到分类树时，填了分类 ID 照样能同步
const saveCategories = db.transaction((cats) => {
  db.prepare('DELETE FROM homeroots_categories').run();
  const ins = db.prepare('INSERT OR REPLACE INTO homeroots_categories (c_id, name, parent, level, active) VALUES (?, ?, ?, ?, ?)');
  for (const c of cats) ins.run(c.id, c.name, c.parent, c.level, c.active);
});

async function listCombos() {
  const { categoryIds, statuses } = hr.config();
  let tree = null;
  try { tree = await paced(() => hr.categoryTree()); } catch (e) {
    if (isAuthError(e) || !categoryIds.length) {
      if (isAuthError(e)) throw e;
      throw new Error(`取不到 HomeRoots 分类列表（${e.message}），请在系统设置里填要同步的分类 ID`);
    }
  }
  const all = tree ? hr.flattenCategories(tree) : [];
  if (all.length) saveCategories.immediate(all);
  let cats = categoryIds;
  if (!cats.length) {
    cats = hr.leafCategories(tree).map(c => String(c.id));
    if (!cats.length) throw new Error('HomeRoots 分类列表是空的，请在系统设置里填要同步的分类 ID');
  }
  const combos = [];
  for (const category_id of cats) {
    for (const status of statuses.length ? statuses : hr.STATUSES) combos.push({ category_id, status });
  }
  return combos;
}

// 一组（分类 × 等级）重试后还失败就跳过、记下来，接着翻下一组；全部失败或 Token 不对才整轮失败
async function syncList(now) {
  const combos = await listCombos();
  let seen = 0, finished = 0, failed = 0, lastError = null;
  const progress = () => send({ type: 'progress', phase: 'list', done: seen, total: null, combo: finished, combos: combos.length });
  // 几组同时翻（每组内部按页顺序翻）
  await pool(combos, async (c) => {
    try {
      await syncCombo(c, now, () => { seen++; });
    } catch (e) {
      if (isAuthError(e)) throw e;
      failed++;
      lastError = e;
      if (failed <= 5) console.warn(`[homeroots-sync] 分类 ${c.category_id} / ${c.status} 跳过：${e.message}`);
    }
    finished++;
    progress();
  });
  if (failed && failed === combos.length) throw lastError;
  return { seen, complete: !failed, failed, combos: combos.length };
}

// 翻完一组的全部页，返回存了几个产品；MAX_PAGES 还没翻完算失败（不能当拉全了去清 0）
async function syncCombo(c, now, onProduct) {
  let seen = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await paced(() => hr.listProducts({ page, category_id: c.category_id, status: c.status }));
    const items = Array.isArray(data?.data) ? data.data : [];
    db.transaction(() => {
      for (const p of items) {
        if (!Number.isInteger(Number(p.ocid))) continue;
        upsertContent.run({
          ocid: Number(p.ocid), sku: hr.skuOf(p.ocid), barcode: p.barcode || null, title: p.title || null,
          description: p.description || null, bullets: json(p.bullets), images: json(p.images), attributes: json(p.attributes),
          specs: json({ dimensions: p.product_dimensions || null, weight: p.product_weight || null, shipping: p.shipping || null }),
          category_id: Number(c.category_id) || null, seen: now,
        });
        seen++;
        onProduct();
      }
    })();
    if (!items.length || page >= (Number(data?.meta?.last_page) || page)) return seen;
  }
  throw new Error(`超过 ${MAX_PAGES} 页还没翻完`);
}

async function syncInventory(now) {
  const day = now.slice(0, 10);
  // 这次列表里有的产品，最久没查过价格库存的先查
  const ocids = db.prepare('SELECT ocid FROM homeroots_products WHERE list_seen_at = ? ORDER BY inventory_at IS NOT NULL, inventory_at')
    .all(now).map(r => r.ocid);
  let done = 0, failed = 0, streak = 0;
  await pool(ocids, async (ocid) => {
    try {
      const d = (await paced(() => hr.inventoryInfo(ocid)))?.data || {};
      const stock = Math.max(0, Math.round(num(d.qty_in_stock) ?? 0));
      const old = db.prepare('SELECT stock, inventory_at FROM homeroots_products WHERE ocid = ?').get(ocid);
      db.transaction(() => {
        if (old?.inventory_at && old.stock > stock) addDrop.run(hr.COUNTRY, hr.skuOf(ocid), day, old.stock - stock);
        updInventory.run(num(d.price), num(d.sales_price), d.sales_start || null, d.sales_end || null, num(d.shipping_cost),
          stock, d.eta || null, num(d.leadtime), new Date().toISOString(), ocid);
      })();
      streak = 0;
    } catch (e) {
      // Token 不对，或连续 20 个都失败（接口挂了）：停下，不再逐个重试几万次
      if (isAuthError(e) || ++streak >= 20) throw new Error(`价格库存获取中断（已查 ${done - failed} 个）：${e.message}`);
      failed++;
      if (failed <= 3) console.warn(`[homeroots-sync] ocid ${ocid} 价格库存获取失败：${e.message}`);
    }
    if (++done % 20 === 0 || done === ocids.length) send({ type: 'progress', phase: 'inventory', done, total: ocids.length });
  });
  return { checked: done - failed, failed };
}

async function run() {
  const now = new Date().toISOString();
  try {
    const list = await syncList(now);
    const inv = await syncInventory(now);
    // 拉全了列表：这次和上一次都没出现的产品库存清 0（供应商下架），不记入爆款分析
    let zeroed = 0;
    const prev = hr.config().lastListAt;
    if (list.complete && prev) {
      zeroed = db.prepare('UPDATE homeroots_products SET stock = 0 WHERE stock <> 0 AND (list_seen_at IS NULL OR list_seen_at < ?)').run(prev).changes;
    }
    if (list.complete) hr.setSetting('homeroots_last_list_at', now);
    db.prepare("DELETE FROM stock_drops WHERE source = 'drophr' AND day < date('now', '-30 day')").run();
    send({ type: 'done', result: { products: list.seen, list_failed: list.failed, combos: list.combos, ...inv, zeroed, complete: list.complete } });
    process.exit(0);
  } catch (e) {
    send({ type: 'error', error: String(e.message || e) });
    process.exit(1);
  }
}

process.on('message', (m) => { if (m && m.type === 'start') run(); });
