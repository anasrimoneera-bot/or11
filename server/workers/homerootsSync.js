// DropHR（HomeRoots）产品同步子进程：产品列表（存资料）和价格库存（逐个查）同时跑，一直跑到没有该更新的为止。
// 价格库存按优先级查：有库存的超过 INSTOCK_REFRESH 没更新 → 从没查过的 → 缺货的超过 OOS_REFRESH → 查不到（404）的超过 MISSING_REFRESH。
// 由 server/homerootsJobs.js 的 startSync 用 child_process.fork 启动：
//   收到 { type:'start' }；回发 { type:'progress', list, inventory, speed } / { type:'done', result } / { type:'error', error }
const db = require('../db');
const hr = require('../homeroots');

// 并发自适应：HomeRoots 每个请求要好几秒，速度主要看同时发几个。从 START 开始，一直顺利就慢慢加（最多 MAX），
// 限速（429 / 503）减半并暂停；超时不降（列表页本来就慢，降了只会拖慢价格库存）。所有请求开始之间至少隔 MIN_GAP_MS
const MAX_CONCURRENCY = Math.max(1, Number(process.env.HOMEROOTS_CONCURRENCY) || 24);
const START_CONCURRENCY = Math.min(MAX_CONCURRENCY, 6);
const MIN_GAP_MS = Number(process.env.HOMEROOTS_MIN_INTERVAL_MS) || 25;
// 列表一页 50 个带完整描述，一页要十几秒：同时翻几组（占一部分并发，其余给价格库存）。
// 一次同步里每个产品的价格库存最多查一次，列表翻得越久、有库存的越晚被再查，所以列表也别太慢
const LIST_CONCURRENCY = Math.min(MAX_CONCURRENCY, Math.max(1, Number(process.env.HOMEROOTS_LIST_CONCURRENCY) || 6));
const MAX_PAGES = 5000; // 一个分类最多翻这么多页（每页 50）
const mins = (v, d) => (Number(v) || d) * 60 * 1000;
const INSTOCK_REFRESH_MS = mins(process.env.HOMEROOTS_INSTOCK_REFRESH_MIN, 120);
const OOS_REFRESH_MS = mins(process.env.HOMEROOTS_OOS_REFRESH_MIN, 24 * 60);
const MISSING_REFRESH_MS = mins(process.env.HOMEROOTS_MISSING_REFRESH_MIN, 72 * 60);
// 一轮列表翻完后隔多久才翻下一轮；同一轮里一组失败这么多次就先放弃（这一轮不算完整，不清 0）
const LIST_REFRESH_MS = (Number(process.env.HOMEROOTS_LIST_REFRESH_HOURS) || 24) * 3600 * 1000;
const MAX_COMBO_FAILS = 3;
// 一次同步最多翻列表 / 查价格库存多久，没做完的下一次接着做：一次同步里每个产品最多查一次，
// 跑太久有库存的就会很久没更新、订单状态也要等同步结束才查。平时到期的远少于这么多，很快就做完
const LIST_MAX_MS = Number(process.env.HOMEROOTS_LIST_MAX_MS) || 90 * 60 * 1000;
const INVENTORY_MAX_MS = Number(process.env.HOMEROOTS_INVENTORY_MAX_MS) || 90 * 60 * 1000;
process.on('disconnect', () => process.exit(1));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const send = (m) => { if (process.send) process.send(m); };

const stats = { requests: 0, ms: 0, throttled: 0, timeouts: 0 };
let limit = START_CONCURRENCY, active = 0, nextAt = 0, pausedUntil = 0, lastSlowdown = 0, okRun = 0;
const waiting = [];
function wake() { for (let free = limit - active; free > 0 && waiting.length; free--) waiting.shift()(); }
async function acquire() {
  while (active >= limit) await new Promise(r => waiting.push(r));
  active++;
  for (;;) {
    const at = Math.max(nextAt, pausedUntil);
    const now = Date.now();
    if (at <= now) { nextAt = now + MIN_GAP_MS; return; }
    await sleep(at - now);
  }
}
function release() { active--; wake(); }
// HomeRoots 正常回应（含 404 这类正常的业务回应）：连续 limit × 2 个、且 1 分钟内没降过速，并发加 1
function succeeded() {
  if (limit >= MAX_CONCURRENCY || Date.now() - lastSlowdown < 60000) return;
  if (++okRun >= limit * 2) { limit++; okRun = 0; wake(); }
}
function throttled(pauseMs) {
  stats.throttled++;
  pausedUntil = Math.max(pausedUntil, Date.now() + pauseMs);
  okRun = 0;
  // 同时在飞的请求会一起收到 429：5 秒内只减半一次
  if (Date.now() - lastSlowdown < 5000) return;
  lastSlowdown = Date.now();
  const before = limit;
  limit = Math.max(1, Math.floor(limit / 2));
  if (limit !== before) console.warn(`[homeroots-sync] HomeRoots 限速，暂停 ${Math.round(pauseMs / 1000)}s，并发 ${before} → ${limit}`);
}

// 超时 / 临时故障：等一会儿再试（10s、20s、40s，之后 60s，最多 8 次）；限速（429 / 503）按 Retry-After 等，最多 30 次
// （限速只是让慢一点，不算这个产品失败）；别的错误直接抛
const RETRY_BASE_MS = Number(process.env.HOMEROOTS_RETRY_BASE_MS) || 10000;
async function paced(fn) {
  for (let i = 0, throttles = 0; ; i++) {
    await acquire();
    let err;
    const t0 = Date.now();
    try {
      const r = await fn();
      stats.requests++; stats.ms += Date.now() - t0;
      succeeded();
      return r;
    } catch (e) {
      err = e;
      stats.requests++; stats.ms += Date.now() - t0;
      if (e.status && !e.retryable) succeeded();
    } finally { release(); }
    if (!err.status) stats.timeouts++;
    const limited = err.status === 429 || err.status === 503;
    if (!err.retryable || (limited ? ++throttles > 30 : i - throttles >= 8)) throw err;
    const n = limited ? throttles - 1 : i - throttles;
    const wait = err.retryAfterMs || Math.min(RETRY_BASE_MS * 2 ** n, RETRY_BASE_MS * 6);
    if (limited) throttled(wait); else await sleep(wait);
  }
}

// size 个并行任务处理 items；任何一个抛错就不再领新任务，等手上的做完后把错误抛出；stop() 为 true 也不再领新任务
async function pool(items, fn, { size = MAX_CONCURRENCY, stop = () => false } = {}) {
  let next = 0, failure = null;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (!failure && next < items.length && !stop()) {
      const i = next++;
      try { await fn(items[i], i); } catch (e) { failure = failure || e; }
    }
  }));
  if (failure) throw failure;
  return next;
}
// Token 不对 / 没权限：后面每个请求都会一样失败，整次停下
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

// 产品列表：一轮 = 全部 分类 × 等级 各翻一遍，可以跨好几次同步——每翻完一页记下进度，中断后下次接着翻。
// 上一轮结束不到 LIST_REFRESH_MS 不开新一轮，只翻从没翻过的组（比如刚加的分类）。
// 一组重试后还失败就先跳过，下次再试（同一轮失败 MAX_COMBO_FAILS 次放弃）。prog 实时更新进度
async function syncList(started, prog, halt) {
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
  Object.assign(prog, { combos: combos.length, done: combos.length - todo.length });
  if (newOnly && !todo.length) return { skipped: true, combos: combos.length, listDoneAt: cfg.listDoneAt };

  const deadline = Date.now() + LIST_MAX_MS;
  const stop = () => halt.stop || Date.now() > deadline;
  let failed = 0, lastError = null;
  await pool(todo, async (c) => {
    try {
      if (await syncCombo(c, mark, stop, () => { prog.seen++; })) prog.done++;
    } catch (e) {
      if (isAuthError(e)) throw e;
      failed++;
      lastError = e;
      saveProgress.run({ category_id: c.category_id, status: c.status, cycle: mark, next_page: c.page, products: c.products, done_at: null, fails: c.fails + 1 });
      if (failed <= 5) console.warn(`[homeroots-sync] 分类 ${c.category_id} / ${c.status} 这次跳过：${e.message}`);
    }
  }, { size: LIST_CONCURRENCY, stop });

  // 这一轮的组都翻完了（或放弃了）：这一轮结束；全部翻完才算完整列表
  const latest = new Map(Q_PROGRESS.all().map(r => [comboKey(r), r]));
  const state = combos.map(c => latest.get(comboKey(c))).map(r => (r && r.cycle === mark ? (r.done_at ? 'done' : r.fails >= MAX_COMBO_FAILS ? 'gave_up' : 'open') : 'open'));
  const done = state.filter(s => s === 'done').length;
  const gaveUp = state.filter(s => s === 'gave_up').length;
  return {
    seen: prog.seen, failed, combos: combos.length, done, gaveUp, newOnly, cycle: mark, error: lastError?.message || null,
    closed: !newOnly && done + gaveUp === combos.length, complete: !newOnly && done === combos.length,
  };
}

// 从 c.page 接着翻一组，每页的产品和进度在同一个事务里存。翻完返回 true；要停下（到时间 / 出错）返回 false（下次从下一页接着翻）。
// MAX_PAGES 还没翻完算失败（不能当拉全了去清 0）
async function syncCombo(c, mark, stop, onProduct) {
  let products = c.products;
  for (let page = c.page; page <= MAX_PAGES; page++) {
    if (stop()) return false;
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

// 这一轮列表结束：完整翻完时，这一轮和上一轮都没出现的产品库存清 0（供应商下架），不记入爆款分析
function closeCycle(list) {
  let zeroed = 0;
  const prev = hr.config().lastListAt;
  if (list.complete && prev) {
    zeroed = db.prepare('UPDATE homeroots_products SET stock = 0 WHERE stock <> 0 AND (list_seen_at IS NULL OR list_seen_at < ?)').run(prev).changes;
  }
  if (list.complete) hr.setSetting('homeroots_last_list_at', list.cycle);
  hr.setSetting('homeroots_list_done_at', new Date().toISOString());
  hr.setSetting('homeroots_list_cycle', '');
  return zeroed;
}

// HomeRoots 对查不到的产品返回 404：记成缺货、查过（隔 MISSING_REFRESH 再查），不算失败，也不记入爆款分析
const markMissing = db.prepare('UPDATE homeroots_products SET stock = 0, eta = NULL, inventory_at = ?, inventory_missing = 1 WHERE ocid = ?');
const Q_PROBES = db.prepare(`SELECT ocid FROM homeroots_products WHERE price IS NOT NULL AND inventory_at IS NOT NULL AND inventory_missing = 0
  ORDER BY inventory_at DESC LIMIT 3`);
const Q_OLD = db.prepare('SELECT stock, inventory_at FROM homeroots_products WHERE ocid = ?');

// 先拿上次查到过价格的几个产品试一下：都 404 说明是接口出了问题（不是个别产品查不到），停下，别把全部产品记成缺货
async function probeInventory() {
  let lastError = null;
  for (const { ocid } of Q_PROBES.all()) {
    try { await paced(() => hr.inventoryInfo(ocid)); return; } catch (e) {
      if (e.status !== 404) return;
      lastError = e;
    }
  }
  if (lastError) throw new Error(`价格库存接口对上次能查到的产品也返回 404，请检查 HomeRoots 接口地址 / 权限：${lastError.message}`);
}

// 该查价格库存的产品（列表里还在的；还没完整翻完过列表就看全部），按优先级：
// 有库存且超过 INSTOCK_REFRESH 没查 → 从没查过 → 缺货且超过 OOS_REFRESH → 查不到且超过 MISSING_REFRESH；同级最久没查的先查。
// skip = 这次同步里查失败过的（这次不再查）
// 每个产品一次同步里最多查一次（inventory_at < @run），所以一次同步总会结束
const DUE = `(inventory_at IS NULL
  OR (inventory_missing = 0 AND stock > 0 AND inventory_at < @instock)
  OR (inventory_missing = 0 AND stock <= 0 AND inventory_at < @oos)
  OR (inventory_missing = 1 AND inventory_at < @missing))
  AND (inventory_at IS NULL OR inventory_at < @run)
  AND ocid NOT IN (SELECT value FROM json_each(@skip))`;
const PRIORITY = 'CASE WHEN inventory_at IS NULL THEN 1 WHEN inventory_missing = 1 THEN 3 WHEN stock > 0 THEN 0 ELSE 2 END, inventory_at';
const dueSql = (scoped) => {
  const where = `${scoped ? 'list_seen_at >= @since AND ' : ''}${DUE}`;
  return {
    batch: db.prepare(`SELECT ocid FROM homeroots_products WHERE ${where} ORDER BY ${PRIORITY} LIMIT 1000`),
    count: db.prepare(`SELECT COUNT(*) AS n FROM homeroots_products WHERE ${where}`),
  };
};
const DUE_ALL = dueSql(false);
const DUE_SCOPED = dueSql(true);
function dueNow(run, skip) {
  const since = hr.config().lastListAt;
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const params = { instock: ago(INSTOCK_REFRESH_MS), oos: ago(OOS_REFRESH_MS), missing: ago(MISSING_REFRESH_MS), run, skip: JSON.stringify([...skip]) };
  return since ? { q: DUE_SCOPED, params: { ...params, since } } : { q: DUE_ALL, params };
}

// 查价格库存：一批批取该查的（列表同时在翻，新翻到的产品下一批就查），直到没有该查的、且列表翻完
async function syncInventory(day, listState, prog, halt) {
  await probeInventory();
  const run = new Date().toISOString();
  const deadline = Date.now() + INVENTORY_MAX_MS;
  const stop = () => halt.stop || Date.now() > deadline;
  const skip = new Set();
  let streak = 0;
  const one = async (ocid) => {
    try {
      const d = (await paced(() => hr.inventoryInfo(ocid)))?.data || {};
      const stock = Math.max(0, Math.round(num(d.qty_in_stock) ?? 0));
      const old = Q_OLD.get(ocid);
      db.transaction(() => {
        if (old?.inventory_at && old.stock > stock) addDrop.run(hr.COUNTRY, hr.skuOf(ocid), day, old.stock - stock);
        updInventory.run(num(d.price), num(d.sales_price), d.sales_start || null, d.sales_end || null, num(d.shipping_cost),
          stock, d.eta || null, num(d.leadtime), new Date().toISOString(), ocid);
      })();
      prog.checked++;
      streak = 0;
    } catch (e) {
      if (e.status === 404) {
        markMissing.run(new Date().toISOString(), ocid);
        prog.missing++;
        streak = 0;
        return;
      }
      // Token 不对，或连续 20 个都失败（接口挂了）：停下，不再逐个重试几万次
      if (isAuthError(e) || ++streak >= 20) throw new Error(`价格库存获取中断（已查 ${prog.checked + prog.missing} 个）：${e.message}`);
      prog.failed++;
      skip.add(ocid);
      if (prog.failed <= 3) console.warn(`[homeroots-sync] ocid ${ocid} 价格库存获取失败：${e.message}`);
    }
  };
  for (;;) {
    if (stop()) break;
    const { q, params } = dueNow(run, skip);
    const ids = q.batch.all(params).map(r => r.ocid);
    prog.due = q.count.get(params).n;
    if (!ids.length) {
      if (listState.finished) break;
      await sleep(3000); // 列表还在翻：等新产品
      continue;
    }
    await pool(ids, one, { stop });
  }
  const { q, params } = dueNow(run, skip);
  prog.due = q.count.get(params).n;
}

async function run() {
  const now = new Date().toISOString();
  const started = Date.now();
  const listProg = { combos: null, done: 0, seen: 0, finished: false };
  const invProg = { checked: 0, missing: 0, failed: 0, due: null };
  const report = () => send({ type: 'progress', list: listProg, inventory: invProg, concurrency: limit,
    rate: Math.round(stats.requests / Math.max(1, (Date.now() - started) / 60000)), avg_ms: stats.requests ? Math.round(stats.ms / stats.requests) : null });
  const timer = setInterval(report, 2000);
  try {
    let zeroed = 0;
    // 列表和价格库存同时跑（共用并发）。列表失败不挡住价格库存；价格库存失败或 Token 不对就两个都停
    const halt = { stop: false };
    const listTask = syncList(now, listProg, halt)
      .then((list) => { if (list.closed) zeroed = closeCycle(list); return list; })
      .catch((e) => { if (isAuthError(e)) halt.stop = true; throw e; })
      .finally(() => { listProg.finished = true; });
    const invTask = syncInventory(now.slice(0, 10), listProg, invProg, halt).catch((e) => { halt.stop = true; throw e; });
    const [listRes, invRes] = await Promise.allSettled([listTask, invTask]);
    clearInterval(timer);
    if (listRes.status === 'rejected' && isAuthError(listRes.reason)) throw listRes.reason;
    if (invRes.status === 'rejected') throw invRes.reason;
    const list = listRes.status === 'fulfilled' ? listRes.value : { error: listRes.reason?.message || String(listRes.reason) };
    db.prepare("DELETE FROM stock_drops WHERE source = 'drophr' AND day < date('now', '-30 day')").run();
    send({ type: 'done', result: {
      products: list.seen || 0, list_failed: list.failed || 0, combos: list.combos ?? null, combos_done: list.done ?? list.combos ?? null,
      list_skipped: !!list.skipped, list_done_at: list.listDoneAt || null, list_closed: !!list.closed, complete: !!list.complete,
      gave_up: list.gaveUp || 0, list_error: list.error || null,
      checked: invProg.checked, missing: invProg.missing, failed: invProg.failed, remaining: invProg.due || 0, zeroed,
      minutes: Math.round((Date.now() - started) / 60000), requests: stats.requests,
      avg_ms: stats.requests ? Math.round(stats.ms / stats.requests) : null, throttled: stats.throttled, max_concurrency: limit,
    } });
    process.exit(0);
  } catch (e) {
    clearInterval(timer);
    send({ type: 'error', error: String(e.message || e) });
    process.exit(1);
  }
}

process.on('message', (m) => { if (m && m.type === 'start') run(); });
