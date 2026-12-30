// DropHR（HomeRoots）产品同步子进程：① 翻产品列表存资料 ② 逐个查价格库存（库存比上次少的记入爆款分析）。
// 由 server/homeroots.js 的 startSync 用 child_process.fork 启动：
//   收到 { type:'start' }；回发 { type:'progress', phase, done, total } / { type:'done', result } / { type:'error', error }
const db = require('../db');
const hr = require('../homeroots');

const INTERVAL_MS = Number(process.env.HOMEROOTS_MIN_INTERVAL_MS) || 500; // 两次请求的最小间隔
const MAX_PAGES = 5000; // 一个分类最多翻这么多页（每页 50）
process.on('disconnect', () => process.exit(1));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const send = (m) => { if (process.send) process.send(m); };

// 限速 / 临时故障：等一会儿再试（10s、20s、40s，之后 60s，最多 8 次）；别的错误直接抛
async function paced(fn) {
  for (let i = 0; ; i++) {
    await sleep(INTERVAL_MS);
    try { return await fn(); } catch (e) {
      if (![429, 500, 502, 503, 504].includes(e.status) || i >= 8) throw e;
      await sleep(Math.min(10000 * 2 ** i, 60000));
    }
  }
}

const json = (v) => (v == null ? null : JSON.stringify(v));
const upsertContent = db.prepare(`
  INSERT INTO homeroots_products (ocid, sku, barcode, title, description, bullets, images, attributes, specs, list_seen_at)
  VALUES (@ocid, @sku, @barcode, @title, @description, @bullets, @images, @attributes, @specs, @seen)
  ON CONFLICT(ocid) DO UPDATE SET barcode = excluded.barcode, title = excluded.title, description = excluded.description,
    bullets = excluded.bullets, images = excluded.images, attributes = excluded.attributes, specs = excluded.specs,
    list_seen_at = excluded.list_seen_at
`);
const updInventory = db.prepare(`
  UPDATE homeroots_products SET price = ?, sales_price = ?, sales_start = ?, sales_end = ?, shipping_cost = ?,
    stock = ?, eta = ?, leadtime = ?, inventory_at = ? WHERE ocid = ?
`);
const addDrop = db.prepare(`INSERT INTO stock_drops (source, country, code, day, qty) VALUES ('drophr', ?, ?, ?, ?)
  ON CONFLICT(source, country, code, day) DO UPDATE SET qty = stock_drops.qty + excluded.qty`);
const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));

// 要翻的 分类 × 等级：没填分类 = HomeRoots 分类树里全部最底层分类；没填等级 = 全部 6 个等级
async function listCombos() {
  const { categoryIds, statuses } = hr.config();
  let cats = categoryIds;
  if (!cats.length) {
    let tree;
    try { tree = await paced(() => hr.categoryTree()); } catch (e) {
      throw new Error(`取不到 HomeRoots 分类列表（${e.message}），请在系统设置里填要同步的分类 ID`);
    }
    cats = hr.leafCategories(tree).map(c => String(c.id));
    if (!cats.length) throw new Error('HomeRoots 分类列表是空的，请在系统设置里填要同步的分类 ID');
  }
  const combos = [];
  for (const category_id of cats) {
    for (const status of statuses.length ? statuses : hr.STATUSES) combos.push({ category_id, status });
  }
  return combos;
}

async function syncList(now) {
  const combos = await listCombos();
  let seen = 0, complete = true;
  for (const c of combos) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const params = { page, category_id: c.category_id, status: c.status };
      const data = await paced(() => hr.listProducts(params));
      const items = Array.isArray(data?.data) ? data.data : [];
      db.transaction(() => {
        for (const p of items) {
          if (!Number.isInteger(Number(p.ocid))) continue;
          upsertContent.run({
            ocid: Number(p.ocid), sku: hr.skuOf(p.ocid), barcode: p.barcode || null, title: p.title || null,
            description: p.description || null, bullets: json(p.bullets), images: json(p.images), attributes: json(p.attributes),
            specs: json({ dimensions: p.product_dimensions || null, weight: p.product_weight || null, shipping: p.shipping || null }),
            seen: now,
          });
          seen++;
        }
      })();
      const last = Number(data?.meta?.last_page) || page;
      send({ type: 'progress', phase: 'list', done: seen, total: Number(data?.meta?.total) || null });
      if (!items.length || page >= last) break;
      if (page === MAX_PAGES) complete = false;
    }
  }
  return { seen, complete };
}

async function syncInventory(now) {
  const day = now.slice(0, 10);
  // 这次列表里有的产品，最久没查过价格库存的先查
  const ocids = db.prepare('SELECT ocid FROM homeroots_products WHERE list_seen_at = ? ORDER BY inventory_at IS NOT NULL, inventory_at')
    .all(now).map(r => r.ocid);
  let done = 0, failed = 0;
  for (const ocid of ocids) {
    try {
      const d = (await paced(() => hr.inventoryInfo(ocid)))?.data || {};
      const stock = Math.max(0, Math.round(num(d.qty_in_stock) ?? 0));
      const old = db.prepare('SELECT stock, inventory_at FROM homeroots_products WHERE ocid = ?').get(ocid);
      db.transaction(() => {
        if (old?.inventory_at && old.stock > stock) addDrop.run(hr.COUNTRY, hr.skuOf(ocid), day, old.stock - stock);
        updInventory.run(num(d.price), num(d.sales_price), d.sales_start || null, d.sales_end || null, num(d.shipping_cost),
          stock, d.eta || null, num(d.leadtime), new Date().toISOString(), ocid);
      })();
    } catch (e) {
      failed++;
      if (failed <= 3) console.warn(`[homeroots-sync] ocid ${ocid} 价格库存获取失败：${e.message}`);
    }
    if (++done % 20 === 0 || done === ocids.length) send({ type: 'progress', phase: 'inventory', done, total: ocids.length });
  }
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
    send({ type: 'done', result: { products: list.seen, ...inv, zeroed, complete: list.complete } });
    process.exit(0);
  } catch (e) {
    send({ type: 'error', error: String(e.message || e) });
    process.exit(1);
  }
}

process.on('message', (m) => { if (m && m.type === 'start') run(); });
