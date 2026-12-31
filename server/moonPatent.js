// 月亮树（moonstatistics）外观专利以图检索：提交任务（multipart 上传图片，每次扣 200 积分）→ 轮询结果（免费）。
// 鉴权 X-API-Key；限速每个接口 60 次 / 分钟。文档 https://mcp.moonstatistics.com/docs/api/xp/patent-img-search
const axios = require('axios');
const { getSetting, setSetting } = require('./settings');

const DEFAULT_BASE = 'https://api.moonstatistics.com';
const TIMEOUT_MS = Number(process.env.MOON_TIMEOUT_MS) || 60000;
const MAX_HITS = Number(process.env.MOON_MAX_HITS) || 2000; // 一次检测最多保存多少个结果（4 页）

// ERP 国家 → 月亮树检索国家。欧盟外观设计（EM）在每个成员国都有效，欧盟国家一起查；荷兰 / 波兰月亮树没有单独的库
const COUNTRY_CODES = {
  美国: 'US', 英国: 'GB', 德国: 'DE,EM', 法国: 'FR,EM', 意大利: 'IT,EM', 西班牙: 'ES,EM', 荷兰: 'EM', 波兰: 'EM',
};

function config() {
  return {
    key: getSetting('moon_api_key') || '',
    base: (getSetting('moon_base_url') || DEFAULT_BASE).replace(/\/+$/, ''),
  };
}
const hasApi = () => !!config().key;

// 网关错误 { status:'error', error, message }（带真实 HTTP 状态码）和业务错误 { code: 4xx, message }（HTTP 可能是 200）
function apiError(e, data) {
  const body = data || e?.response?.data || {};
  const httpStatus = e?.response?.status;
  const code = body.error || '';
  const known = {
    key_required: '没有填月亮树 API Key',
    invalid_authorization: '月亮树 API Key 无效',
    insufficient_rights: '月亮树积分不足，请先充值',
    rate_limit_exceeded: '月亮树请求太频繁，请稍后再试',
    endpoint_disabled: '月亮树已关闭这个接口',
  };
  const msg = known[code] || body.message || (e && !e.response ? `连不上月亮树：${e.message}` : `月亮树返回错误（${httpStatus || body.code || '?'}）`);
  const err = new Error(msg);
  err.code = code;
  // 网络不通、限速、5xx、Key 配置问题：任务本身没失败，下次再查
  err.transient = (e && !e.response) || [429, 500, 502, 503, 504].includes(httpStatus)
    || ['rate_limit_exceeded', 'upstream_error', 'internal_server_error', 'key_required', 'invalid_authorization'].includes(code);
  return err;
}

const isFail = (d) => d?.status === 'error' || (d?.code != null && Number(d.code) !== 200);

async function request(opts) {
  const c = config();
  if (!c.key) throw apiError(null, { error: 'key_required' });
  let r;
  try {
    r = await axios({ ...opts, url: c.base + opts.url, timeout: TIMEOUT_MS, headers: { ...(opts.headers || {}), 'X-API-Key': c.key } });
  } catch (e) {
    throw apiError(e);
  }
  return r.data;
}

// 当前积分余额与当日额度
async function quota() {
  const d = await request({ method: 'get', url: '/api/v1/auth/quota' });
  if (isFail(d)) throw apiError(null, d);
  return d.data || {};
}

// 提交以图检索，返回月亮树任务 ID
async function submit({ buffer, mime, filename, countries, name }) {
  const form = new FormData();
  form.append('country', countries);
  if (name) form.append('imgname', String(name).slice(0, 100));
  form.append('img', new Blob([buffer], { type: mime }), filename);
  const d = await request({ method: 'post', url: '/api/v1/xp/submit_patent_img_search_task', data: form });
  if (isFail(d) || !d.patent_id) throw apiError(null, d?.patent_id ? d : { ...d, message: d?.message || '月亮树没有返回任务 ID' });
  return String(d.patent_id);
}

const PAGE = 500; // 结果接口每页最多 500
async function resultPage(patentId, pageNo) {
  const d = await request({ method: 'post', url: '/api/v1/xp/submit_patent_search', data: { patent_id: patentId, pageNo, pageSize: PAGE } });
  if (Number(d?.patent_status) === 0) return { pending: true };
  if (isFail(d)) throw apiError(null, d);
  return { pending: false, total: Number(d.totalCount) || 0, rows: (Array.isArray(d.data) ? d.data : []).map(toHit) };
}

// 查结果：分析中返回 { pending: true }；完成后翻页取全部（最多 cap 个），按相似度从高到低
async function results(patentId, cap = MAX_HITS) {
  const first = await resultPage(patentId, 1);
  if (first.pending) return first;
  let rows = first.rows;
  for (let p = 2; rows.length < Math.min(first.total, cap) && (p - 1) * PAGE < cap; p++) {
    const r = await resultPage(patentId, p);
    if (r.pending || !r.rows.length) break;
    rows = rows.concat(r.rows);
  }
  const seen = new Set();
  rows = rows.filter(h => !h.doc_id || (!seen.has(h.doc_id) && seen.add(h.doc_id)));
  rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  return { pending: false, total: Math.max(first.total, rows.length), rows: rows.slice(0, cap) };
}

// HTTP 接口给的图片是相对路径（MCP 文档：补全为 https://img.moonstatistics.com/ 开头）
const IMG_BASE = 'https://img.moonstatistics.com/';
const absUrl = (u) => {
  const s = String(u || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  return IMG_BASE + s.replace(/^\/+/, '');
};
// 相似度统一成 0 ~ 1（有的接口给百分数）
const toScore = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || v === null || v === '') return null;
  return n > 1 ? n / 100 : n;
};
const textOf = (v) => (Array.isArray(v) ? v.filter(Boolean).join(', ') : v) || null;
function toHit(p) {
  // 外观专利一般有好几个视图：第一张放卡片上，全部给放大查看（最多 12 张）
  const images = [...new Set([p.first_img_path, ...(Array.isArray(p.img_paths) ? p.img_paths : []), p.thumbnail].map(absUrl).filter(Boolean))].slice(0, 12);
  return {
    doc_id: p.doc_id || p.filename || null,
    title: p.invention_title || null,
    owner: textOf(p.assignees_orgname),
    status: p.current_status || p.status || null,
    publication_date: p.publication_date || null,
    registration_date: p.registration_date || null,
    expiration_date: p.expiration_date || null,
    locarno: textOf(p.locarno_class),
    sites: textOf(p.active_sites),
    score: toScore(p.similar_doc_id_rating),
    image: images[0] || null,
    images,
  };
}

module.exports = { DEFAULT_BASE, COUNTRY_CODES, config, hasApi, setSetting, quota, submit, results, toHit };
