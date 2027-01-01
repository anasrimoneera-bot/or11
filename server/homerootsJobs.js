// DropHR（HomeRoots）后台任务（主进程）：产品同步子进程的启动 / 进度，订单状态同步，定时调度。
// 和 DropLJ 的自动同步（scheduler.js）分开跑：供应商不同，限速互不影响，HomeRoots 慢也不拖累 DropLJ。
const path = require('path');
const { fork } = require('child_process');
const db = require('./db');
const hr = require('./homeroots');
const { getSetting, setSetting } = require('./settings');
const { refundOrderBalance } = require('./orderRefund');

// 一次同步跑完后隔多久再跑（每次只查到期的产品：有库存的 2 小时、缺货的 1 天，所以隔得短也不会白查）
const INTERVAL_MS = Number(process.env.HOMEROOTS_SYNC_INTERVAL_MS) || 30 * 60 * 1000;
let job = null; // { status, startedAt, startedBy, list, inventory, rate, avg_ms, concurrency }

function lastRun() {
  try { return JSON.parse(getSetting('homeroots_last_sync') || 'null'); } catch { return null; }
}

function status() {
  const counts = db.prepare('SELECT COUNT(*) AS total, IFNULL(SUM(stock > 0), 0) AS in_stock FROM homeroots_products').get();
  return { running: job, last: lastRun(), ...counts };
}

// 跑一轮：产品同步（子进程）→ 订单状态同步；同一时间只跑一轮
function startSync(startedBy = 'scheduler') {
  if (job) return Promise.resolve({ skipped: true });
  if (!hr.hasApi()) return Promise.resolve({ skipped: true, reason: '未配置 HomeRoots Token' });
  job = { status: 'running', startedAt: new Date().toISOString(), startedBy, list: null, inventory: null };
  return new Promise((resolve) => {
    const child = fork(path.join(__dirname, 'workers', 'homerootsSync.js'));
    let result = null;
    child.on('message', (m) => {
      // 列表和价格库存同时跑：两边的进度 + 速度（次 / 分钟）、平均每个请求多久、当前并发
      if (m.type === 'progress') Object.assign(job, { list: m.list, inventory: m.inventory, rate: m.rate, avg_ms: m.avg_ms, concurrency: m.concurrency });
      else if (m.type === 'done') result = { ok: true, ...m.result };
      else if (m.type === 'error') result = { ok: false, error: m.error };
    });
    child.on('exit', async (code) => {
      result = result || { ok: false, error: `同步子进程异常退出（${code}）` };
      try { result.orders = await syncOrders(); } catch (e) { result.orders = { error: e.message }; }
      const run = { ...result, started_at: job.startedAt, finished_at: new Date().toISOString(), started_by: startedBy };
      setSetting('homeroots_last_sync', JSON.stringify(run));
      if (!run.ok) console.error('[homeroots] 同步失败：', run.error);
      job = null;
      resolve(run);
    });
    child.send({ type: 'start' });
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
  return { checked: orders.length, updated, failed };
}

// 启动后 2 分钟跑第一轮；每轮跑完隔 INTERVAL_MS 再跑；系统设置里关掉自动同步就只在手动点时跑
function startScheduler() {
  const tick = async () => {
    if (hr.config().enabled && hr.hasApi()) {
      try { await startSync('scheduler'); } catch (e) { console.error('[homeroots] 定时同步失败：', e.message); }
    }
    setTimeout(tick, INTERVAL_MS);
  };
  setTimeout(tick, 2 * 60 * 1000);
}

module.exports = { status, startSync, syncOrders, startScheduler };
