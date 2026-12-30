// 推送订单到供应商（DropXL）的共享逻辑：确认采购、管理员手动推送共用。
// 订单提交时只在本地入库（待采购），点击「确认采购」时才推送，避免不能采购的订单被误下到供应商。
const db = require('./db');
const dropxl = require('./dropxl');
const homeroots = require('./homeroots');
const { buildDropxlPayload } = require('./dropxlPayload');
const { stripBrand } = require('./sanitize');

const updatePush = db.prepare(`
  UPDATE purchase_orders
  SET dropxl_order_id = ?, dropxl_push_status = ?, dropxl_push_error = ?, dropxl_pushed_at = CURRENT_TIMESTAMP
  WHERE id = ?
`);

// DropHR 订单推送到 HomeRoots；供应商单号（发票号）同样记在 dropxl_order_id
async function pushHomerootsOrder(order) {
  if (!homeroots.hasApi()) throw new Error('DropHR（HomeRoots）尚未配置 API Token，请到「系统设置」配置后再推送');
  const shipping = db.prepare('SELECT * FROM purchase_order_shipping WHERE order_id = ?').get(order.id);
  if (!shipping) throw new Error('缺少买家收货地址，无法推送');
  const items = db.prepare('SELECT sku, quantity FROM purchase_order_items WHERE order_id = ?').all(order.id);
  if (!items.length) throw new Error('订单无商品明细，无法推送');
  try {
    const id = await homeroots.pushOrder(order, shipping, items);
    updatePush.run(id, 'success', null, order.id);
    return id;
  } catch (e) {
    const msg = String(e.message || e);
    updatePush.run(order.dropxl_order_id || null, 'failed', msg.slice(0, 500), order.id);
    throw new Error('推送供应商失败：' + msg);
  }
}

// 推送单个订单；成功返回供应商订单号，失败记录错误并抛出（错误信息可直接展示给用户）
async function pushOrderToSupplier(order) {
  if (order.supplier === 'drophr') return pushHomerootsOrder(order);
  if (!dropxl.hasSupplierApi(order.country)) {
    throw new Error(`${order.country || '该国家'}尚未对接供应商 API，请导出采购模板到供应商后台手动下单`);
  }
  const shipping = db.prepare('SELECT * FROM purchase_order_shipping WHERE order_id = ?').get(order.id);
  if (!shipping) throw new Error('缺少买家收货地址，无法推送');
  const items = db.prepare('SELECT sku, quantity FROM purchase_order_items WHERE order_id = ?').all(order.id);
  if (!items.length) throw new Error('订单无商品明细，无法推送');
  try {
    const resp = await dropxl.createOrder(buildDropxlPayload(order.order_no, shipping, items), order.country);
    const id = resp?.order?.id || resp?.id || null;
    updatePush.run(id ? String(id) : null, 'success', null, order.id);
    return id;
  } catch (e) {
    const msg = stripBrand(String(e.message || e));
    updatePush.run(order.dropxl_order_id || null, 'failed', msg.slice(0, 500), order.id);
    const err = new Error('推送供应商失败：' + msg);
    err.orderingDisabled = /ordering is disabled/i.test(String(e.message || ''));
    throw err;
  }
}

// 确认采购前确保已推送：已推送成功过（有供应商单号）的历史订单不重复推送；
// 未对接供应商 API 的国家不推送，直接确认（由管理员导出采购模板手动下单）；
// 供应商账号被禁用下单（Ordering is disabled）时同样放行确认，推送失败原因已记录在订单上供管理员手动下单
async function ensurePushed(order) {
  if (order.dropxl_order_id) return order.dropxl_order_id;
  // DropHR 没配 Token 时同样放行确认，由管理员到 HomeRoots 后台手动下单
  if (order.supplier === 'drophr') return homeroots.hasApi() ? pushHomerootsOrder(order) : null;
  if (!dropxl.hasSupplierApi(order.country)) return null;
  try {
    return await pushOrderToSupplier(order);
  } catch (e) {
    if (e.orderingDisabled) return null;
    throw e;
  }
}

// 同一用户的确认采购串行执行：推送是异步的，防止重复点击把同一订单推两次，
// 或同一用户并发确认多单时余额检查与扣款之间被插队导致超扣
const locks = new Set();
async function withUserLock(userId, fn) {
  const key = String(userId);
  if (locks.has(key)) {
    const err = new Error('该用户有订单正在确认采购中，请稍后再试');
    err.status = 409;
    throw err;
  }
  locks.add(key);
  try { return await fn(); } finally { locks.delete(key); }
}

module.exports = { pushOrderToSupplier, ensurePushed, withUserLock };
