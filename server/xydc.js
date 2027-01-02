// 西柚洞察（xydc）远程 MCP：Streamable HTTP + JSON-RPC，静态 MCP Token 当 Bearer（控制台「MCP 凭证管理」创建），没有会话。
// 工具结果在 result.structuredContent = { status, cost_credits, data }；出错时 isError = true、data = { error, reason, message }。
// 限速：每个 Token 40 次 / 分钟（超了返回 429），这里按 35 次 / 分钟排队。数据只能公司内部用，不能给分销商看。
const db = require('./db');
const { getSetting, setSetting } = require('./settings');

const MCP_URL = process.env.XYDC_URL || 'https://mcp.xydc.com/mcp';
const TIMEOUT_MS = Number(process.env.XYDC_TIMEOUT_MS) || 60000;
const PER_MIN = Number(process.env.XYDC_PER_MIN) || 35;
const PROTOCOL = '2025-06-18';

// ERP 国家 → 西柚站点（西柚没有荷兰、波兰）
const SITES = { 美国: 'US', 英国: 'UK', 德国: 'DE', 法国: 'FR', 意大利: 'IT', 西班牙: 'ES' };

const config = () => ({ token: getSetting('xydc_mcp_token') || '' });
const hasToken = () => !!config().token;

const REASONS = {
  InvalidArguments: '参数不对', InvalidParams: '参数不对', InvalidBiz: '参数不对',
  APICredentialUnavailable: '西柚 MCP Token 无效或已停用', APICredentialNotFound: '西柚 MCP Token 不存在',
  CreditBalanceInsufficient: '西柚额度不够了', CreditAccountUnavailable: '西柚额度账户不可用',
  RateLimitExceeded: '西柚请求太频繁',
};
class XydcError extends Error {
  constructor(message, opts = {}) {
    super(message);
    Object.assign(this, { reason: null, status: null, transient: false, retryAfter: 0, ...opts });
  }
}

const Q_LOG = db.prepare('INSERT INTO xydc_calls (at, tool, run_id, credits, ok, ms, error) VALUES (?, ?, ?, ?, ?, ?, ?)');
const stamps = [];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function pace() {
  for (;;) {
    while (stamps.length && Date.now() - stamps[0] > 60000) stamps.shift();
    if (stamps.length < PER_MIN) { stamps.push(Date.now()); return; }
    await sleep(60000 - (Date.now() - stamps[0]) + 50);
  }
}

let nextId = 1;
let initialized = false;
async function post(body) {
  const { token } = config();
  if (!token) throw new XydcError('还没配置西柚洞察 MCP Token（系统设置 → 西柚洞察）');
  let res;
  try {
    res = await fetch(MCP_URL, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL },
    });
  } catch (e) {
    throw new XydcError(`连不上西柚：${e.name === 'TimeoutError' ? '超时' : e.message}`, { transient: true });
  }
  if (res.status === 401) throw new XydcError(REASONS.APICredentialUnavailable, { status: 401 });
  if (res.status === 429) {
    const ra = Number(res.headers.get('retry-after') ?? '');
    throw new XydcError(REASONS.RateLimitExceeded, { status: 429, transient: true, retryAfter: Number.isFinite(ra) && ra >= 0 ? ra : 15 });
  }
  if (res.status >= 500) throw new XydcError(`西柚服务出错（${res.status}），请稍后再试`, { status: res.status, transient: true });
  const text = await res.text();
  if (!('id' in body)) return null;
  // 一般回 JSON；也兼容 SSE（data: 行里是 JSON-RPC 响应）
  const type = res.headers.get('content-type') || '';
  const raw = type.includes('text/event-stream')
    ? text.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).find(l => l.includes(`"id":${body.id}`))
    : text;
  try { return JSON.parse(raw); } catch { throw new XydcError(`西柚返回内容看不懂（HTTP ${res.status}）`, { status: res.status }); }
}
async function ensureInit() {
  if (initialized) return;
  const r = await post({ jsonrpc: '2.0', id: nextId++, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'b2bsxlj-erp', version: '1.0' } } });
  if (r?.error) throw new XydcError(`西柚 MCP 初始化失败：${r.error.message || r.error.code}`);
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  initialized = true;
}

// 成功结果按 工具 + 参数 缓存 CACHE_HOURS 小时（查额度不缓存）
const CACHE_HOURS = Number(process.env.XYDC_CACHE_HOURS ?? 144);
const Q_CACHE_GET = db.prepare('SELECT data FROM xydc_cache WHERE key = ? AND at >= ?');
const Q_CACHE_PUT = db.prepare('INSERT OR REPLACE INTO xydc_cache (key, tool, at, data) VALUES (?, ?, ?, ?)');
const Q_CACHE_PRUNE = db.prepare('DELETE FROM xydc_cache WHERE at < ?');
const cacheKey = (name, args) => require('crypto').createHash('sha1').update(`${name}\n${JSON.stringify(args)}`).digest('hex');

// 调一个工具：返回 { data, credits, cached }。限速 / 网络 / 5xx 自动重试 3 次；参数、Token、额度问题直接抛出
async function callTool(name, args, { runId = null, cache = name !== 'get_account_credit_quota' } = {}) {
  const ck = cache && CACHE_HOURS > 0 ? cacheKey(name, args) : null;
  if (ck) {
    const hit = Q_CACHE_GET.get(ck, new Date(Date.now() - CACHE_HOURS * 3600000).toISOString());
    if (hit) return { data: JSON.parse(hit.data), credits: 0, cached: true };
  }
  const r = await callRemote(name, args, runId);
  if (ck) {
    const now = new Date().toISOString();
    Q_CACHE_PUT.run(ck, name, now, JSON.stringify(r.data));
    if (Math.random() < 0.05) Q_CACHE_PRUNE.run(new Date(Date.now() - CACHE_HOURS * 3600000).toISOString());
  }
  return r;
}

async function callRemote(name, args, runId) {
  for (let attempt = 1; ; attempt++) {
    const t0 = Date.now();
    try {
      await ensureInit();
      await pace();
      const r = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
      if (r.error) throw new XydcError(`西柚调用出错：${r.error.message || r.error.code}`);
      const sc = r.result?.structuredContent || (() => { try { return JSON.parse(r.result?.content?.[0]?.text || ''); } catch { return null; } })();
      if (!sc) throw new XydcError('西柚返回内容看不懂');
      const credits = Number(sc.cost_credits) || 0;
      if (r.result?.isError || sc.data?.error || (sc.status && sc.status !== 200)) {
        const reason = sc.data?.reason || null;
        throw new XydcError(`${REASONS[reason] || '西柚返回错误'}：${sc.data?.message || sc.status}`, {
          reason, status: sc.status, transient: reason === 'RateLimitExceeded' || sc.status >= 500, credits,
        });
      }
      Q_LOG.run(new Date().toISOString(), name, runId, credits, 1, Date.now() - t0, null);
      return { data: sc.data || {}, credits };
    } catch (e) {
      const err = e instanceof XydcError ? e : new XydcError(e.message);
      Q_LOG.run(new Date().toISOString(), name, runId, err.credits || 0, 0, Date.now() - t0, err.message.slice(0, 300));
      if (err.status === 401) initialized = false;
      if (!err.transient || attempt >= 3) throw err;
      await sleep(err.status === 429 ? err.retryAfter * 1000 + 500 : 2000 * attempt);
    }
  }
}

// ---------- 字段整理：比例是小数字符串，空串 = 没有 ----------
const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const key = (v) => String(v || '').replace(/[^a-z]/gi, '').toLowerCase();
// 两个工具的档位写法不一样（normal / medium、ultraHigh / ultra_high），统一成一套
const DIFFICULTY = { easy: 'easy', normal: 'normal', medium: 'normal', difficult: 'difficult', hard: 'difficult',
  especiallydifficult: 'very_difficult', verydifficult: 'very_difficult', extremelydifficult: 'very_difficult' };
const ROTATION = { ultrahigh: 'ultra_high', high: 'high', medium: 'medium', low: 'low' };
const RELEVANCE = { strong: 'strong', high: 'high', medium: 'medium', low: 'low', extremelylow: 'very_low' };
const sumShare = (asins, k) => (Array.isArray(asins) && asins.length ? asins.reduce((s, a) => s + (num(a[k]) || 0), 0) : null);

// 以词找词的一项 / 关键词基础指标的一项 → 同一种结构
function fromRelated(k) {
  const i = k.searchTermInfo || {};
  const aba = i.abaReport || {};
  const top = aba.topAsins?.asins || [];
  return {
    keyword: k.searchTerm, zh: k.searchTermZh || null, match: k.matchType || null,
    relevance: num(k.correlationScore), relevance_tier: RELEVANCE[key(k.correlationTier)] || null,
    volume: num(aba.weeklySearchVolume), aba_rank: num(aba.searchFrequencyRank),
    top3_click: num(aba.clickShare) ?? sumShare(top, 'clickShare'), top3_conv: num(aba.conversionShare) ?? sumShare(top, 'conversionShare'),
    cvr: num(i.adjustedClickConversionRate), cpc: num(i.cpc?.value),
    difficulty: num(i.competitiveDifficulty?.value), difficulty_tier: DIFFICULTY[key(i.competitiveDifficulty?.tier)] || null,
    rotation: num(i.organicRotationRate?.value), rotation_tier: ROTATION[key(i.organicRotationRate?.tier)] || null,
    tags: Array.isArray(i.tags) ? i.tags : [], top_asins: top.map(a => a.asin).filter(Boolean),
  };
}
function fromInfo(k) {
  const aba = k.abaReport || {};
  return {
    keyword: k.searchTerm, zh: k.searchTermZh || null,
    volume: num(aba.weeklySearchVolume), aba_rank: num(aba.searchFrequencyRank),
    top3_click: sumShare(aba.topAsins, 'clickShare'), top3_conv: sumShare(aba.topAsins, 'conversionShare'),
    cvr: num(k.clickConversionRate), cpc: num(k.costPerClick?.value),
    difficulty: num(k.competitiveDifficulty), difficulty_tier: DIFFICULTY[key(k.competitiveDifficultyTier)] || null,
    rotation: num(k.organicRotation), rotation_tier: ROTATION[key(k.organicRotationTier)] || null,
    top_asins: (Array.isArray(aba.topAsins) ? aba.topAsins : []).map(a => a.asin).filter(Boolean),
  };
}
// ---------- 工具（每个返回 credits = 本次花掉的额度）----------
async function quota() {
  const { data } = await callTool('get_account_credit_quota', {});
  const part = (p) => p && { limit: num(p.limit), remaining: num(p.remaining), used: num(p.used), reset_at: p.resetTime || null };
  return {
    plan: data.planName || data.planId || null, callable: data.callable !== false, available: num(data.totalAvailable),
    weekly: part(data.weekly), monthly: part(data.monthly), restrictions: data.restrictions || [],
  };
}

// 标题同时包含这些词的畅销商品（固定按近 30 天销量降序）：找参考 ASIN、竞品品牌
async function searchProducts(site, { include, priceMin = null, priceMax = null, pageSize = 20 }, opts) {
  const args = { country: site, pageSize, filters: { title: { include: { text: include, matchType: 'allOf' } } } };
  if (priceMin != null || priceMax != null) {
    args.rangeFilters = { price: [{ ...(priceMin != null ? { min: String(priceMin) } : {}), ...(priceMax != null ? { max: String(priceMax) } : {}) }] };
  }
  const { data, credits } = await callTool('search_products', args, opts);
  return {
    credits, total: num(data.total),
    list: (data.list || []).map(p => ({
      asin: p.primaryAsin, title: p.title || null, brand: p.brand || null, image: p.imageUrl || null,
      price: num(p.priceDistribution?.value), sales: num(p.sales?.value), ratings: num(p.ratings), stars: num(p.stars),
    })),
  };
}

// 最近 months 个完整的自然月（不含本月）：[第一天, 最后一天]
function monthSpan(months) {
  const n = new Date();
  const day = (d) => d.toISOString().slice(0, 10);
  return [day(new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - months, 1))), day(new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 0)))];
}

// 以词找词：参考 ASIN（2–20 个）给了才有相关度；months > 0 按最近几个自然月查（近 7 天数据少的站点 / 冷门词）
async function relatedKeywords(site, seed, { referenceAsins = [], pageSize = 200, months = 0 } = {}, opts) {
  const args = { country: site, keyword: seed, pageSize };
  if (referenceAsins.length >= 2) args.reference_asins = referenceAsins.slice(0, 20);
  if (months > 0) {
    const [startDate, endDate] = monthSpan(months);
    args.cycleFilter = { cycle: 'monthly', startDate, endDate };
  }
  const { data, credits } = await callTool('find_related_keywords', args, opts);
  return { credits, total: num(data.total), week: data.dateRange || null, list: (data.list || []).map(fromRelated) };
}

// 关键词基础指标（一次最多 100 个，超过分批）
async function keywordInfo(site, keywords, opts) {
  const list = [];
  let credits = 0;
  for (let i = 0; i < keywords.length; i += 100) {
    const r = await callTool('get_keyword_info', { country: site, keywords: keywords.slice(i, i + 100) }, opts);
    credits += r.credits;
    list.push(...(r.data.list || []).map(fromInfo));
  }
  return { credits, list };
}

// 一组 ASIN（一次最多 20 个）一起反查带来流量的关键词，按合计流量降序：近 7 天；months > 0 改查最近几个自然月。
// 每个词：几个 ASIN 靠它拿流量（asins）、合计流量、西柚算的和这组 ASIN 的相关度。按返回的词计费（每 20 个 5 额度），没数据不扣
async function multiAsinKeywords(site, asins, { pageSize = 200, months = 0 } = {}, opts) {
  const list = [...new Set(asins)].slice(0, 20);
  const single = list.length < 2;   // 多 ASIN 对比至少要 2 个
  const args = { country: site, page_size: pageSize, ...(single ? { asin: list[0] } : { asins: list }) };
  if (months > 0) {
    const [start, end] = monthSpan(months);
    Object.assign(args, { start_month: start.slice(0, 7), end_month: end.slice(0, 7) });
  }
  const name = `${single ? 'get_asin_keywords' : 'get_multi_asin_keyword_comparison'}${months > 0 ? '_monthly' : ''}`;
  const { data, credits } = await callTool(name, args, opts);
  return {
    credits, total: num(data.total),
    list: (data.list || []).map(k => ({
      keyword: k.searchTerm, zh: k.searchTermZh || null, traffic: num(k.trafficSummary?.traffic?.total),
      asins: single ? [list[0]] : (k.asins || []).map(a => a.asin).filter(Boolean), relevance: num(k.correlation?.score),
    })),
  };
}

// 一个 ASIN 所在父体（全部款式合起来）带来流量的关键词：近 7 天；months > 0 最近几个自然月。新上架的子体常常没有，父体有
async function parentAsinKeywords(site, asin, { pageSize = 100, months = 0 } = {}, opts) {
  const args = { country: site, asin, page_size: pageSize };
  if (months > 0) {
    const [start, end] = monthSpan(months);
    Object.assign(args, { start_month: start.slice(0, 7), end_month: end.slice(0, 7) });
  }
  const { data, credits } = await callTool(months > 0 ? 'get_parent_asin_keywords_monthly' : 'get_parent_asin_keywords', args, opts);
  return {
    credits, total: num(data.total),
    list: (data.list || []).map(k => ({ keyword: k.searchTerm, zh: k.searchTermZh || null, traffic: num(k.trafficSummary?.traffic?.total), asins: [asin], relevance: null })),
  };
}

// 最近 weeks 周的搜索量趋势：Map(关键词 → [{ week, volume, rank }]，旧 → 新)
async function abaTrends(site, keywords, weeks, opts) {
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const map = new Map();
  let credits = 0;
  for (let i = 0; i < keywords.length; i += 100) {
    const r = await callTool('get_keyword_aba_trends', {
      country: site, keywords: keywords.slice(i, i + 100), start_week: day(Date.now() - weeks * 7 * 86400000), end_week: day(Date.now()),
    }, opts);
    credits += r.credits;
    for (const e of r.data.entities || []) {
      map.set(e.searchTerm, (e.trends || [])
        .map(t => ({ week: t.reportFromDate, volume: num(t.weeklySearchVolume), rank: num(t.searchFrequencyRank) }))
        .sort((a, b) => String(a.week).localeCompare(String(b.week))));
    }
  }
  return { credits, map };
}

// 一个关键词下近 7 天有流量的 ASIN：评论数、价格、近 30 天订单、自然排名
async function keywordAsins(site, keyword, { pageSize = 20 } = {}, opts) {
  const { data, credits } = await callTool('get_keyword_asin_analysis', { country: site, keyword, page_size: pageSize }, opts);
  return {
    credits, total: num(data.total),
    list: (data.list || []).map(a => ({
      asin: a.asin, title: a.asinInfo?.title || null, price: num(a.asinInfo?.price), ratings: num(a.asinInfo?.ratings),
      stars: num(a.asinInfo?.stars), sales: num(a.sales), organic_rank: num((a.ranks || []).find(x => x.position === 'or')?.totalRank),
    })),
  };
}

// 商品基础信息（一次最多 100 个，每个 2 额度）：这里用它拿参考 ASIN 的品牌
async function asinInfo(site, asins, opts) {
  const { data, credits } = await callTool('get_asin_info', { country: site, asins: asins.slice(0, 100) }, opts);
  return { credits, list: (data.entities || []).map(e => ({ asin: e.asin, brand: e.brand || null, title: e.title || null })) };
}

function setToken(token) {
  setSetting('xydc_mcp_token', token);
  initialized = false;
}

module.exports = {
  SITES, config, hasToken, setToken, callTool, quota, searchProducts, relatedKeywords, keywordInfo, multiAsinKeywords, parentAsinKeywords, abaTrends,
  keywordAsins, asinInfo,
  XydcError, fromRelated, fromInfo,
};
