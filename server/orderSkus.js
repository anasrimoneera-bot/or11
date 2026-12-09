// 给订单列表当前页的订单附上 SKU 列表（skus）和亚马逊 ASIN 列表（asins），
// 前端据此一键跳转到产品展示的商品详情页 / 对应亚马逊站点的商品页（所有状态都有）。
// 只查当前页的订单，按 order_id 索引一次性取回，不做相关子查询。
// 另附每个 SKU 的商品主图（sku_images：[{ sku, url }]），订单列表显示缩略图、点击放大：
// 优先销售总表主图，其次供应商商品库图片；两表都按主键 (country, sku) 点查，每页最多几十次，不扫表。
const db = require('./db');

const Q_IMAGE = db.prepare(`
  SELECT COALESCE(
    (SELECT NULLIF(image_url, '') FROM country_master_skus WHERE country = ? AND sku = ?),
    (SELECT NULLIF(image_url, '') FROM dropxl_products WHERE country = ? AND code = ?)
  ) AS url
`);

// idKey / countryKey：行里订单 id 与国家的字段名（售后工单列表用 po_id / po_country）
function attachOrderSkus(rows, { idKey = 'id', countryKey = 'country' } = {}) {
  const ids = [...new Set(rows.map(r => r[idKey]).filter(Boolean))];
  if (!ids.length) return rows;
  const items = db.prepare(`SELECT order_id, sku, asin FROM purchase_order_items WHERE order_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  const skus = new Map();
  const asins = new Map();
  const add = (map, key, v) => {
    v = String(v || '').trim();
    if (!v) return;
    const list = map.get(key) || [];
    if (!list.includes(v)) list.push(v);
    map.set(key, list);
  };
  for (const it of items) { add(skus, it.order_id, it.sku); add(asins, it.order_id, it.asin); }
  const imgCache = new Map();
  const imageOf = (country, sku) => {
    const k = `${country}\u0000${sku}`;
    if (!imgCache.has(k)) imgCache.set(k, Q_IMAGE.get(country, sku, country, sku)?.url || null);
    return imgCache.get(k);
  };
  for (const r of rows) {
    const id = r[idKey];
    if (skus.has(id)) {
      r.skus = skus.get(id);
      r.sku_images = r.skus.map(sku => ({ sku, url: imageOf(r[countryKey], sku) })).filter(x => x.url);
    }
    if (asins.has(id)) r.asins = asins.get(id);
  }
  return rows;
}

module.exports = { attachOrderSkus };
