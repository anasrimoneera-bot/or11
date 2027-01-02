// DropHR（HomeRoots）后台任务（主进程）：Feed 文件导入（子进程）、订单状态同步、定时调度。
// 产品数据（价格 / 库存 / 资料 / 分类 / 父子）只从上传的 Feed 文件来；API 只用来推送订单和查订单状态 / 跟踪号。
const path = require('path');
const { fork } = require('child_process');
const db = require('./db');
const hr = require('./homeroots');
const { getSetting, setSetting } = require('./settings');
const { refundOrderBalance } = require('./orderRefund');

const ORDER_INTERVAL_MS = Number(process.env.HOMEROOTS_ORDER_SYNC_INTERVAL_MS) || 30 * 60 * 1000; // 多久查一次订单状态
let job = null; // Feed 导入：{ startedAt, startedBy, files: [名字], file, kind, rows }

const lastOf = (key) => { try { return JSON.parse(getSetting(key) || 'null'); } catch { return null; } };

function status() {
  const counts = db.prepare(`SELECT COUNT(*) AS total, IFNULL(SUM(stock > 0), 0) AS in_stock FROM homeroots_products WHERE ${hr.shown()}`).get();
  return {
    running: job, last: lastOf('homeroots_last_feed'), orders: lastOf('homeroots_last_order_sync'),
    feed_at: getSetting('homeroots_feed_at') || null, ...counts,
  };
}

// 导入上传的 Feed 文件（可以一次传 1~4 个）：files = [{ path, name, gz }]，导完子进程会删掉这些临时文件
function startFeedImport(files, startedBy) {
  if (job) return Promise.resolve({ skipped: true });
  job = { startedAt: new Date().toISOString(), startedBy, files: files.map(f => f.name), file: null, kind: null, rows: 0 };
  return new Promise((resolve) => {
    const child = fork(path.join(__dirname, 'workers', 'homerootsFeedImport.js'));
    let result = null;
    child.on('message', (m) => {
      if (m.type === 'progress') Object.assign(job, { file: m.file, kind: m.kind, rows: m.rows });
      else if (m.type === 'done') result = { ok: true, ...m.result };
      else if (m.type === 'error') result = { ok: false, error: m.error, ...(m.result || {}) };
    });
    child.on('exit', (code) => {
      result = result || { ok: false, error: `导入子进程异常退出（${code}）` };
      const run = { ...result, started_at: job.startedAt, finished_at: new Date().toISOString(), started_by: startedBy };
      setSetting('homeroots_last_feed', JSON.stringify(run));
      if (!run.ok) console.error('[homeroots] Feed 导入失败：', run.error);
      job = null;
      resolve(run);
    });
    child.send({ type: 'start', files });
  });
}

// 已推送、还没完结的 DropHR 订单：按 PO（= 订单号）查 HomeRoots 的状态和跟踪号
const updOrder = db.prepare(`
  UPDATE purchase_orders SET status = ?, tracking_no = CASE WHEN ? <> '' THEN ? ELSE tracking_no END,
    shipping_carrier = CASE WHEN ? <> '' THEN ? ELSE shipping_carrier END, updated_at = CURRENT_TIMESTAMP
  WHERE id = ?
`);
async function syncOrders() {
  if (!hr.hasApi()) return { checked: 0 };
  const orders = db.prepare(`SELECT id, user_id, order_no, status FROM purchase_orders
    WHERE supplier = 'drophr' AND status IN ('pending_shipment', 'shipped') AND COALESCE(dropxl_order_id, '') <> ''`).all();
  let updated = 0, failed = 0;
  for (const o of orders) {
    try {
      const rows = (await hr.orderStatus(o.order_no))?.data;
      const r = Array.isArray(rows) ? rows[0] : rows;
      if (!r) continue;
      const tracking = String(r.shipping_details?.shipping_tracking || '').trim();
      const carrier = String(r.shipping_details?.carrier || '').trim();
      let next = hr.mapOrderStatus(r.status) || o.status;
      if (next === 'pending_shipment' && tracking) next = 'shipped';
      // 已发货的不会因为接口返回「处理中」之类退回待发货
      if (o.status === 'shipped' && next === 'pending_shipment') next = 'shipped';
      db.transaction(() => {
        updOrder.run(next, tracking, tracking, carrier, carrier, o.id);
        if (next === 'cancelled') refundOrderBalance(o, '供应商取消订单退款');
      })();
      if (next !== o.status || tracking) updated++;
    } catch (e) {
      failed++;
      if (failed <= 3) console.warn(`[homeroots] 订单 ${o.order_no} 状态查询失败：${e.message}`);
    }
    await new Promise(r => setTimeout(r, 500));
  }
  const run = { checked: orders.length, updated, failed, finished_at: new Date().toISOString() };
  setSetting('homeroots_last_order_sync', JSON.stringify(run));
  return run;
}

// 启动后 2 分钟查第一次订单状态，之后每 ORDER_INTERVAL_MS 一次（配了 Token、开了自动同步才查）
function startScheduler() {
  const tick = async () => {
    if (hr.config().enabled && hr.hasApi()) {
      try { await syncOrders(); } catch (e) { console.error('[homeroots] 订单状态同步失败：', e.message); }
    }
    setTimeout(tick, ORDER_INTERVAL_MS);
  };
  setTimeout(tick, 2 * 60 * 1000);
}

const running = () => !!job;

module.exports = { status, running, startFeedImport, syncOrders, startScheduler };
