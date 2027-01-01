// DropHR（HomeRoots），只有美国。产品数据只从 HomeRoots 后台导出的 Feed 文件来（homerootsFeed.js）；
// API（Personal Access Token，Bearer）只用来下单 POST /v1/buyer/orders 和查订单状态 GET /v1/buyer/orders/status?po_number=。
const axios = require('axios');
const db = require('./db');
const { getSetting, setSetting } = require('./settings');

const DEFAULT_BASE = 'https://api.homeroots.co';
const COUNTRY = '美国';
const HR_SKU = /^HR(\d+)$/i;

// ERP 里的 SKU：'HR' + HomeRoots 的 SKU（= API 里的 ocid）
const skuOf = (ocid) => `HR${ocid}`;
const ocidOf = (sku) => { const m = HR_SKU.exec(String(sku || '').trim()); return m ? Number(m[1]) : null; };
const isHrSku = (sku) => ocidOf(sku) != null;

function config() {
  return {
    token: getSetting('homeroots_token') || '',
    base: (getSetting('homeroots_base_url') || DEFAULT_BASE).replace(/\/+$/, ''),
    enabled: getSetting('homeroots_enabled') === '1', // 自动查订单状态
  };
}
const hasApi = () => !!config().token;
// 产品数据只在导入 feed 时变：最近一次导入的记录（成功或中途失败都会更新）当缓存键
const dataVersion = () => getSetting('homeroots_last_feed') || '';
// 产品展示里能看到的 = 在最近的库存价格 feed 里（active）且没被 BOSS 删除；t = 表别名前缀（如 'p.'）
const shown = (t = '') => `${t}active = 1 AND ${t}deleted_at IS NULL`;
// 最近一次删除 / 恢复的时间（分类计数、爆款排名的缓存键）
const deletedVersion = () => getSetting('homeroots_deleted_v') || '';

function client() {
  const { token, base } = config();
  return axios.create({
    baseURL: `${base}/api`,
    // 产品列表一页 50 个带完整描述，HomeRoots 有时 30 秒还没返回
    timeout: Number(process.env.HOMEROOTS_TIMEOUT_MS) || 90000,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
  });
}

// 报错只带状态码和接口返回的提示，不带请求头（里面有 token）
function apiError(e) {
  const d = e.response?.data;
  let msg = (d && (d.message || d.error || (typeof d === 'string' ? d.slice(0, 200) : ''))) || e.message || String(e);
  // 422 时带上哪个参数不对（{ errors: { category_id: ['...'] } }）
  if (d && d.errors && typeof d.errors === 'object') {
    const detail = Object.entries(d.errors).map(([k, v]) => `${k}：${[].concat(v).join(' ')}`).join('；');
    if (detail) msg += `（${detail.slice(0, 300)}）`;
  }
  const auth = e.response && [401, 403].includes(e.response.status) ? '（Token 无效或没有这个接口的权限）' : '';
  const err = new Error(e.response ? `HomeRoots ${e.response.status}：${msg}${auth}` : `HomeRoots 连接失败：${msg}`);
  err.status = e.response?.status;
  // 超时 / 断网（没有响应）、限速、服务器临时故障：等一会儿可以再试；限速时按 Retry-After（秒数或时间）等
  err.retryable = !e.response || [408, 429, 500, 502, 503, 504].includes(e.response.status);
  const ra = e.response?.headers?.['retry-after'];
  if (ra) err.retryAfterMs = Math.min(10 * 60000, Number(ra) >= 0 ? Number(ra) * 1000 : Math.max(0, Date.parse(ra) - Date.now()) || 0) || null;
  return err;
}
const call = (fn) => fn(client()).then(r => r.data, (e) => { throw apiError(e); });

const createOrder = (body) => call(c => c.post('/v1/buyer/orders', body));
const orderStatus = (po) => call(c => c.get('/v1/buyer/orders/status', { params: { po_number: po } }));

// 进货价 = 当前价（促销期内用促销价）+ 运费；没查到过价格返回 null
function costOf(p, today = new Date().toISOString().slice(0, 10)) {
  if (!p || p.price == null) return null;
  const onSale = Number(p.sales_price) > 0 && (!p.sales_start || p.sales_start <= today) && (!p.sales_end || today <= p.sales_end);
  return (onSale ? Number(p.sales_price) : Number(p.price)) + (Number(p.shipping_cost) || 0);
}

// 下单时按 SKU 取单件进货价（不含增值税 / 加价）；产品不在库或还没查到价格时按 0，由管理员核价
const Q_COST = db.prepare('SELECT price, sales_price, sales_start, sales_end, shipping_cost, stock, title, images FROM homeroots_products WHERE ocid = ?');
const firstImage = (imagesJson) => { try { return JSON.parse(imagesJson || '[]')[0] || null; } catch { return null; } };
function product(sku) {
  const ocid = ocidOf(sku);
  return ocid == null ? null : Q_COST.get(ocid) || null;
}
const unitCost = (sku) => costOf(product(sku)) || 0;

// 订单里的商品必须同一个来源：全是 DropHR → 'drophr'；全不是 → null；混着 → 抛错（错误信息给分销商看）
function orderSupplier(skus, country) {
  const n = skus.filter(isHrSku).length;
  if (!n) return null;
  if (n !== skus.length) throw Object.assign(new Error('一个订单里不能同时有 DropHR 和其他来源的商品，请分开下单'), { status: 400 });
  if (country !== COUNTRY) throw Object.assign(new Error('DropHR 产品只能发美国订单'), { status: 400 });
  return 'drophr';
}

// ---------- 下单 ----------
// 收件人姓名拆成 名 / 姓（最后一个词当姓；只有一个词时姓名都填它，HomeRoots 两个都必填）
function splitName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { first_name: parts[0] || '', last_name: parts[0] || '' };
  return { first_name: parts.slice(0, -1).join(' '), last_name: parts[parts.length - 1] };
}

function buildOrderPayload(orderNo, shipping, items) {
  const s = shipping || {};
  const lines = {};
  items.forEach((it, i) => {
    const ocid = ocidOf(it.sku);
    if (ocid == null) throw new Error(`SKU ${it.sku} 不是 DropHR 产品`);
    lines[String(i)] = { qty: String(Number(it.quantity) || 1), ocid: String(ocid) };
  });
  return {
    po: String(orderNo), ...splitName(s.name), company: '',
    street_address1: s.address1 || '', street_address2: s.address2 || '',
    city: s.city || '', state: s.state || '', zip_code: s.postal || '',
    country: String(s.country || 'US').toUpperCase(), telephone: s.phone || '',
    carrier: '', carrier_account: '', items_in_order: lines,
  };
}

// 推送成功返回 HomeRoots 发票号（多个用逗号连起来）
async function pushOrder(order, shipping, items) {
  const resp = await createOrder(buildOrderPayload(order.order_no, shipping, items));
  if (resp?.status === false) throw new Error(resp.message || 'HomeRoots 拒绝了这个订单');
  const invoices = Array.isArray(resp?.invoice_numbers) ? resp.invoice_numbers.filter(Boolean) : [];
  return invoices.join(',') || String(resp?.po_number || order.order_no);
}

// HomeRoots 的订单状态 → 本地状态；认不出的返回 null（保持原状态）
function mapOrderStatus(s) {
  const v = String(s || '').toLowerCase();
  if (/cancel|reject|declin/.test(v)) return 'cancelled';
  if (/deliver|complete/.test(v)) return 'completed';
  if (/ship/.test(v)) return 'shipped';
  return null;
}

module.exports = {
  COUNTRY, DEFAULT_BASE, skuOf, ocidOf, isHrSku, config, hasApi, setSetting, dataVersion, shown, deletedVersion,
  createOrder, orderStatus, costOf, splitName, buildOrderPayload, pushOrder, mapOrderStatus, product, unitCost, orderSupplier, firstImage,
};
