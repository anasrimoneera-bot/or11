// 各国商品分类计数快照：分类树和列表总数直接读 product_category_stats，
// 不在被频繁调用的接口里对几十万行做 GROUP BY / COUNT。
// 由商品同步、总表导入子进程在写完数据后调用（传入各自的 db 连接，不在主进程里跑）。
// category 列存的是分类路径前缀（「A」「A > B」「A > B > C」…），每一级都有计数，供分类树逐级显示；
// '' 表示未分类。上传了总表的国家只统计总表白名单里的 SKU、分类取总表，与产品展示列表一致。
const { repairStoredCategories, learnCategoryZh } = require('./categoryI18n');

function refreshCategoryStats(db, country) {
  // 先把上游写成「?」的分类名修好（M?bel → Möbel），计数按修好后的分类算
  const fixed = repairStoredCategories(db, country);
  if (fixed) console.log(`[category-stats] ${country} 修复乱码分类 ${fixed} 行`);
  const hasMaster = db.prepare('SELECT 1 FROM country_master_uploads WHERE country = ? LIMIT 1').get(country);
  // 每条完整路径的计数累加到它的每一级前缀上
  const prefixes = (path) => {
    const parts = String(path || '').split(' > ').map(s => s.trim()).filter(Boolean);
    return parts.length ? parts.map((_, i) => parts.slice(0, i + 1).join(' > ')) : [''];
  };
  const agg = new Map();
  const slot = (k) => {
    if (!agg.has(k)) agg.set(k, { total: 0, in_stock: 0, fam: new Set(), famStock: new Set() });
    return agg.get(k);
  };
  if (hasMaster) {
    // 按 (分类, 产品) 分组：同一 F-SKU 算一个产品（没有 F-SKU 的单品用 s:SKU），子体有一个有货这个产品就算有货
    const rows = db.prepare(`
      SELECT m.category_path AS path, COALESCE(m.family, 's:' || m.sku) AS fk,
             COUNT(*) AS total, SUM(p.stock > 0) AS in_stock
      FROM dropxl_products p
      JOIN country_master_skus m ON m.country = p.country AND m.sku = p.code
      WHERE p.country = ?
      GROUP BY 1, 2
    `).all(country);
    for (const r of rows) {
      for (const k of prefixes(r.path)) {
        const a = slot(k);
        a.total += r.total;
        a.in_stock += r.in_stock || 0;
        a.fam.add(r.fk);
        if (r.in_stock) a.famStock.add(r.fk);
      }
    }
  } else {
    const rows = db.prepare(`
      SELECT REPLACE(p.category_path, '/', ' > ') AS path, COUNT(*) AS total, SUM(p.stock > 0) AS in_stock
      FROM dropxl_products p WHERE p.country = ? GROUP BY 1
    `).all(country);
    for (const r of rows) {
      for (const k of prefixes(r.path)) {
        const a = slot(k);
        a.total += r.total;
        a.in_stock += r.in_stock || 0;
      }
    }
  }
  const del = db.prepare('DELETE FROM product_category_stats WHERE country = ?');
  // 没有总表的国家没有父子信息，families 留空（产品展示按 SKU 显示）
  const ins = db.prepare(`INSERT INTO product_category_stats (country, category, total, in_stock, families, families_in_stock)
                          VALUES (?, ?, ?, ?, ?, ?)`);
  db.transaction(() => {
    del.run(country);
    for (const [k, a] of agg) {
      ins.run(country, k, a.total, a.in_stock, hasMaster ? a.fam.size : null, hasMaster ? a.famStock.size : null);
    }
  })();
  // 分类表里查不到的分类，按同一 SKU 在其它国家的分类译名补（出错不影响计数）
  try {
    const r = learnCategoryZh(db, country);
    if (r.missing) console.log(`[category-zh] ${country} 缺译名 ${r.missing} 条路径，自动对齐 ${r.learned} 个分类`);
  } catch (e) { console.error('[category-zh] 自动对齐失败', country, e.message); }
}

module.exports = { refreshCategoryStats };
