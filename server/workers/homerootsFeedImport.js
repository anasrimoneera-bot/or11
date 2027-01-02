// DropHR（HomeRoots）Feed 文件导入子进程：产品资料（全量 / 新品）→ 库存价格 → 父子关系（一次可以只传其中几个）。
// 由 server/homerootsJobs.js 的 startFeedImport 用 child_process.fork 启动：
//   收到 { type:'start', files: [{ path, name, gz }] }；回发 { type:'progress', file, kind, rows } / { type:'done', result } / { type:'error', error }
// gz = 网页上传前压缩过（.csv.gz），边解压边读。上传的文件用完就删。
const fs = require('fs');
const zlib = require('zlib');
const { pipeline } = require('stream');
const db = require('../db');
const hr = require('../homeroots');
const feed = require('../homerootsFeed');
process.on('disconnect', () => process.exit(1));
const send = (m) => { if (process.send) process.send(m); };
const BATCH = 2000;
const ORDER = { product: 0, inventory: 1, parent_child: 2 };

// xlsx 第一张表逐行（第一行表头），单元格统一成字符串
async function* xlsxRows(file) {
  const ExcelJS = require('exceljs');
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(file, { sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'ignore', worksheets: 'emit' });
  for await (const ws of reader) {
    for await (const row of ws) {
      const v = Array.isArray(row.values) ? row.values.slice(1) : [];
      yield v.map(c => (c == null ? '' : typeof c === 'object' ? String(c.text ?? c.result ?? '') : String(c)));
    }
    break;
  }
}
function rowsOf(f) {
  if (/\.xlsx$/i.test(f.name)) return xlsxRows(f.path);
  const file = fs.createReadStream(f.path, { highWaterMark: 1 << 20 });
  return feed.csvRows(f.gz ? pipeline(file, zlib.createGunzip({ chunkSize: 1 << 20 }), () => {}) : file);
}

// 先读表头认出每个文件是哪一种
async function detect(f) {
  for await (const header of rowsOf(f)) return { ...f, kind: feed.feedType(header) };
  return { ...f, kind: null };
}

// 分类：feed 里只有最底层分类的 ID + 完整路径名（Bed & Bath > Mattresses > …）。
// 已有的分类（以前 API 同步存的 / 上次导入的）不动；没有的按路径名接到已有的上级下面，上级也没有就新建（ID 从 1000000 起编）
function ensureCategories(paths) {
  const cats = db.prepare('SELECT c_id AS id, name, parent FROM homeroots_categories').all();
  const byId = new Map(cats.map(c => [c.id, c]));
  const byKey = new Map(cats.map(c => [`${c.parent}|${c.name}`, c.id]));
  let nextId = Math.max(1000000, ...cats.map(c => c.id + 1));
  const ins = db.prepare('INSERT OR REPLACE INTO homeroots_categories (c_id, name, parent, level, active) VALUES (?, ?, ?, ?, 1)');
  let added = 0;
  db.transaction(() => {
    for (const [leafId, path] of paths) {
      if (byId.has(leafId)) continue;
      const names = String(path || '').split('>').map(s => s.trim()).filter(Boolean);
      if (!names.length) continue;
      let parent = 0;
      names.slice(0, -1).forEach((name, level) => {
        let id = byKey.get(`${parent}|${name}`);
        if (id == null) { id = nextId++; ins.run(id, name, parent, level); byKey.set(`${parent}|${name}`, id); byId.set(id, { id, name, parent }); added++; }
        parent = id;
      });
      ins.run(leafId, names[names.length - 1], parent, names.length - 1);
      byId.set(leafId, { id: leafId, name: names[names.length - 1], parent });
      byKey.set(`${parent}|${names[names.length - 1]}`, leafId);
      added++;
    }
  }).immediate();
  return added;
}

// 按批写库（每批一个事务），每 10000 行报一次进度
async function eachBatch(f, parse, write) {
  let header = null, col = null, rows = 0, skipped = 0, batch = [];
  const flush = () => { if (batch.length) db.transaction(() => batch.forEach(write)).immediate(); batch = []; };
  for await (const r of rowsOf(f)) {
    if (!header) { header = r; col = f.kind === 'product' ? feed.columnsAll(r) : feed.columns(r); continue; }
    if (r.length === 1 && r[0] === '') continue;
    const x = parse(r, col);
    if (!x) { skipped++; continue; }
    batch.push(x);
    rows++;
    if (batch.length >= BATCH) flush();
    if (rows % 10000 === 0) send({ type: 'progress', file: f.name, kind: f.kind, rows });
  }
  flush();
  send({ type: 'progress', file: f.name, kind: f.kind, rows });
  return { rows, skipped };
}

// 产品资料（全量 dropshipping.csv 或只有新品的 dropshipping_newness.csv，表头一样）：标题 / 描述 / 卖点 / 图片 / 参数 /
// 尺寸重量包装 / 备货天数 / 分类。价格库存不在这个文件里取（以库存价格 feed 为准）。
// 新产品先不显示（active = 0），等库存价格 feed 里有它才上架（同一批一起传就马上上架）
const Q_EXISTS = db.prepare('SELECT 1 FROM homeroots_products WHERE ocid = ?');
const upsertProduct = db.prepare(`
  INSERT INTO homeroots_products (ocid, sku, barcode, title, description, bullets, images, attributes, specs, leadtime, category_id, active)
  VALUES (@ocid, @sku, @barcode, @title, @description, @bullets, @images, @attributes, @specs, @leadtime, @category_id, 0)
  ON CONFLICT(ocid) DO UPDATE SET barcode = COALESCE(excluded.barcode, barcode), title = COALESCE(excluded.title, title),
    description = excluded.description, bullets = excluded.bullets, images = excluded.images, attributes = excluded.attributes,
    specs = excluded.specs, leadtime = COALESCE(excluded.leadtime, leadtime), category_id = COALESCE(excluded.category_id, category_id)`);
async function importProducts(f, categories) {
  let added = 0;
  const r = await eachBatch(f, feed.productRow, (p) => {
    if (p.category_id && p.category_name) categories.set(p.category_id, p.category_name);
    if (!Q_EXISTS.get(p.ocid)) added++;
    upsertProduct.run({ ...p, sku: hr.skuOf(p.ocid) });
  });
  return { ...r, added };
}

// 库存价格：价格 / 促销 / 运费 / 库存 / 到货日期 / 分类；库存比上次少的记入爆款分析。
// added = 第一次有价格库存（新上架）的产品，包括同一批刚从产品资料导进来的新品。
// 整份 feed（行数不少于现有在售产品的一半）导完后，不在里面的产品下架（不显示、库存清 0，不记入爆款分析）
const Q_OLD = db.prepare('SELECT stock, inventory_at FROM homeroots_products WHERE ocid = ?');
const upsertInventory = db.prepare(`
  INSERT INTO homeroots_products (ocid, sku, barcode, title, price, sales_price, sales_start, sales_end, shipping_cost, stock, eta,
    category_id, inventory_at, list_seen_at, active)
  VALUES (@ocid, @sku, @barcode, @title, @price, @sales_price, @sales_start, @sales_end, @shipping_cost, @stock, @eta,
    @category_id, @at, @at, 1)
  ON CONFLICT(ocid) DO UPDATE SET barcode = COALESCE(excluded.barcode, barcode), title = COALESCE(excluded.title, title),
    price = excluded.price, sales_price = excluded.sales_price, sales_start = excluded.sales_start, sales_end = excluded.sales_end,
    shipping_cost = excluded.shipping_cost, stock = excluded.stock, eta = excluded.eta,
    category_id = COALESCE(excluded.category_id, category_id), inventory_at = excluded.inventory_at,
    list_seen_at = excluded.list_seen_at, active = 1`);
const addDrop = db.prepare(`INSERT INTO stock_drops (source, country, code, day, qty) VALUES ('drophr', ?, ?, ?, ?)
  ON CONFLICT(source, country, code, day) DO UPDATE SET qty = stock_drops.qty + excluded.qty`);
async function importInventory(f, categories, at) {
  const day = at.slice(0, 10);
  const activeBefore = db.prepare('SELECT COUNT(*) AS n FROM homeroots_products WHERE active = 1').get().n;
  let drops = 0, added = 0;
  const r = await eachBatch(f, feed.inventoryRow, (p) => {
    if (p.category_id && p.category_name) categories.set(p.category_id, p.category_name);
    const old = Q_OLD.get(p.ocid);
    if (!old?.inventory_at) added++;
    else if (old.stock > p.stock) { addDrop.run(hr.COUNTRY, hr.skuOf(p.ocid), day, old.stock - p.stock); drops++; }
    upsertInventory.run({ ...p, sku: hr.skuOf(p.ocid), at });
  });
  const full = r.rows >= activeBefore / 2;
  const removed = full
    ? db.prepare('UPDATE homeroots_products SET active = 0, stock = 0 WHERE active = 1 AND (list_seen_at IS NULL OR list_seen_at < ?)').run(at).changes
    : 0;
  db.prepare("DELETE FROM stock_drops WHERE source = 'drophr' AND day < date('now', '-30 day')").run();
  return { ...r, added, drops, removed, partial: !full };
}

// 父子关系：整表替换（文件里的行数太少就不替换，免得传错文件把父子关系清空）
async function importFamilies(f) {
  const before = db.prepare('SELECT COUNT(*) AS n FROM homeroots_families').get().n;
  const rows = [];
  let skipped = 0, header = null, col = null;
  for await (const r of rowsOf(f)) {
    if (!header) { header = r; col = feed.columns(r); continue; }
    const x = feed.parentChildRow(r, col);
    if (x) rows.push(x); else skipped++;
  }
  if (rows.length < before / 2) throw new Error(`父子关系文件只有 ${rows.length} 行，比现在的 ${before} 行少一半以上，没有导入（是不是传错文件了？）`);
  const ins = db.prepare('INSERT OR REPLACE INTO homeroots_families (ocid, parent_sku, variants) VALUES (?, ?, ?)');
  db.transaction(() => {
    db.prepare('DELETE FROM homeroots_families').run();
    for (const x of rows) ins.run(x.ocid, x.parent, JSON.stringify(x.variants));
  }).immediate();
  send({ type: 'progress', file: f.name, kind: f.kind, rows: rows.length });
  return { rows: rows.length, skipped, groups: new Set(rows.map(x => x.parent)).size };
}

async function run(files) {
  const at = new Date().toISOString();
  const started = Date.now();
  const result = { files: [], categories_added: 0 };
  try {
    const detected = [];
    for (const f of files) detected.push(await detect(f));
    const bad = detected.filter(f => !f.kind);
    if (bad.length) throw new Error(`认不出这些文件（要 HomeRoots「Data Feeds → Export to File」导出的 inventory_and_pricing / dropshipping / dropshipping_newness / parentChild）：${bad.map(f => f.name).join('、')}`);
    const categories = new Map();
    for (const f of detected.sort((a, b) => ORDER[a.kind] - ORDER[b.kind])) {
      const r = f.kind === 'product' ? await importProducts(f, categories)
        : f.kind === 'inventory' ? await importInventory(f, categories, at)
          : await importFamilies(f);
      result.files.push({ name: f.name, kind: f.kind, ...r });
    }
    result.categories_added = ensureCategories(categories);
    // 产品表上的父体编号跟父子关系表对齐（新导入的产品 / 换了父子关系的），按父子合并的列表靠它分组
    result.families_updated = db.transaction(() => db.prepare(`UPDATE homeroots_products
      SET family = (SELECT parent_sku FROM homeroots_families f WHERE f.ocid = homeroots_products.ocid)
      WHERE family IS NOT (SELECT parent_sku FROM homeroots_families f WHERE f.ocid = homeroots_products.ocid)`).run().changes).immediate();
    result.seconds = Math.round((Date.now() - started) / 1000);
    // 「价格库存更新于」只跟库存价格 feed 走（只传了产品资料 / 父子关系不算）
    if (result.files.some(f => f.kind === 'inventory')) hr.setSetting('homeroots_feed_at', at);
    send({ type: 'done', result });
    process.exitCode = 0;
  } catch (e) {
    send({ type: 'error', error: String(e.message || e), result });
    process.exitCode = 1;
  } finally {
    for (const f of files) fs.rm(f.path, { force: true }, () => {});
    setTimeout(() => process.exit(), 200);
  }
}

process.on('message', (m) => { if (m && m.type === 'start') run(m.files || []); });
