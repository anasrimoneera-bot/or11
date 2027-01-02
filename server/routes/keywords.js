// 蓝海关键词（西柚洞察）：BOSS 和有「关键词研究」权限的管理员研究产品的关键词、管理关键词库。
// 西柚数据只能公司内部用，分销商没有任何入口。MCP Token 在系统设置里配（只写不读，只返回末 4 位）
const express = require('express');
const db = require('../db');
const { authRequired, permRequired } = require('../middleware/auth');
const { audit, setAudit } = require('../middleware/audit');
const { setSetting } = require('../settings');
const xydc = require('../xydc');
const kr = require('../keywordResearch');
const { resolveCountry } = require('./catalog');

const router = express.Router();
router.use(authRequired);
const canKw = permRequired('keywords');
const settingsPerm = permRequired('settings');

const SOURCES = ['droplj', 'drophw', 'drophr'];
const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
function target(q) {
  const country = resolveCountry(q?.country);
  return SOURCES.includes(q?.source) && country ? kr.productInfo(q.source, country, q?.code) : null;
}
// 逗号 / 换行分隔的列表（或数组）→ 去重后的前 max 个
const cleanList = (v, max, maxLen) => [...new Set((Array.isArray(v) ? v : String(v || '').split(/[,，\n]/))
  .map(x => String(x).replace(/\s+/g, ' ').trim().slice(0, maxLen)).filter(Boolean))].slice(0, max);

const Q_LAST_RUN = db.prepare(`SELECT r.*, COALESCE(u.display_name, u.username) AS created_by_name FROM kw_runs r
  LEFT JOIN users u ON u.id = r.created_by WHERE r.source = ? AND r.country = ? AND r.product_key = ? ORDER BY r.id DESC LIMIT 1`);
const Q_LAST_DONE = db.prepare(`SELECT * FROM kw_runs WHERE source = ? AND country = ? AND product_key = ? AND status = 'done'
  ORDER BY id DESC LIMIT 1`);
const Q_CANDS = db.prepare('SELECT keyword, score, tier, data FROM kw_candidates WHERE run_id = ? ORDER BY score DESC, keyword');
const Q_LIB = db.prepare('SELECT keyword, status, manual, updated_at FROM kw_library WHERE source = ? AND country = ? AND product_key = ? ORDER BY updated_at DESC');
const Q_COUNTS = db.prepare('SELECT keyword, results, checked_at FROM kw_amazon_counts WHERE site = ?');
const Q_SET_COUNT = db.prepare(`INSERT INTO kw_amazon_counts (site, keyword, results, checked_at, checked_by) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(site, keyword) DO UPDATE SET results = excluded.results, checked_at = excluded.checked_at, checked_by = excluded.checked_by`);
// 关键词 → 亚马逊搜索结果数（没数过的不带）
function withCounts(site, list) {
  const counts = new Map(Q_COUNTS.all(site).map(c => [c.keyword, c]));
  return list.map(c => {
    const n = counts.get(c.keyword);
    return n ? { ...c, amazon_results: n.results, amazon_checked_at: n.checked_at } : c;
  });
}
const runView = (r) => r && {
  id: r.id, status: r.status, step: r.step, credits_est: r.credits_est, credits_used: r.credits_used, total: r.total, blue: r.blue,
  error: r.error, created_at: r.created_at, finished_at: r.finished_at, created_by_name: r.created_by_name || null,
};

// 产品的研究情况：最近一次研究（进行中也返回）、最近一次完成的结果、关键词库
router.get('/product', canKw, (req, res) => {
  const p = target(req.query);
  if (!p) return res.status(404).json({ error: '没有这个产品' });
  const run = Q_LAST_RUN.get(p.source, p.country, p.key);
  const done = run?.status === 'done' ? run : Q_LAST_DONE.get(p.source, p.country, p.key);
  const s = kr.settings();
  res.json({
    configured: xydc.hasToken(), site: p.site,
    product: { code: p.code, title: p.title, key: p.key, variants: p.variants.length },
    suggestion: { own_asins: kr.ownAsins(p.country, p.variants.map(v => v.sku)) },
    // 「去亚马逊搜」：用完整标题搜，每次从 zips 里随机挑一个配送邮编（书签在亚马逊页面上改配送地址后取前 30 个自然结果，
    // 再取 prefixes 这几个产品主词的搜索框联想词）
    amazon: p.site && kr.AMAZON[p.site] ? (() => {
      // 搜索词 = 产品核心词（没有就用完整标题）；场景词在同一个亚马逊页面上接着搜，取到的 ASIN 轮流补到 30 个
      const s = kr.amazonSearches(p.title, p.site);
      return { ...kr.AMAZON[p.site], query: s.core || kr.amazonQuery(p.title), scenes: s.core ? s.scenes : [], prefixes: kr.suggestPrefixes(p.title, p.site) };
    })() : null,
    estimate: kr.estimate(2, true, 100), estimate_without_asins: kr.estimate(2, false), week: { used: kr.weekUsed(), budget: s.budget },
    run: runView(run),
    result: done ? {
      run_id: done.id, finished_at: done.finished_at, credits_used: done.credits_used, params: parse(done.params),
      candidates: withCounts(p.site, Q_CANDS.all(done.id).map(c => ({ ...parse(c.data), keyword: c.keyword, score: c.score, tier: c.tier }))),
    } : null,
    library: Q_LIB.all(p.source, p.country, p.key),
  });
});

// 开始研究（花西柚额度）：同一产品组同时只能有一个在跑；本周已用 + 这次预计 不能超过每周预算
router.post('/run', canKw, audit, (req, res) => {
  const p = target(req.body);
  if (!p) return res.status(404).json({ error: '没有这个产品' });
  if (!p.site) return res.status(400).json({ error: `西柚没有${p.country}站点的数据（只有美国、英国、德国、法国、意大利、西班牙）` });
  if (!xydc.hasToken()) return res.status(400).json({ error: '还没配置西柚洞察 MCP Token（系统设置 → 西柚洞察）' });
  const last = Q_LAST_RUN.get(p.source, p.country, p.key);
  if (last && ['queued', 'running'].includes(last.status)) return res.status(409).json({ error: '这个产品正在研究中，请等它跑完' });
  const seeds = cleanList(req.body?.seeds, 3, 80).map(x => x.toLowerCase());
  let asins = cleanList(req.body?.asins, 30, 10).map(a => a.toUpperCase()).filter(a => /^[A-Z0-9]{10}$/.test(a));
  // 书签取回来的亚马逊搜索框联想词（数组，不按逗号拆）
  let suggest = cleanList(Array.isArray(req.body?.suggest) ? req.body.suggest : [], 300, 80).map(x => x.toLowerCase());
  // 没带参考 ASIN / 联想词（框被清空、只点了重新研究）就沿用这一组上次研究的，不退回西柚商品库按标题找
  const prev = parse(Q_LAST_DONE.get(p.source, p.country, p.key)?.params) || {};
  const reused = { asins: !asins.length && !!prev.asins?.length, suggest: !suggest.length && !!prev.suggest?.length };
  if (reused.asins) asins = prev.asins.slice(0, 30);
  if (reused.suggest) suggest = prev.suggest.slice(0, 300);
  const est = kr.estimate(Math.max(seeds.length, 2), asins.length > 0, suggest.length);
  const { budget } = kr.settings();
  const used = kr.weekUsed();
  if (used + est > budget) {
    return res.status(400).json({ error: `本周已用 ${used} 西柚额度，这次约 ${est}，会超过每周预算 ${budget}（系统设置 → 西柚洞察 可以调）` });
  }
  const id = db.prepare(`INSERT INTO kw_runs (source, country, code, product_key, params, status, credits_est, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`)
    .run(p.source, p.country, p.code, p.key, JSON.stringify({ seeds, asins, suggest, reused }), est, req.user.id, new Date().toISOString()).lastInsertRowid;
  kr.enqueue(id);
  setAudit(res, {
    target_id: String(id), target_name: `${p.code}（${p.site}）`,
    summary: `蓝海关键词研究 ${p.code}（${p.site}，预计约 ${est} 西柚额度，参考 ASIN ${asins.length} 个${reused.asins ? '（沿用上次）' : ''}、`
      + `联想词 ${suggest.length} 个${reused.suggest ? '（沿用上次）' : ''}）${seeds.length ? `，种子词：${seeds.join(' / ')}` : ''}`,
  });
  res.json({ run: runView(Q_LAST_RUN.get(p.source, p.country, p.key)) });
});

// 书签数回来的亚马逊搜索结果数：[{ keyword, results }]（results = null 是没数到），一次最多 100 个
router.put('/amazon-counts', canKw, (req, res) => {
  const p = target(req.body);
  if (!p?.site) return res.status(404).json({ error: '没有这个产品' });
  const list = (Array.isArray(req.body?.counts) ? req.body.counts : []).slice(0, 100).map(c => ({
    keyword: String(c?.keyword || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120),
    results: Number.isInteger(c?.results) && c.results >= 0 ? c.results : null,
  })).filter(c => c.keyword);
  const now = new Date().toISOString();
  db.transaction(() => list.forEach(c => Q_SET_COUNT.run(p.site, c.keyword, c.results, now, req.user.id))).immediate();
  res.json({ ok: true, saved: list.length });
});

// 关键词库：status = adopted 采用 / ignored 忽略 / null 取消；manual = 手动加的词
router.put('/library', canKw, (req, res) => {
  const p = target(req.body);
  if (!p) return res.status(404).json({ error: '没有这个产品' });
  const keyword = String(req.body?.keyword || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!keyword) return res.status(400).json({ error: '关键词不能为空' });
  const status = req.body?.status ?? null;
  if (status === null) {
    db.prepare('DELETE FROM kw_library WHERE source = ? AND country = ? AND product_key = ? AND keyword = ?').run(p.source, p.country, p.key, keyword);
  } else if (status === 'adopted' || status === 'ignored') {
    db.prepare(`INSERT INTO kw_library (source, country, product_key, keyword, status, manual, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, country, product_key, keyword) DO UPDATE SET status = excluded.status, manual = MAX(manual, excluded.manual),
        updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(p.source, p.country, p.key, keyword, status, req.body?.manual ? 1 : 0, req.user.id, new Date().toISOString());
  } else {
    return res.status(400).json({ error: '状态不对' });
  }
  res.json({ ok: true, library: Q_LIB.all(p.source, p.country, p.key) });
});

// 西柚额度（免费查询）+ 本周按自己记录已花多少
router.get('/quota', canKw, async (req, res) => {
  try {
    res.json({ quota: await xydc.quota(), week_used: kr.weekUsed() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- 系统设置 ----------
function publicConfig() {
  const t = xydc.config().token;
  const s = kr.settings();
  return {
    has_token: !!t, token_tail: t ? t.slice(-4) : '', budget: s.budget, min_volume: s.minVolume, min_relevance: s.minRelevance,
    brand_blocklist: s.blocklist.join(', '), week_used: kr.weekUsed(),
  };
}
router.get('/admin/xydc-config', settingsPerm, (req, res) => res.json(publicConfig()));
router.put('/admin/xydc-config', settingsPerm, audit, (req, res) => {
  const b = req.body || {};
  const int = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v) || 0)));
  if (b.clear_token) xydc.setToken('');
  else if (typeof b.token === 'string' && b.token.trim()) {
    if (!/^[\w-]{10,200}$/.test(b.token.trim())) return res.status(400).json({ error: 'MCP Token 格式不对（控制台「MCP 凭证管理」里复制）' });
    xydc.setToken(b.token.trim());
  }
  if (b.budget !== undefined) setSetting('kw_weekly_budget', String(int(b.budget, 0, 100000)));
  if (b.min_volume !== undefined) setSetting('kw_min_volume', String(int(b.min_volume, 0, 10000000)));
  if (b.min_relevance !== undefined) setSetting('kw_min_relevance', String(int(b.min_relevance, 0, 100)));
  if (b.brand_blocklist !== undefined) setSetting('kw_brand_blocklist', String(b.brand_blocklist).slice(0, 2000));
  setAudit(res, { summary: `修改西柚洞察设置${b.clear_token ? '（清除了 MCP Token）' : b.token ? '（换了 MCP Token）' : ''}` });
  res.json(publicConfig());
});
router.post('/admin/xydc-test', settingsPerm, async (req, res) => {
  try {
    res.json({ ok: true, quota: await xydc.quota(), week_used: kr.weekUsed() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

module.exports = router;
