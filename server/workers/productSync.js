// 商品库存 API 同步子进程：调 DropXL listProducts 分页拉取 + 写入 dropxl_products。
// 独立进程运行,与主服务隔离 —— DropXL 慢/超时/重试再久(一次可达 30-45 分钟)
// 也只占用本子进程,主服务事件循环不被阻塞,网站照常响应。
//
// 由 routes/adminProducts.js 通过 child_process.fork 启动,IPC 通信:
//   收到 { type:'start', country, startedBy }
//   回发 { type:'progress', fetched, upserted, total } / { type:'done', in_stock, total } / { type:'error', error }
const db = require('../db');
const dropxl = require('../dropxl');
const { refreshCategoryStats } = require('../categoryStats');
const { brandText } = require('../brand');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 供应商一页最多返回 500 个（要 1000 也只给 500）
const PAGE_SIZE = Number(process.env.DROPXL_PAGE_SIZE) || 1000;
const RATE_LIMIT_MS = Number(process.env.DROPXL_SYNC_RATE_MS) || 800; // 重试退避的基数
const MAX_RETRY = 4;
// 503 / 429（供应商限速）：所有国家一起暂停后再试，暂停 10s / 20s / 40s，之后每次 60s，同一页最多 10 次（约 8 分钟）
const THROTTLE_BASE_MS = Number(process.env.SUPPLIER_THROTTLE_PAUSE_MS) || 10000;
const MAX_THROTTLES = 10;

// 每次请求前向主进程要时间片（所有国家共用一个节奏，见 server/supplierPacer.js）
let onGo = null;
process.on('message', (m) => { if (m && m.type === 'go' && onGo) { const go = onGo; onGo = null; go(); } });
const waitSlot = () => (process.send ? new Promise((r) => { onGo = r; process.send({ type: 'slot' }); }) : Promise.resolve());
// 主进程没了（重启 / 部署）就退出，不然会一直等时间片
process.on('disconnect', () => process.exit(1));
// 要清 0 的商品超过本国商品的这个比例就不清（多半是这次只返回了一部分）
const MAX_STALE_SHARE = 0.25;

const upsert = db.prepare(`
  INSERT INTO dropxl_products (country, code, b2b_price, stock, image_url, name, category_path, category, uploaded_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(country, code) DO UPDATE SET
    b2b_price = excluded.b2b_price,
    stock = excluded.stock,
    image_url = COALESCE(excluded.image_url, dropxl_products.image_url),
    name = COALESCE(excluded.name, dropxl_products.name),
    category_path = COALESCE(excluded.category_path, dropxl_products.category_path),
    category = COALESCE(excluded.category, dropxl_products.category),
    uploaded_at = excluded.uploaded_at
`);

// 爆款分析：库存比上次同步少了就按天累计减少量（新商品、补货、库存不变都不记）
const qOldStock = db.prepare('SELECT stock FROM dropxl_products WHERE country = ? AND code = ?');
const addDrop = db.prepare(`
  INSERT INTO stock_drops (source, country, code, day, qty) VALUES ('droplj', ?, ?, ?, ?)
  ON CONFLICT(source, country, code, day) DO UPDATE SET qty = stock_drops.qty + excluded.qty
`);
const DROP_KEEP_DAYS = 30;

function extractImage(p) {
  const candidates = [p.image, p.image_url, p.main_image, p.thumbnail, p.picture, p.img];
  for (const v of candidates) if (v && typeof v === 'string') return v;
  if (Array.isArray(p.images) && p.images.length > 0) {
    const first = p.images[0];
    if (typeof first === 'string') return first;
    if (first && typeof first === 'object') return first.url || first.src || null;
  }
  return null;
}

async function run(msg) {
  const { country, startedBy } = msg;
  const send = (m) => { if (process.send) process.send(m); };
  let offset = 0, total = null, fetched = 0, upserted = 0, pages = 0;
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  try {
    while (true) {
      let data, attempt = 0, throttles = 0;
      while (true) {
        await waitSlot();
        try { data = await dropxl.listProducts({ limit: PAGE_SIZE, offset }, country); break; }
        catch (e) {
          if (e.status === 503 || e.status === 429) {
            if (throttles >= MAX_THROTTLES) throw e;
            const pause = Math.min(THROTTLE_BASE_MS * 2 ** throttles++, THROTTLE_BASE_MS * 6);
            console.warn(`[product-sync] ${country} offset=${offset} 供应商限速（${e.status}），全部国家暂停 ${pause / 1000}s 后再试（第 ${throttles} 次）`);
            send({ type: 'throttled', ms: pause });
            send({ type: 'progress', fetched, upserted, total: total ?? fetched, retrying: `供应商限速，第${throttles}次等待` });
            continue;
          }
          attempt++;
          if (attempt > MAX_RETRY) throw e;
          const wait = RATE_LIMIT_MS * Math.pow(2, attempt);
          console.warn(`[product-sync] ${country} offset=${offset} 第${attempt}次重试（${e.message}），${wait}ms 后再试`);
          send({ type: 'progress', fetched, upserted, total: total ?? fetched, retrying: `第${attempt}次重试` });
          await sleep(wait);
        }
      }
      const items = Array.isArray(data) ? data : (data?.data || []);
      const paginationTotal = Array.isArray(data)
        ? Number(items[items.length - 1]?.pagination?.total) || null
        : (data?.pagination?.total != null ? Number(data.pagination.total) : null);
      if (paginationTotal != null) total = paginationTotal;
      const tx = db.transaction((arr) => {
        for (const p of arr) {
          if (!p.code) continue;
          // 名称 / 分类去供应商品牌字样后再入库
          const catPath = p.category_path ? brandText(p.category_path) : null;
          const code = String(p.code);
          const stock = Number(p.quantity) || 0;
          const old = qOldStock.get(country, code);
          if (old && old.stock > stock) addDrop.run(country, code, day, old.stock - stock);
          upsert.run(country, code, Number(p.price) || 0, stock, extractImage(p),
            p.name ? brandText(p.name) : null, catPath, catPath ? catPath.split('/')[0].trim() : null, now);
          upserted++;
        }
      });
      // 一开始就拿写锁（BEGIN IMMEDIATE）：事务里先读旧库存再写，普通 BEGIN 时别的国家子进程先写了，
      // 这里升级写锁会直接报 database is locked（不等 busy_timeout）
      tx.immediate(items);
      fetched += items.length;
      // 每 20 页主动做一次 PASSIVE checkpoint，把 WAL 折回主库，避免一次全量同步
      // (55 万行 / 15-20 分钟) 期间 WAL 无限增长。WAL 过大时主进程的其它查询(订单等)
      // 要扫描超长 WAL 而变慢。PASSIVE 不阻塞其它连接，拿不到锁就尽力而为后立即返回。
      if (++pages % 20 === 0) { try { db.pragma('wal_checkpoint(PASSIVE)'); } catch {} }
      send({ type: 'progress', fetched, upserted, total: total ?? fetched });
      if (!items.length) break;
      if (total != null && fetched >= total) break;
      offset += items.length;
    }
    // 拉全了（拿到了供应商给的总数）：这次和上一次成功同步都没返回的商品库存清 0（供应商下架 / 不再供货）。
    // 只看这一次不够：按 offset 翻页时供应商中途删了商品，后面的会前移一个，被跳过的商品其实还在
    let zeroed = 0;
    const complete = total != null && fetched >= total;
    const prevRun = db.prepare("SELECT MAX(uploaded_at) AS at FROM inventory_uploads WHERE country = ? AND source = 'api'").get(country).at;
    const rowsNow = db.prepare('SELECT COUNT(*) AS c FROM dropxl_products WHERE country = ?').get(country).c;
    const stale = prevRun
      ? db.prepare('SELECT COUNT(*) AS c FROM dropxl_products WHERE country = ? AND (uploaded_at IS NULL OR uploaded_at < ?)').get(country, prevRun).c
      : 0;
    if (!complete) {
      console.warn(`[product-sync] ${country} 只拉到 ${fetched} 个（供应商总数 ${total ?? '未知'}），这次没返回的商品库存不清 0`);
    } else if (stale && stale <= rowsNow * MAX_STALE_SHARE) {
      zeroed = db.prepare('UPDATE dropxl_products SET stock = 0 WHERE country = ? AND stock <> 0 AND (uploaded_at IS NULL OR uploaded_at < ?)')
        .run(country, prevRun).changes;
      console.log(`[product-sync] ${country} 供应商这次和上次都没返回 ${stale} 个商品，其中 ${zeroed} 个原来有库存，已清 0`);
    } else if (stale) {
      console.warn(`[product-sync] ${country} 连续两次没返回的商品有 ${stale} 个（共 ${rowsNow} 个），超过 ${MAX_STALE_SHARE * 100}%，可能没拉全，库存不清 0`);
    }
    const inStock = db.prepare('SELECT COUNT(*) AS c FROM dropxl_products WHERE country = ? AND stock > 0').get(country).c;
    const totalCount = db.prepare('SELECT COUNT(*) AS c FROM dropxl_products WHERE country = ?').get(country).c;
    db.prepare(`
      INSERT INTO inventory_uploads (country, original_filename, stored_filename, rows_count, in_stock_count, uploaded_by, uploaded_at, source)
      VALUES (?, NULL, NULL, ?, ?, ?, ?, 'api')
    `).run(country, totalCount, inStock, startedBy, now);
    refreshCategoryStats(db, country);
    db.prepare("DELETE FROM stock_drops WHERE source = 'droplj' AND country = ? AND day < date('now', ?)").run(country, `-${DROP_KEEP_DAYS} day`);
    send({ type: 'done', in_stock: inStock, total: totalCount, fetched, upserted, zeroed });
    process.exit(0);
  } catch (e) {
    send({ type: 'error', error: String(e.message || e) });
    process.exit(1);
  }
}

process.on('message', (msg) => { if (msg && msg.type === 'start') run(msg); });
