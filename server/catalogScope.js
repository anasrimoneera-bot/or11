const db = require('./db');

// 产品展示的筛选范围（国家 / 分类 / 有库存 / 关键词 / 店铺未上架）。
// 商品列表、计数、「选中整个分类生成选品码」共用这一份，保证三者口径一致。
const Q_HAS_MASTER = db.prepare('SELECT 1 FROM country_master_uploads WHERE country = ? LIMIT 1');

// 同一 F-SKU 的子体算一个产品；没有 F-SKU 的单品自己算一个
const FAMILY_KEY = "COALESCE(m.family, 's:' || m.sku)";
// m2 排在 m 前面（与列表的 ORDER BY CAST(sku AS INTEGER), sku 同一个顺序）
const SKU_BEFORE = '(CAST(m2.sku AS INTEGER) < CAST(m.sku AS INTEGER) OR (CAST(m2.sku AS INTEGER) = CAST(m.sku AS INTEGER) AND m2.sku < m.sku))';
// 子查询固定先按 F-SKU 找同组子体、再逐个查库存表：不固定的话没有统计信息时可能整国扫描，每行一次
const FAMILY_MEMBERS = `FROM country_master_skus m2 INDEXED BY idx_master_family
  CROSS JOIN dropxl_products p2 ON p2.country = m2.country AND p2.code = m2.sku`;
const unlistedCond = (keyExpr) => `NOT EXISTS (SELECT 1 FROM store_listed_skus s WHERE s.user_id = ? AND s.shop = ? AND s.country = ? AND s.code = ${keyExpr})`;

// 筛选条件（不含「店铺未上架」）。m / p 是表别名，子查询里用 m2 / p2 写同一套条件。
// 分类条件写成 x.category = ? 才能走对应排序索引。
function scopeConds(country, hasMaster, opts, m = 'm', p = 'p') {
  const { q = '', category = null, inStock = false } = opts;
  const t = hasMaster ? m : p;
  const conds = [`${t}.country = ?`];
  const args = [country];
  if (category === '') conds.push(`(${t}.category IS NULL OR ${t}.category = '')`);
  else if (category !== null) {
    // 任意一级分类：第一级用 x.category = ? 走排序索引，更深层级再按分类路径前缀过滤
    const parts = category.split(' > ');
    conds.push(`${t}.category = ?`); args.push(parts[0]);
    if (parts.length > 1) {
      const pathExpr = hasMaster ? `${m}.category_path` : `REPLACE(${p}.category_path, '/', ' > ')`;
      conds.push(`(${pathExpr} = ? OR substr(${pathExpr}, 1, ?) = ?)`);
      args.push(category, category.length + 3, `${category} > `);
    }
  }
  if (inStock) conds.push(`${p}.stock > 0`);
  if (q) {
    conds.push(hasMaster ? `(${m}.sku LIKE ? OR ${m}.title LIKE ?)` : `(${p}.code LIKE ? OR ${p}.name LIKE ?)`);
    args.push(`%${q}%`, `%${q}%`);
  }
  return { conds, args };
}

// opts: { q, category (null=全部, ''=其他), inStock, userId, store, unlisted }
function buildScope(country, opts = {}) {
  const { userId = null, store = '', unlisted = false } = opts;
  // 有总表：以总表为主表（白名单 + 资料 + 分类），JOIN 库存表取库存/价格；
  // 没总表：直接查库存表（API 同步的名称/分类）。
  const hasMaster = !!Q_HAS_MASTER.get(country);
  const t = hasMaster ? 'm' : 'p';
  const key = hasMaster ? 'm.sku' : 'p.code';
  const { conds, args } = scopeConds(country, hasMaster, opts);
  const join = hasMaster ? 'FROM country_master_skus m JOIN dropxl_products p ON p.country = m.country AND p.code = m.sku' : 'FROM dropxl_products p';

  // 只看某店铺未上架：按主键逐行查已上架表（只在分页取当前页时用，走索引）
  const withStore = !!(userId && store);
  const fullConds = [...conds];
  const fullArgs = [...args];
  if (withStore && unlisted) {
    fullConds.push(unlistedCond(key));
    fullArgs.push(userId, store, country);
  }

  // 按父子关系合并（只有总表国家有 F-SKU）：同一组子体在本范围内只留排在最前的那个当代表。
  // 「未上架」也算进范围：只看未上架时，组里有一个没上架这组就显示。
  let family = null;
  if (hasMaster) {
    const sub = scopeConds(country, true, opts, 'm2', 'p2');
    const headConds = [...sub.conds];
    const headArgs = [...sub.args];
    if (withStore && unlisted) {
      headConds.push(unlistedCond('m2.sku'));
      headArgs.push(userId, store, country);
    }
    family = {
      key: FAMILY_KEY,
      // 取当前页：主表固定按排序索引走在前面（CROSS JOIN），代表行判断放在 WHERE 里逐行查同组子体
      pageFrom: `FROM country_master_skus m CROSS JOIN dropxl_products p ON p.country = m.country AND p.code = m.sku
        WHERE ${fullConds.join(' AND ')}
          AND (m.family IS NULL OR NOT EXISTS (SELECT 1 ${FAMILY_MEMBERS} WHERE m2.family = m.family AND ${SKU_BEFORE} AND ${headConds.join(' AND ')}))`,
      pageArgs: [...fullArgs, ...headArgs],
      // 本范围内该店铺子体全都已上架的产品数：从已上架表出发（行数 = 该店铺上架数），不扫整个分类
      fullyListedSql: withStore
        ? `SELECT COUNT(*) AS c FROM (
             SELECT m.family AS fam, COUNT(*) AS n
             FROM store_listed_skus s
             JOIN country_master_skus m ON m.country = s.country AND m.sku = s.code
             JOIN dropxl_products p ON p.country = m.country AND p.code = m.sku
             WHERE s.user_id = ? AND s.shop = ? AND s.country = ? AND ${conds.join(' AND ')}
             GROUP BY ${FAMILY_KEY}
           ) t
           WHERE t.fam IS NULL OR t.n >= (SELECT COUNT(*) ${FAMILY_MEMBERS} WHERE m2.family = t.fam AND ${sub.conds.join(' AND ')})`
        : null,
      fullyListedArgs: withStore ? [userId, store, country, ...args, ...sub.args] : null,
    };
  }
  return {
    hasMaster, t, key, join,
    conds, args, // 不含「未上架」条件
    from: `${join} WHERE ${fullConds.join(' AND ')}`,
    fromArgs: fullArgs,
    family,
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

module.exports = { buildScope, Q_HAS_MASTER, FAMILY_KEY };
