// 供应商接口按来源 IP 限速，不是按账号：实测 6 个国家的账号同时各 1 秒/次，十几秒（约 60 次请求）后一起 503。
// 所有商品同步子进程共用这一个节奏（在主进程里）：子进程每次请求前要一个时间片（见 adminProducts.runCountryApiSync），
// 按顺序每 interval 毫秒放行一个。供应商返回 503 / 429 时所有国家一起暂停，之后的间隔放慢 20%（最多 3 秒），
// 直到这轮同步结束；空闲 10 分钟以上（下一轮同步）重新从基础间隔开始。
const BASE_INTERVAL_MS = Number(process.env.SUPPLIER_MIN_INTERVAL_MS) || 1000;
const MAX_INTERVAL_MS = Math.max(BASE_INTERVAL_MS, 3000);
const IDLE_RESET_MS = 10 * 60 * 1000;

let interval = BASE_INTERVAL_MS;
let nextAt = 0;
let pausedUntil = 0;
let lastRequestAt = 0;
let timer = null;
const waiting = [];

function pump() {
  timer = null;
  if (!waiting.length) return;
  const wait = nextAt - Date.now();
  if (wait > 0) { timer = setTimeout(pump, wait); return; }
  nextAt = Date.now() + interval;
  waiting.shift()();
  if (waiting.length) timer = setTimeout(pump, interval);
}

// 排队等时间片，轮到时调用 go()
function request(go) {
  const now = Date.now();
  if (now - lastRequestAt > IDLE_RESET_MS) interval = BASE_INTERVAL_MS;
  lastRequestAt = now;
  waiting.push(go);
  if (!timer) pump();
}

// 供应商限速：所有国家暂停 ms 毫秒，之后放慢。同一次限速里几个国家一起报 503，只放慢一次
function pause(ms) {
  const now = Date.now();
  const until = now + (Number(ms) || 0);
  if (now >= pausedUntil) {
    interval = Math.min(MAX_INTERVAL_MS, Math.round(interval * 1.2));
    console.warn(`[supplier-pacer] 供应商限速，全部暂停 ${Math.round(ms / 1000)}s，之后每 ${interval}ms 一次请求`);
  }
  pausedUntil = Math.max(pausedUntil, until);
  nextAt = Math.max(nextAt, until);
  if (timer) { clearTimeout(timer); timer = null; }
  pump();
}

module.exports = { request, pause, intervalMs: () => interval };
