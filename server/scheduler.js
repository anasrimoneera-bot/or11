// 自动同步调度器
// 每 6 小时跑一次：
//   1. 所有已配置 token 的国家做商品库存 API 同步（几个国家同时跑，请求由 supplierPacer 统一限速）
//   2. 用每个国家凭据同步该国订单的发货状态/跟踪号
//
// 状态写到内存 lastRun，供 GET /admin/auto-sync-status 查询给店主看
//
// 单例锁 busy 防止 6 小时窗口内人手动触发同步后又自动跑撞车

const db = require('./db');
const { getSetting, setSetting } = require('./settings');

const INTERVAL_MS = 6 * 3600 * 1000;
// 同时同步商品的国家数。供应商按来源 IP 限速，所有国家的请求由 supplierPacer 统一排队（默认 1 秒 1 次），
// 同时跑只是让请求不空等（一页要 1-3 秒）；至少 3 个才能把 1 秒 1 次用满
const PRODUCT_SYNC_CONCURRENCY = Math.max(1, Number(process.env.PRODUCT_SYNC_CONCURRENCY) || 6);
const FIRST_RUN_DELAY_MS = 60 * 1000;  // 全新部署(从未跑过)时，启动 1 分钟后初始化一次
const LAST_RUN_KEY = 'auto_sync_last_run_at'; // 持久化上次运行时间，重启不丢，按真实间隔调度

let busy = false;
let lastRun = null;     // { started_at, finished_at, ok, ... } 仅本进程内详细结果，重启丢失
let schedTimer = null;
let schedulerStarted = false;

function getPersistedLastRunAt() {
  return getSetting(LAST_RUN_KEY) || null;
}

function getStatus() {
  // next_run 基于持久化的上次运行时间算，重启后依然准确
  const baseTime = lastRun?.finished_at || getPersistedLastRunAt();
  return {
    busy,
    interval_hours: INTERVAL_MS / 3600000,
    next_run_at: baseTime
      ? new Date(new Date(baseTime).getTime() + INTERVAL_MS).toISOString()
      : null,
    last_run_at: baseTime || null,  // 上次运行时间（持久化，跨重启）
    last_run: lastRun,              // 上次运行详细结果（仅本进程内，重启后为 null）
  };
}

async function runOnce(reason = 'scheduled') {
  if (busy) {
    console.log(`[scheduler] skip (${reason}): previous run still in progress`);
    return null;
  }
  busy = true;
  const startedAt = new Date().toISOString();
  console.log(`[scheduler] ===== auto-sync started (${reason}) at ${startedAt} =====`);
  const result = { started_at: startedAt, reason, ok: true, fx: null, products: [], orders: [] };

  // 延迟 require 避免循环依赖（adminProducts 在 server 启动末尾才 require 完）
  const adminProducts = require('./routes/adminProducts');
  const adminRoute = require('./routes/admin');
  const fx = require('./fx');
  const { runCountryApiSync, apiSyncJobs } = adminProducts;
  const { syncOrdersFromDropxl } = adminRoute;

  try {
    // 0) 实时汇率拉取（聚合数据），写入各国亚马逊汇率；采购汇率自动 ×1.012 推导
    try {
      result.fx = await fx.refreshAmazonRates(reason);
      if (result.fx.ok) console.log(`[scheduler] 汇率已更新: ${result.fx.updated.map(u => `${u.currency}=${u.rate}`).join(', ')}`);
      else console.warn('[scheduler] 汇率更新未全部成功:', result.fx.error || JSON.stringify(result.fx.errors));
    } catch (e) {
      result.fx = { ok: false, error: String(e.message || e) };
      console.error('[scheduler] 汇率更新异常:', e.message);
    }

    // 1) 商品库存 API 同步：最多 PRODUCT_SYNC_CONCURRENCY 个国家同时跑（每国一个子进程，每国约 1120 页）
    const accounts = db.prepare(`
      SELECT country FROM dropxl_accounts
      WHERE enabled = 1 AND token IS NOT NULL AND length(token) > 0
      ORDER BY country
    `).all();
    console.log(`[scheduler] sync products for ${accounts.length} countries (${PRODUCT_SYNC_CONCURRENCY} at a time):`, accounts.map(a => a.country).join(','));
    const syncCountry = async (country) => {
      // 该国如有手动同步任务在跑，则跳过（让手动任务完成）
      const existing = apiSyncJobs.get(country);
      if (existing?.status === 'running' || existing?.status === 'pending') {
        console.log(`[scheduler] skip ${country} products: manual sync in progress`);
        return { country, skipped: true, reason: 'manual job in progress' };
      }
      const job = {
        status: 'running', country, startedBy: 'scheduler',
        startedAt: new Date().toISOString(),
        fetched: 0, upserted: 0, progress: null,
      };
      apiSyncJobs.set(country, job);
      try {
        await runCountryApiSync(country, job);
        const mins = ((Date.now() - new Date(job.startedAt).getTime()) / 60000).toFixed(1);
        console.log(`[scheduler] ${country} products ${job.status} in ${mins} min${job.error ? `: ${job.error}` : ''}`);
        return { country, ok: job.status === 'done', in_stock: job.in_stock, fetched: job.fetched, ...(job.error ? { error: job.error } : {}) };
      } catch (e) {
        console.error(`[scheduler] ${country} products sync failed:`, e.message);
        return { country, ok: false, error: String(e.message || e) };
      }
    };
    const queue = accounts.map(a => a.country);
    const byCountry = new Map();
    await Promise.all(Array.from({ length: Math.min(PRODUCT_SYNC_CONCURRENCY, queue.length) }, async () => {
      while (queue.length) {
        const country = queue.shift();
        byCountry.set(country, await syncCountry(country));
      }
    }));
    for (const { country } of accounts) result.products.push(byCountry.get(country));

    // 2) 订单状态同步：先同步默认 .env 账号，再按 country 串行
    try {
      const r = await syncOrdersFromDropxl({ sinceDays: 90, country: null });
      result.orders.push({ country: 'default', ok: true, ...r });
    } catch (e) {
      result.orders.push({ country: 'default', ok: false, error: String(e.message || e) });
      console.error('[scheduler] default orders sync failed:', e.message);
    }
    for (const { country } of accounts) {
      try {
        const r = await syncOrdersFromDropxl({ sinceDays: 90, country });
        result.orders.push({ country, ok: true, ...r });
      } catch (e) {
        result.orders.push({ country, ok: false, error: String(e.message || e) });
        console.error(`[scheduler] ${country} orders sync failed:`, e.message);
      }
    }
  } catch (e) {
    result.ok = false;
    result.fatal = String(e.message || e);
    console.error('[scheduler] fatal:', e);
  } finally {
    result.finished_at = new Date().toISOString();
    lastRun = result;
    busy = false;
    // 持久化运行时间：重启后据此按真实间隔调度，避免每次重启/部署都重跑一遍
    try { setSetting(LAST_RUN_KEY, result.finished_at); } catch (e) { console.error('[scheduler] 持久化运行时间失败:', e.message); }
    const dur = (new Date(result.finished_at) - new Date(result.started_at)) / 1000;
    console.log(`[scheduler] ===== auto-sync finished in ${dur.toFixed(0)}s, ok=${result.ok} =====`);
    // 每跑完一次（含手动触发）都按新的运行时间安排下一次，避免手动同步后旧定时器提前触发
    if (schedulerStarted) scheduleNext();
  }
  return result;
}

// 距离下次该跑还有多久：基于持久化的上次运行时间，重启不会重置
function msUntilNextRun() {
  const last = getPersistedLastRunAt();
  if (!last) return FIRST_RUN_DELAY_MS; // 从未跑过：启动 1 分钟后初始化一次
  const elapsed = Date.now() - new Date(last).getTime();
  const remaining = INTERVAL_MS - elapsed;
  return remaining > 0 ? remaining : 0;  // 已超期：尽快补跑（下个事件循环）
}

// 自调度：每跑完一次按真实间隔安排下一次（不用固定 setInterval，重启后能续上）
function scheduleNext() {
  if (schedTimer) clearTimeout(schedTimer);
  const delay = msUntilNextRun();
  console.log(`[scheduler] 下次自动同步约在 ${(delay / 60000).toFixed(1)} 分钟后`);
  schedTimer = setTimeout(() => {
    // runOnce 的 finally 会调用 scheduleNext 安排下一次，这里不重复
    runOnce('scheduled').catch(e => console.error('[scheduler] scheduled run failed:', e.message));
  }, delay);
}

function start() {
  schedulerStarted = true;
  console.log(`[scheduler] auto-sync scheduler started; interval = ${INTERVAL_MS / 3600000}h`);
  const last = getPersistedLastRunAt();
  console.log(`[scheduler] 上次运行: ${last || '从未'}`);
  scheduleNext();
}

module.exports = { start, runOnce, getStatus };
