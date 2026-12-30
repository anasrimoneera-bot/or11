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
// 同一账号两次请求的开始时间至少隔这么久（供应商要求每秒最多 1 次）。一页本身要 1~3 秒，基本不用再等
const MIN_INTERVAL_MS = Number(process.env.DROPXL_MIN_INTERVAL_MS) || 1000;
const MAX_RETRY = 4;
// 要清 0 的商品超过本国商品的这个比例就不清（多半是这次只返回了一部分）
const MAX_STALE_SHARE = 0.25;

// 几个国家同时同步时，等别的进程写完再写（默认只等 5 秒，等不到整国同步失败）
db.pragma('busy_timeout = 30000');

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
  let offset = 0, total = null, fetched = 0, upserted = 0, pages = 0, lastStart = 0;
  const now = new Date().toISOString();
  try {
    while (true) {
      let data, attempt = 0;
      while (true) {
        const wait = lastStart + MIN_INTERVAL_MS - Date.now();
        if (wait > 0) await sleep(wait);
        lastStart = Date.now();
        try { data = await dropxl.listProducts({ limit: PAGE_SIZE, offset }, country); break; }
        catch (e) {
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
          upsert.run(country, String(p.code), Number(p.price) || 0, Number(p.quantity) || 0, extractImage(p),
            p.name ? brandText(p.name) : null, catPath, catPath ? catPath.split('/')[0].trim() : null, now);
          upserted++;
        }
      });
      tx(items);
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
    send({ type: 'done', in_stock: inStock, total: totalCount, fetched, upserted, zeroed });
    process.exit(0);
  } catch (e) {
    send({ type: 'error', error: String(e.message || e) });
    process.exit(1);
  }
}

process.on('message', (msg) => { if (msg && msg.type === 'start') run(msg); });
