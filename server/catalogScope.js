const db = require('./db');

// 产品展示的筛选范围（国家 / 分类 / 有库存 / 关键词 / 店铺未上架）。
// 商品列表、计数、「选中整个分类生成选品码」共用这一份，保证三者口径一致。
const Q_HAS_MASTER = db.prepare('SELECT 1 FROM country_master_uploads WHERE country = ? LIMIT 1');

// opts: { q, category (null=全部, ''=其他), inStock, userId, store, unlisted }
function buildScope(country, opts = {}) {
  const { q = '', category = null, inStock = false, userId = null, store = '', unlisted = false } = opts;
  // 有总表：以总表为主表（白名单 + 资料 + 分类），JOIN 库存表取库存/价格；
  // 没总表：直接查库存表（API 同步的名称/分类）。分类条件写成 x.category = ? 才能走对应排序索引。
  const hasMaster = !!Q_HAS_MASTER.get(country);
  const t = hasMaster ? 'm' : 'p';
  const key = hasMaster ? 'm.sku' : 'p.code';
  const conds = [`${t}.country = ?`];
  const args = [country];
  if (category === '') conds.push(`(${t}.category IS NULL OR ${t}.category = '')`);
  else if (category !== null) {
    // 任意一级分类：第一级用 x.category = ? 走排序索引，更深层级再按分类路径前缀过滤
    const parts = category.split(' > ');
    conds.push(`${t}.category = ?`); args.push(parts[0]);
    if (parts.length > 1) {
      const pathExpr = hasMaster ? 'm.category_path' : "REPLACE(p.category_path, '/', ' > ')";
      conds.push(`(${pathExpr} = ? OR substr(${pathExpr}, 1, ?) = ?)`);
      args.push(category, category.length + 3, `${category} > `);
    }
  }
  if (inStock) conds.push('p.stock > 0');
  if (q) {
    conds.push(hasMaster ? '(m.sku LIKE ? OR m.title LIKE ?)' : '(p.code LIKE ? OR p.name LIKE ?)');
    args.push(`%${q}%`, `%${q}%`);
  }
  const join = hasMaster ? 'FROM country_master_skus m JOIN dropxl_products p ON p.country = m.country AND p.code = m.sku' : 'FROM dropxl_products p';

  // 只看某店铺未上架：按主键逐行查已上架表（只在分页取当前页时用，走索引）
  const withStore = !!(userId && store);
  const fullConds = [...conds];
  const fullArgs = [...args];
  if (withStore && unlisted) {
    fullConds.push(`NOT EXISTS (SELECT 1 FROM store_listed_skus s WHERE s.user_id = ? AND s.shop = ? AND s.country = ? AND s.code = ${key})`);
    fullArgs.push(userId, store, country);
  }
  return {
    hasMaster, t, key, join,
    conds, args, // 不含「未上架」条件
    from: `${join} WHERE ${fullConds.join(' AND ')}`,
    fromArgs: fullArgs,
    // 本范围内该店铺已上架的数量：从已上架表出发（行数 = 该店铺上架数），不扫整个分类
    listedCountSql: withStore
      ? `SELECT COUNT(*) AS c FROM store_listed_skus s
         ${hasMaster
           ? 'JOIN country_master_skus m ON m.country = s.country AND m.sku = s.code JOIN dropxl_products p ON p.country = m.country AND p.code = m.sku'
           : 'JOIN dropxl_products p ON p.country = s.country AND p.code = s.code'}
         WHERE s.user_id = ? AND s.shop = ? AND s.country = ? AND ${conds.join(' AND ')}`
      : null,
    listedCountArgs: withStore ? [userId, store, country, ...args] : null,
  };
}

module.exports = { buildScope, Q_HAS_MASTER };
