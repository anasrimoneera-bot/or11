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
// 一次同步最多翻列表 / 查价格库存多久，没做完的下一次接着做（每次同步都能结束，订单状态也按时同步）
const LIST_MAX_MS = Number(process.env.HOMEROOTS_LIST_MAX_MS) || 3600 * 1000;
const INVENTORY_MAX_MS = Number(process.env.HOMEROOTS_INVENTORY_MAX_MS) || 2 * 3600 * 1000;
// 一轮列表翻完后隔多久才翻下一轮（期间每次同步只查价格库存）
const LIST_REFRESH_MS = (Number(process.env.HOMEROOTS_LIST_REFRESH_HOURS) || 24) * 3600 * 1000;
const MAX_COMBO_FAILS = 3; // 同一轮里一组失败这么多次就先放弃（这一轮不算完整，不清 0）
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

// 用 CONCURRENCY 个并行任务处理 items；任何一个抛错就不再领新任务，等手上的做完后把错误抛出。
// stop() 返回 true（到了这次同步的时间上限）也不再领新任务；返回实际领了几个
async function pool(items, fn, stop = () => false) {
  let next = 0, failure = null;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (!failure && next < items.length && !stop()) {
      const i = next++;
      try { await fn(items[i], i); } catch (e) { failure = failure || e; }
    }
  }));
  if (failure) throw failure;
  return next;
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
    stock = ?, eta = ?, leadtime = ?, inventory_at = ?, inventory_missing = 0 WHERE ocid = ?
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

const Q_PROGRESS = db.prepare('SELECT category_id, status, cycle, next_page, products, done_at, fails FROM homeroots_list_progress');
const saveProgress = db.prepare(`INSERT INTO homeroots_list_progress (category_id, status, cycle, next_page, products, done_at, fails)
  VALUES (@category_id, @status, @cycle, @next_page, @products, @done_at, @fails)
  ON CONFLICT(category_id, status) DO UPDATE SET cycle = excluded.cycle, next_page = excluded.next_page,
    products = excluded.products, done_at = excluded.done_at, fails = excluded.fails`);
const comboKey = (c) => `${c.category_id}|${c.status}`;

// 产品列表：一轮 = 全部 分类 × 等级 各翻一遍，可以跨好几次同步——每翻完一页记下进度，中断 / 到时间后下次接着翻。
// 上一轮结束不到 LIST_REFRESH_MS 不开新一轮，只翻从没翻过的组（比如刚加的分类）。
// 一组重试后还失败就先跳过，下次再试（同一轮失败 MAX_COMBO_FAILS 次放弃）；Token 不对整次失败
async function syncList(started) {
  const cfg = hr.config();
  const combos = await listCombos();
  const rows = new Map(Q_PROGRESS.all().map(r => [comboKey(r), r]));
  let cycle = cfg.listCycle;
  const newOnly = !cycle && !!cfg.listDoneAt && Date.now() - Date.parse(cfg.listDoneAt) < LIST_REFRESH_MS;
  if (!cycle && !newOnly) { cycle = started; hr.setSetting('homeroots_list_cycle', cycle); }
  // 只翻新组时算进上一轮完整列表（list_seen_at 用那一轮的开始时间）
  const mark = newOnly ? (cfg.lastListAt || started) : cycle;
  const todo = [];
  for (const c of combos) {
    const r = rows.get(comboKey(c));
    const mine = r && r.cycle === mark;
    const settled = r && (r.done_at || r.fails >= MAX_COMBO_FAILS);
    if (newOnly ? settled : mine && settled) continue;
    todo.push({ ...c, page: mine ? r.next_page : 1, products: mine ? r.products : 0, fails: mine ? r.fails : 0 });
  }
  const before = combos.length - todo.length;
  if (newOnly && !todo.length) return { skipped: true, combos: combos.length, listDoneAt: cfg.listDoneAt };

  const deadline = Date.now() + LIST_MAX_MS;
  let seen = 0, finished = 0, failed = 0, lastError = null;
  const progress = () => send({ type: 'progress', phase: 'list', done: seen, total: null, combo: before + finished, combos: combos.length });
  progress();
  // 几组同时翻（每组内部按页顺序翻）
  await pool(todo, async (c) => {
    try {
      if (await syncCombo(c, mark, deadline, () => { seen++; })) finished++;
    } catch (e) {
      if (isAuthError(e)) throw e;
      failed++;
      lastError = e;
      saveProgress.run({ category_id: c.category_id, status: c.status, cycle: mark, next_page: c.page, products: c.products, done_at: null, fails: c.fails + 1 });
      if (failed <= 5) console.warn(`[homeroots-sync] 分类 ${c.category_id} / ${c.status} 这次跳过：${e.message}`);
    }
    progress();
  }, () => Date.now() > deadline);
  // 这一轮的组都翻完了（或放弃了）：这一轮结束；全部翻完才算完整列表。
  // 列表翻失败不影响接着查价格库存（失败的组下次再翻）
  const latest = new Map(Q_PROGRESS.all().map(r => [comboKey(r), r]));
  const state = combos.map(c => latest.get(comboKey(c))).map(r => (r && r.cycle === mark ? (r.done_at ? 'done' : r.fails >= MAX_COMBO_FAILS ? 'gave_up' : 'open') : 'open'));
  const done = state.filter(s => s === 'done').length;
  const gaveUp = state.filter(s => s === 'gave_up').length;
  return {
    seen, failed, combos: combos.length, done, gaveUp, newOnly, cycle: mark, error: lastError?.message || null,
    closed: !newOnly && done + gaveUp === combos.length, complete: !newOnly && done === combos.length,
  };
}

// 从 c.page 接着翻一组，每页的产品和进度在同一个事务里存。翻完返回 true；到了时间上限返回 false（下次从下一页接着翻）。
// MAX_PAGES 还没翻完算失败（不能当拉全了去清 0）
async function syncCombo(c, mark, deadline, onProduct) {
  let products = c.products;
  for (let page = c.page; page <= MAX_PAGES; page++) {
    if (Date.now() > deadline) return false;
    const data = await paced(() => hr.listProducts({ page, category_id: c.category_id, status: c.status }));
    const items = Array.isArray(data?.data) ? data.data : [];
    const last = !items.length || page >= (Number(data?.meta?.last_page) || page);
    db.transaction(() => {
      for (const p of items) {
        if (!Number.isInteger(Number(p.ocid))) continue;
        upsertContent.run({
          ocid: Number(p.ocid), sku: hr.skuOf(p.ocid), barcode: p.barcode || null, title: p.title || null,
          description: p.description || null, bullets: json(p.bullets), images: json(p.images), attributes: json(p.attributes),
          specs: json({ dimensions: p.product_dimensions || null, weight: p.product_weight || null, shipping: p.shipping || null }),
          category_id: Number(c.category_id) || null, seen: mark,
        });
        products++;
        onProduct();
      }
      saveProgress.run({ category_id: c.category_id, status: c.status, cycle: mark, next_page: page + 1, products,
        done_at: last ? new Date().toISOString() : null, fails: c.fails });
    }).immediate();
    if (last) return true;
  }
  throw new Error(`超过 ${MAX_PAGES} 页还没翻完`);
}

// HomeRoots 对查不到的产品返回 404：记成缺货、查过（排到队尾），不算失败，也不记入爆款分析
const markMissing = db.prepare('UPDATE homeroots_products SET stock = 0, eta = NULL, inventory_at = ?, inventory_missing = 1 WHERE ocid = ?');
const Q_PROBES = db.prepare(`SELECT ocid FROM homeroots_products WHERE price IS NOT NULL AND inventory_at IS NOT NULL AND inventory_missing = 0
  ORDER BY inventory_at DESC LIMIT 3`);

// 先拿上次查到过价格的几个产品试一下：都 404 说明是接口出了问题（不是个别产品查不到），停下，别把全部产品记成缺货
async function probeInventory() {
  const probes = Q_PROBES.all();
  let lastError = null;
  for (const { ocid } of probes) {
    try { await paced(() => hr.inventoryInfo(ocid)); return; } catch (e) {
      if (e.status !== 404) return;
      lastError = e;
    }
  }
  if (lastError) throw new Error(`价格库存接口对上次能查到的产品也返回 404，请检查 HomeRoots 接口地址 / 权限：${lastError.message}`);
}

// 列表里还在的产品（上一轮完整列表或正在翻的这一轮里出现过；还没完整翻完过就查全部），最久没查过的先查
async function syncInventory(day) {
  await probeInventory();
  const since = hr.config().lastListAt;
  const order = 'ORDER BY inventory_at IS NOT NULL, inventory_at';
  const ocids = (since
    ? db.prepare(`SELECT ocid FROM homeroots_products WHERE list_seen_at >= ? ${order}`).all(since)
    : db.prepare(`SELECT ocid FROM homeroots_products ${order}`).all()).map(r => r.ocid);
  const deadline = Date.now() + INVENTORY_MAX_MS;
  let done = 0, checked = 0, missing = 0, failed = 0, streak = 0;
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
      checked++;
      streak = 0;
    } catch (e) {
      if (e.status === 404) {
        markMissing.run(new Date().toISOString(), ocid);
        missing++;
        streak = 0;
      } else {
        // Token 不对，或连续 20 个都失败（接口挂了）：停下，不再逐个重试几万次
        if (isAuthError(e) || ++streak >= 20) throw new Error(`价格库存获取中断（已查 ${checked + missing} 个）：${e.message}`);
        failed++;
        if (failed <= 3) console.warn(`[homeroots-sync] ocid ${ocid} 价格库存获取失败：${e.message}`);
      }
    }
    if (++done % 20 === 0 || done === ocids.length) send({ type: 'progress', phase: 'inventory', done, total: ocids.length });
  }, () => Date.now() > deadline);
  return { checked, missing, failed, remaining: ocids.length - done, inventory_total: ocids.length };
}

async function run() {
  const now = new Date().toISOString();
  try {
    const list = await syncList(now);
    // 这一轮列表结束：完整翻完时，这一轮和上一轮都没出现的产品库存清 0（供应商下架），不记入爆款分析
    let zeroed = 0;
    if (list.closed) {
      const prev = hr.config().lastListAt;
      if (list.complete && prev) {
        zeroed = db.prepare('UPDATE homeroots_products SET stock = 0 WHERE stock <> 0 AND (list_seen_at IS NULL OR list_seen_at < ?)').run(prev).changes;
      }
      if (list.complete) hr.setSetting('homeroots_last_list_at', list.cycle);
      hr.setSetting('homeroots_list_done_at', new Date().toISOString());
      hr.setSetting('homeroots_list_cycle', '');
    }
    const inv = await syncInventory(now.slice(0, 10));
    db.prepare("DELETE FROM stock_drops WHERE source = 'drophr' AND day < date('now', '-30 day')").run();
    send({ type: 'done', result: {
      products: list.seen || 0, list_failed: list.failed || 0, combos: list.combos, combos_done: list.done ?? list.combos,
      list_skipped: !!list.skipped, list_done_at: list.listDoneAt || null, list_closed: !!list.closed, complete: !!list.complete,
      gave_up: list.gaveUp || 0, list_error: list.error || null, ...inv, zeroed,
    } });
    process.exit(0);
  } catch (e) {
    send({ type: 'error', error: String(e.message || e) });
    process.exit(1);
  }
}

process.on('message', (m) => { if (m && m.type === 'start') run(); });
