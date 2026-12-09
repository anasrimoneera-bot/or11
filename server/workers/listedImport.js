// 店铺已上架 SKU 导入子进程：整份替换 (user, shop, country) 的已上架清单。
// 由 routes/shelf.js fork，IPC：收 { userId, shop, country, reportName, codes }，
// 回 { type:'done', count } / { type:'error', error }
const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', '..', 'data', 'erp.db');

process.once('message', ({ userId, shop, country, reportName, codes }) => {
  let db;
  try {
    db = new Database(DB_PATH);
    db.pragma('busy_timeout = 30000');
    const del = db.prepare('DELETE FROM store_listed_skus WHERE user_id = ? AND shop = ? AND country = ?');
    const ins = db.prepare('INSERT OR IGNORE INTO store_listed_skus (user_id, shop, country, code) VALUES (?, ?, ?, ?)');
    const meta = db.prepare(`INSERT INTO store_listed_meta (user_id, shop, country, sku_count, report_name, updated_at)
                             VALUES (?, ?, ?, ?, ?, ?)
                             ON CONFLICT(user_id, shop, country) DO UPDATE SET
                               sku_count = excluded.sku_count, report_name = excluded.report_name, updated_at = excluded.updated_at`);
    db.transaction(() => {
      del.run(userId, shop, country);
      for (const c of codes) ins.run(userId, shop, country, c);
      meta.run(userId, shop, country, codes.length, reportName, new Date().toISOString());
    })();
    db.close();
    process.send({ type: 'done', count: codes.length });
    process.exit(0);
  } catch (e) {
    try { db && db.close(); } catch {}
    process.send({ type: 'error', error: String(e.message || e) });
    process.exit(1);
  }
});
