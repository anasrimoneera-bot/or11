// 给订单列表当前页的订单附上 SKU 列表（skus）和亚马逊 ASIN 列表（asins），
// 前端据此一键跳转到产品展示的商品详情页 / 对应亚马逊站点的商品页（所有状态都有）。
// 只查当前页的订单，按 order_id 索引一次性取回，不做相关子查询。
const db = require('./db');

function attachOrderSkus(rows) {
  const ids = rows.map(r => r.id);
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
  for (const r of rows) {
    if (skus.has(r.id)) r.skus = skus.get(r.id);
    if (asins.has(r.id)) r.asins = asins.get(r.id);
  }
  return rows;
}

module.exports = { attachOrderSkus };
