// 订单状态/跟踪号同步子进程：调 DropXL listOrders 分页拉取 + 更新 purchase_orders。
// 独立进程运行，与主服务隔离 —— DropXL 慢/超时再久也只占本子进程，主服务不被阻塞。
//
// 由 routes/admin.js 通过 child_process.fork 启动，IPC 通信：
//   收到 { type:'start', sinceDays, country }
//   回发 { type:'done', result:{total,updated,not_found,since} } / { type:'error', error }
const db = require('../db');
const dropxl = require('../dropxl');
const { refundOrderBalance } = require('../orderRefund');

function mapStatus(s) {
  if (!s) return 'pending_shipment';
  const v = String(s).toLowerCase();
  if (v.includes('ship') || v.includes('sent')) return 'shipped';
  if (v.includes('cancel')) return 'cancelled';
  if (v.includes('refund')) return 'refunded';
  if (v.includes('complete') || v.includes('delivered')) return 'completed';
  if (v.includes('temporary') || v.includes('draft')) return 'pending_purchase';
  return 'pending_shipment';
}

// 供应商状态仍是处理中（映射为待发货）但订单已有跟踪号时，按已发货处理（见下方 SQL 的 CASE）
// DropXL 列表返回的订单 id 形如 "B2BDS15810358"(带前缀)，而本地 dropxl_order_id
// 可能存的是纯数字 "15810358"(下单接口返回的) 或带前缀(历史导入的)。所以按两种形式都匹配，
// 否则前缀对不上 → 永远命不中 → 跟踪号/状态同步不进来(踩过的坑)。
const byId = db.prepare(`
  UPDATE purchase_orders
  SET status = CASE WHEN ? = 'pending_shipment' AND COALESCE(NULLIF(?, ''), tracking_no, '') <> '' THEN 'shipped' ELSE ? END,
      tracking_no = CASE WHEN ? <> '' THEN ? ELSE tracking_no END,
      shipping_carrier = CASE WHEN ? <> '' THEN ? ELSE shipping_carrier END,
      updated_at = CURRENT_TIMESTAMP
  WHERE dropxl_order_id = ? OR dropxl_order_id = ?
`);
const byRef = db.prepare(`
  UPDATE purchase_orders
  SET status = CASE WHEN ? = 'pending_shipment' AND COALESCE(NULLIF(?, ''), tracking_no, '') <> '' THEN 'shipped' ELSE ? END,
      tracking_no = CASE WHEN ? <> '' THEN ? ELSE tracking_no END,
      shipping_carrier = CASE WHEN ? <> '' THEN ? ELSE shipping_carrier END,
      dropxl_order_id = ?, updated_at = CURRENT_TIMESTAMP
  WHERE order_no = ? AND COALESCE(dropxl_order_id, '') = ''
`);

// 即将被供应商状态改成「已取消」、此前未取消的本地订单（用于取消后自动退款）
const activeOrders = db.prepare(`
  SELECT id, user_id, order_no FROM purchase_orders
  WHERE (dropxl_order_id IN (?, ?) OR (order_no = ? AND COALESCE(dropxl_order_id, '') = '')) AND status <> 'cancelled'
`);

async function run(msg) {
  const { sinceDays = 90, country = null } = msg;
  const send = (m) => { if (process.send) process.send(m); };
  try {
    const since = new Date(Date.now() - sinceDays * 86400 * 1000).toISOString().slice(0, 10);
    const PAGE = 500;
    const RATE_MS = 1100;
    const MAX_PAGES = 200;
    // 供应商的订单接口不认 offset / limit（每次都返回日期范围内的全部订单）：
    // 只按「这一页没有新订单」判断拉完，否则订单多于 500 个的国家会一直重复拉同一批，直到接口报错
    const seen = new Set();
    let offset = 0, totalFetched = 0, updated = 0, notFound = 0, pages = 0;
    while (true) {
      const data = await dropxl.listOrders({ submitted_at_gteq: since, limit: PAGE, offset }, country);
      const wraps = Array.isArray(data) ? data : (data?.orders || data?.items || []);
      if (wraps.length === 0) break;
      let fresh = 0;
      for (const wrap of wraps) {
        const o = wrap?.order || wrap;
        const rawId = String(o.id || o.order_id || '').trim();
        if (!rawId || seen.has(rawId)) continue;
        seen.add(rawId);
        fresh++;
        // 末尾数字段：去掉 "B2BDS" 前缀拿到纯数字核心(注意不能用 \D 全删，"B2BDS" 里的 2 会混进来)
        const numId = (rawId.match(/\d+$/) || [''])[0] || rawId;
        const ref = String(o.customer_order_reference || '').trim();
        const tracking = o.shipping_tracking || o.tracking_number || o.tracking || '';
        const carrier = o.shipping_option_name || o.shipping_carrier || o.carrier_name || o.carrier || '';
        const status = mapStatus(o.status_order_name || o.status);
        // 供应商把订单取消时，本地转为已取消并自动退回采购扣款（只对此前未取消的订单）
        const wasActive = status === 'cancelled'
          ? activeOrders.all(rawId, numId, ref)
          : [];
        let r = byId.run(status, tracking, status, tracking, tracking, carrier, carrier, rawId, numId);
        if (r.changes === 0 && ref) r = byRef.run(status, tracking, status, tracking, tracking, carrier, carrier, rawId, ref);
        for (const ord of wasActive) refundOrderBalance(ord, '供应商取消订单退款');
        if (r.changes > 0) updated++; else notFound++;
      }
      totalFetched += fresh;
      if (!fresh || wraps.length < PAGE || ++pages >= MAX_PAGES) break;
      offset += PAGE;
      await new Promise(r => setTimeout(r, RATE_MS));
    }
    send({ type: 'done', result: { total: totalFetched, updated, not_found: notFound, since } });
    process.exit(0);
  } catch (e) {
    send({ type: 'error', error: String(e.message || e) });
    process.exit(1);
  }
}

process.on('message', (msg) => { if (msg && msg.type === 'start') run(msg); });
