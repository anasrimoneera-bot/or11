// 蓝海关键词研究（西柚洞察）：一个产品（父子组）→ 参考 ASIN → 竞品流量词 + 以词找词 → 指标 / 趋势 / 头部竞争 → 打分分档。
// 结果只给 BOSS 和有「关键词研究」权限的管理员看（西柚数据只能公司内部用）。
const db = require('./db');
const xydc = require('./xydc');
const hr = require('./homeroots');
const { getSetting } = require('./settings');
const { brandText } = require('./brand');
const { Q_HAS_MASTER } = require('./catalogScope');

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);
const settings = () => ({
  budget: num(getSetting('kw_weekly_budget'), 8000),        // 每周最多花多少西柚额度（免费版每周上限 10,000）
  minVolume: num(getSetting('kw_min_volume'), 200),         // 蓝海词至少每周多少次搜索
  minRelevance: num(getSetting('kw_min_relevance'), 60),    // 蓝海词相关度门槛（0–100）
  blocklist: String(getSetting('kw_brand_blocklist') || '').split(/[,，\n]/).map(s => s.trim().toLowerCase()).filter(Boolean),
});

// ---------- 产品：标题、所在父子组的全部 SKU 和款式（用来判断关键词属于哪一款）----------
const Q_LJ = db.prepare(`SELECT p.code, p.name, m.title, m.category_path, m.family, m.color, m.size
  FROM dropxl_products p LEFT JOIN country_master_skus m ON m.country = p.country AND m.sku = p.code WHERE p.country = ? AND p.code = ?`);
const Q_LJ_FAMILY = db.prepare('SELECT sku, color, size FROM country_master_skus WHERE country = ? AND family = ?');
const Q_HW = db.prepare('SELECT sku, title FROM solidwood_products WHERE country = ? AND sku = ?');
const Q_HR = db.prepare(`SELECT ocid, sku, title, family FROM homeroots_products WHERE ocid = ? AND ${hr.shown()}`);
const Q_HR_FAMILY = db.prepare(`SELECT p.sku, f.variants FROM homeroots_products p JOIN homeroots_families f ON f.ocid = p.ocid
  WHERE p.family = ? AND ${hr.shown('p.')}`);
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

function productInfo(source, country, rawCode) {
  const site = xydc.SITES[country];
  const code = String(rawCode || '').trim();
  let p = null;
  if (source === 'droplj') {
    const r = Q_LJ.get(country, code);
    // 上传了总表的国家只开放总表里的 SKU（和产品页一致）
    if (r && (r.title || !Q_HAS_MASTER.get(country))) {
      const fam = r.family ? Q_LJ_FAMILY.all(country, r.family) : [];
      p = {
        code: r.code, title: brandText(r.title || r.name), key: r.family ? `f:${r.family}` : `s:${r.code}`,
        variants: (fam.length > 1 ? fam : [{ sku: r.code, color: r.color, size: r.size }])
          .map(v => ({ sku: v.sku, values: [v.color, v.size].filter(Boolean) })),
      };
    }
  } else if (source === 'drophw') {
    const r = Q_HW.get(country, code.toUpperCase());
    if (r) p = { code: r.sku, title: r.title, key: `s:${r.sku}`, variants: [{ sku: r.sku, values: [] }] };
  } else if (source === 'drophr') {
    const r = country === hr.COUNTRY ? Q_HR.get(hr.ocidOf(code)) : null;
    if (r) {
      const fam = r.family ? Q_HR_FAMILY.all(r.family) : [];
      p = {
        code: r.sku, title: r.title, key: r.family ? `f:${r.family}` : `s:${r.sku}`,
        variants: (fam.length > 1 ? fam : [{ sku: r.sku, variants: null }])
          .map(v => ({ sku: v.sku, values: parse(v.variants, []).map(x => x.value).filter(Boolean) })),
      };
    }
  }
  return p && { ...p, source, country, site: site || null };
}

// ---------- 种子词：从标题里取产品名（去掉品牌、尺寸、颜色之前的修饰）----------
const BRAND_WORDS = /\b(?:b2bsxlj|vida\s*xl|drop\s*xl|homeroots)\b/gi;
const MEASURE = /\d+(?:[.,]\d+)?\s*(?:"|''|'|″|′|inch(?:es)?|in\b|cm|mm|m\b|ft|feet|l\b|kg|lbs?|pcs?|pieces?|stück|pz)?(?:\s*[x×]\s*\d+(?:[.,]\d+)?\s*(?:"|'|cm|mm|m\b|ft)?)*/gi;
const CLAUSE = /\s(?:with|w\/|for|featuring|including|mit|für|avec|pour|con|per|para)\s.*$/i;
const COLOURS = new Set(('black white grey gray dark light brown beige blue green red yellow pink purple orange cream taupe ivory gold silver '
  + 'anthracite natural multicolour multicolor and schwarz weiß weiss grau dunkelgrau hellgrau braun blau grün rot gelb rosa lila creme anthrazit natur '
  + 'noir blanc gris foncé clair marron bleu vert rouge jaune rose violet crème nero bianco grigio scuro chiaro marrone blu verde rosso giallo '
  + 'viola crema antracite negro blanco oscuro marrón azul rojo amarillo morado antracita').split(' '));
const words = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, ' ').split(/\s+/)
  .map(w => w.replace(/^[-']+|[-']+$/g, '')).filter(w => w && w.length > 1 && !/^\d+$/.test(w));
// 英文标题里产品名是名词短语的最后几个词（Garden Bench、… Memory Foam Mattress）；德 / 法 / 意 / 西产品名在前（Gartenbank、Banc de jardin）
function suggestSeeds(title, site = 'US') {
  const t = String(title || '').replace(BRAND_WORDS, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return [];
  const english = site === 'US' || site === 'UK';
  const parts = t.replace(MEASURE, '|').split('|').map(s => s.replace(CLAUSE, '').trim()).filter(Boolean);
  if (!parts.length) return [];
  // 标题以尺寸开头（HomeRoots：6" Twin … Mattress）取最长的一段，否则取第一个尺寸之前那段
  const seg = /^\s*\d/.test(t) ? parts.slice().sort((a, b) => words(b).length - words(a).length)[0] : parts[0];
  const w = words(seg).filter(x => !COLOURS.has(x));
  const seed = (english ? w.slice(-3) : w.slice(0, 3)).join(' ');
  return seed ? [seed] : [];
}

// ---------- 我们自己的 ASIN：分销商在亚马逊上架这组 SKU 后，订单里带回来的 ASIN ----------
function ownAsins(country, skus) {
  if (!skus.length) return [];
  return db.prepare(`SELECT i.asin, COUNT(*) AS n FROM purchase_order_items i JOIN purchase_orders o ON o.id = i.order_id
    WHERE o.country = ? AND i.sku IN (${skus.map(() => '?').join(',')}) AND i.asin IS NOT NULL AND i.asin <> ''
    GROUP BY i.asin ORDER BY n DESC LIMIT 10`).all(country, ...skus.slice(0, 500)).map(r => r.asin);
}
// ---------- 打分：需求 35% + 竞争空间 35% + 购买意图 30%，xydc 标了「高潜力」再加 5 分 ----------
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const hasPhrase = (kw, phrase) => ` ${kw} `.includes(` ${String(phrase).toLowerCase().trim()} `);
const DIFF_SCORE = { easy: 1, normal: 0.7, difficult: 0.3, very_difficult: 0 };
const ROT_SCORE = { ultra_high: 1, high: 0.8, medium: 0.5, low: 0.2 };
// 信息类（查教程、看评测，不是来买的）
const INFO_PHRASES = ['how to', 'diy', 'ideas', 'tutorial', 'what is', 'review', 'reviews', 'reddit', 'vs', 'anleitung', 'selber bauen',
  'ideen', 'comment faire', 'idées', 'avis', 'come fare', 'idee', 'recensioni', 'cómo', 'como hacer', 'opiniones'];

// 最近 4 周平均搜索量 ÷ 之前几周平均（不够 6 周不算）
function growthOf(trend) {
  const v = (trend || []).map(t => t.volume).filter(x => x != null);
  if (v.length < 6) return null;
  const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const before = avg(v.slice(0, -4));
  return before > 0 ? avg(v.slice(-4)) / before : null;
}

function score(c, ctx) {
  const vol = clamp(Math.log10(Math.max(c.volume || 1, 1)) / Math.log10(50000));
  const g = growthOf(c.trend);
  const demand = 0.8 * vol + 0.2 * (g == null ? 0.5 : clamp(0.5 + (g - 1)));
  const diff = c.difficulty_tier ? DIFF_SCORE[c.difficulty_tier] : c.difficulty != null ? clamp(1 - (c.difficulty - 40) / 60) : 0.5;
  const top3 = c.top3_click != null ? 1 - clamp(c.top3_click / 0.6) : 0.5;
  const rot = ROT_SCORE[c.rotation_tier] ?? 0.5;
  let open = 0.45 * diff + 0.3 * top3 + 0.25 * rot;
  if (c.competition?.weak_share != null) open = 0.8 * open + 0.2 * c.competition.weak_share;
  const cvr = c.cvr != null && ctx.medianCvr ? clamp(c.cvr / (2 * ctx.medianCvr)) : 0.4;
  const n = c.keyword.split(/\s+/).length;
  const tail = n >= 3 ? 1 : n === 2 ? 0.6 : 0.2;
  const attr = ctx.attrValues.some(v => normSize(c.keyword).includes(normSize(v))) ? 1 : 0.5;
  const intent = 0.5 * cvr + 0.3 * tail + 0.2 * attr;
  const bonus = (c.tags || []).includes('highPotentialSearchTerm') ? 5 : 0;
  return Math.round(Math.min(100, (0.35 * demand + 0.35 * open + 0.3 * intent) * 100 + bonus));
}

// 英文关键词的产品名词 = 去掉介词短语、尺寸词后的最后一个词（twin mattress in a box → mattress，mattress topper → topper）
const SIZE_WORDS = new Set(('twin full queen king cal california single double small medium large xl xxl size sized inch inches foot feet ft cm mm '
  + 'pack pcs piece pieces set').split(' '));
const sing = (w) => (w.endsWith('ss') ? w : /(?:ses|xes|ches|shes|zes)$/.test(w) ? w.slice(0, -2) : w.endsWith('s') ? w.slice(0, -1) : w);
function headNoun(kw, attrWords) {
  const cut = ` ${kw} `.split(/\s(?:in|for|with|without|on|under|from|by|to|and|of)\s/)[0];
  const w = words(cut).filter(x => !/\d/.test(x) && !SIZE_WORDS.has(x) && !attrWords.has(x));
  return w.length ? sing(w[w.length - 1]) : null;
}

// 档位：blue 蓝海 / promising 潜力 / red 红海 / off 不适用（reason 说明为什么）
function classify(c, ctx, s) {
  const kw = c.keyword;
  // 英文站：产品名词不在标题 / 种子词里（topper、cover、frame…）→ 是别的产品，西柚也说很相关的除外
  if (ctx.english && !(c.relevance >= s.minRelevance)) {
    const head = headNoun(kw, ctx.attrWords);
    if (head && !ctx.typeWords.has(head)) return { tier: 'off', reason: 'other_product' };
  }
  if (ctx.brands.some(b => hasPhrase(kw, b))) return { tier: 'off', reason: 'brand' };
  if (INFO_PHRASES.some(p => hasPhrase(kw, p))) return { tier: 'off', reason: 'info' };
  if (/\bb0[a-z0-9]{8}\b/i.test(kw)) return { tier: 'off', reason: 'asin' };
  // 有西柚相关度就按它；没有（没找到参考 ASIN、或只出现在竞品流量词里）：包含某个种子词的每个词，
  // 或者至少 2 个竞品靠它拿流量、又和种子词有共同词
  let relevant;
  let broad;
  if (c.relevance != null) {
    relevant = c.relevance >= s.minRelevance;
    broad = c.relevance >= 40;
  } else {
    const kwWords = new Set(words(kw));
    const seedMatch = ctx.seeds.some(sd => words(sd).every(w => kwWords.has(w)));
    relevant = seedMatch || ((c.competitor_refs || 0) >= 2 && ctx.seedWords.some(w => kwWords.has(w)));
    broad = relevant;
  }
  if (!broad) return { tier: 'off', reason: 'irrelevant' };
  if ((c.volume || 0) < s.minVolume) return { tier: 'off', reason: 'low_volume' };
  if (c.difficulty_tier === 'difficult' || c.difficulty_tier === 'very_difficult' || (c.top3_click || 0) >= 0.6) return { tier: 'red' };
  if (relevant && c.score >= 70) return { tier: 'blue' };
  if (c.score >= 50) return { tier: 'promising' };
  return { tier: 'off', reason: 'weak' };
}

// 尺寸写法统一：5' X 8' / 5 x 8 ft → 5x8，这样款式值和关键词才能对上
const normSize = (s) => ` ${String(s).toLowerCase().replace(/["'″′]|\bft\b|\bfeet\b|\binch(?:es)?\b/g, ' ')
  .replace(/(\d)\s*[x×]\s*(?=\d)/g, '$1x').replace(/\s+/g, ' ').trim()} `;

// 关键词提到了某几款才有的尺寸 / 颜色（如 queen、5x8）→ 返回这几款的 SKU；所有款式都有的值不算
function variantHits(kw, variants) {
  if (variants.length < 2) return null;
  const k = normSize(kw);
  const valueSkus = new Map();
  for (const v of variants) {
    for (const val of v.values) {
      for (const alt of String(val).split(/\s*\/\s*/)) {
        const a = normSize(alt).trim();
        if (!a) continue;
        if (!valueSkus.has(a)) valueSkus.set(a, new Set());
        valueSkus.get(a).add(v.sku);
      }
    }
  }
  let hit = null;
  for (const [val, skus] of valueSkus) {
    if (skus.size >= variants.length || !k.includes(` ${val} `)) continue;
    hit = hit ? new Set([...hit].filter(s => skus.has(s))) : new Set(skus);
  }
  return hit && hit.size ? [...hit] : null;
}

const median = (a) => { const s = a.filter(x => x != null).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

// 开始前估算要花的额度（按西柚计费规则，和设计里一样：2 个种子词、10 个参考 ASIN 约 230）
function estimate(seedCount, withRefs = true) {
  return 10 + 3 * 10 + seedCount * (withRefs ? 50 : 10) + 15 + 60 + 10;
}
// ---------- 执行一次研究 ----------
const Q_RUN = db.prepare('SELECT * FROM kw_runs WHERE id = ?');
const Q_STEP = db.prepare('UPDATE kw_runs SET step = ?, credits_used = ? WHERE id = ?');
const Q_ADD = db.prepare('INSERT OR REPLACE INTO kw_candidates (run_id, keyword, score, tier, data) VALUES (?, ?, ?, ?, ?)');
const Q_DONE = db.prepare(`UPDATE kw_runs SET status = 'done', step = NULL, credits_used = ?, total = ?, blue = ?, params = ?, error = NULL, finished_at = ?
  WHERE id = ?`);
const lc = (k) => String(k || '').toLowerCase().trim();

async function research(runId) {
  const run = Q_RUN.get(runId);
  const params = parse(run.params, {});
  const p = productInfo(run.source, run.country, run.code);
  if (!p) throw new Error('找不到这个产品（可能已删除或不在最新数据里）');
  if (!p.site) throw new Error(`西柚没有${run.country}站点的数据`);
  const s = settings();
  const opts = { runId };
  let credits = 0;
  let cur = 'asins';
  const step = (name) => { cur = name; Q_STEP.run(name, credits, runId); };
  const add = (r) => { credits += r.credits || 0; Q_STEP.run(cur, credits, runId); return r; };

  const seeds = (params.seeds?.length ? params.seeds : suggestSeeds(p.title, p.site)).map(lc).filter(Boolean).slice(0, 3);
  if (!seeds.length) throw new Error('标题里取不出种子词，请手动填一个');

  // 1. 参考 ASIN：手动填的 + 我们订单里的 + 标题含种子词的畅销品（没结果不扣额度，换少一个词再找）
  step('asins');
  const own = ownAsins(run.country, p.variants.map(v => v.sku));
  let products = { list: [] };
  const w = words(seeds[0]);
  const tries = [...new Set([w.slice(-3), w.slice(-2)].filter(x => x.length).map(x => x.join(' ')))];
  for (const t of tries) {
    products = add(await xydc.searchProducts(p.site, { include: t.split(' '), pageSize: 10 }, opts));
    if (products.list.length) break;
  }
  const refs = [...new Set([...(params.asins || []), ...own, ...products.list.map(x => x.asin)]
    .map(a => String(a || '').trim().toUpperCase()).filter(a => /^[A-Z0-9]{10}$/.test(a)))].slice(0, 20);
  const brands = [...new Set([...products.list.map(x => lc(x.brand)), ...s.blocklist, 'vidaxl', 'b2bsxlj', 'homeroots'])]
    .filter(b => b.length >= 3 && !seeds.some(sd => hasPhrase(sd, b)));

  // 2. 销量最高的 3 个竞品靠哪些词拿流量
  step('competitors');
  const comp = new Map();
  for (const x of products.list.slice().sort((a, b) => (b.sales || 0) - (a.sales || 0)).slice(0, 3)) {
    const r = add(await xydc.asinKeywords(p.site, x.asin, { pageSize: 200 }, opts));
    for (const k of r.list) {
      const key = lc(k.keyword);
      if (!key) continue;
      const e = comp.get(key) || { traffic: 0, refs: 0, zh: k.zh };
      e.traffic += k.traffic || 0;
      e.refs += 1;
      comp.set(key, e);
    }
  }
  // 没手动填种子词时，再补一个竞品流量词：和第一个种子词共同的词最多的，一样多就取流量大的
  if (!params.seeds?.length && seeds.length < 2) {
    const sw = new Set(w);
    const overlap = (k) => words(k).filter(x => sw.has(x)).length;
    const extra = [...comp.entries()]
      .filter(([k]) => k !== seeds[0] && overlap(k) > 0 && !brands.some(b => hasPhrase(k, b)))
      .sort((a, b) => overlap(b[0]) - overlap(a[0]) || b[1].traffic - a[1].traffic)[0];
    if (extra) seeds.push(extra[0]);
  }

  // 3. 以词找词（有 2 个以上参考 ASIN 才有相关度）
  step('related');
  const cands = new Map();
  for (const seed of seeds) {
    const r = add(await xydc.relatedKeywords(p.site, seed, { referenceAsins: refs, pageSize: 200 }, opts));
    for (const k of r.list) {
      const key = lc(k.keyword);
      const prev = cands.get(key);
      if (key && (!prev || (k.relevance ?? -1) > (prev.relevance ?? -1))) cands.set(key, { ...k, keyword: key, origin: 'related', seed });
    }
  }
  for (const [key, e] of comp) {
    const c = cands.get(key);
    if (c) Object.assign(c, { competitor_refs: e.refs, competitor_traffic: e.traffic });
  }

  // 4. 竞品流量词里以词找词没找到的，按流量取前 150 个补基础指标
  step('metrics');
  const compOnly = [...comp.entries()].filter(([k]) => !cands.has(k)).sort((a, b) => b[1].traffic - a[1].traffic).slice(0, 150);
  if (compOnly.length) {
    const r = add(await xydc.keywordInfo(p.site, compOnly.map(([k]) => k), opts));
    const info = new Map(r.list.map(x => [lc(x.keyword), x]));
    for (const [k, e] of compOnly) {
      cands.set(k, { ...(info.get(k) || {}), keyword: k, zh: info.get(k)?.zh || e.zh || null, relevance: null,
        origin: 'competitor', competitor_refs: e.refs, competitor_traffic: e.traffic });
    }
  }
  const list = [...cands.values()];
  const attrValues = [...new Set(p.variants.flatMap(v => v.values.flatMap(x => lc(x).split(/\s*\/\s*/))).filter(Boolean))];
  const seedWords = [...new Set(seeds.flatMap(words))];
  const ctx = {
    seeds, seedWords, brands, attrValues, medianCvr: median(list.map(c => c.cvr)),
    english: p.site === 'US' || p.site === 'UK',
    attrWords: new Set(attrValues.flatMap(words)),
    typeWords: new Set([...words(p.title), ...seedWords].map(sing)),
  };
  const scoreAll = () => {
    for (const c of list) {
      c.score = score(c, ctx);
      Object.assign(c, { reason: null }, classify(c, ctx, s));
    }
  };
  scoreAll();

  // 5. 能用的前 100 个查 12 周搜索量趋势
  step('trends');
  const top100 = list.filter(c => c.tier !== 'off').sort((a, b) => b.score - a.score).slice(0, 100);
  if (top100.length) {
    const r = add(await xydc.abaTrends(p.site, top100.map(c => c.keyword), 12, opts));
    const byKw = new Map([...r.map].map(([k, v]) => [lc(k), v]));
    for (const c of top100) c.trend = byKw.get(c.keyword) || null;
    scoreAll();
  }

  // 6. 分数最高的 10 个蓝海 / 潜力词看头部竞争：自然位前 10 的商品里评论不到 300 条的占几成
  step('competition');
  const top10 = list.filter(c => c.tier === 'blue' || c.tier === 'promising').sort((a, b) => b.score - a.score).slice(0, 10);
  for (const c of top10) {
    const r = add(await xydc.keywordAsins(p.site, c.keyword, { pageSize: 20 }, opts));
    const ranked = r.list.filter(a => a.organic_rank != null).sort((a, b) => a.organic_rank - b.organic_rank).slice(0, 10);
    const pool = ranked.length ? ranked : r.list.slice(0, 10);
    c.competition = {
      asins: r.total,
      weak_share: pool.length ? pool.filter(a => (a.ratings ?? 0) < 300).length / pool.length : null,
      top: pool.slice(0, 5).map(a => ({ asin: a.asin, title: a.title, ratings: a.ratings, price: a.price, sales: a.sales })),
    };
  }
  if (top10.length) scoreAll();

  // 7. 保存（同一次研究重跑时先清掉旧结果）
  step('saving');
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare('DELETE FROM kw_candidates WHERE run_id = ?').run(runId);
    for (const c of list) {
      const { keyword, score: sc, tier, trend, ...rest } = c;
      Q_ADD.run(runId, keyword, sc, tier, JSON.stringify({
        ...rest, trend: trend ? trend.map(t => t.volume) : null, variants: variantHits(keyword, p.variants),
      }));
    }
    Q_DONE.run(credits, list.length, list.filter(c => c.tier === 'blue').length,
      JSON.stringify({ ...params, seeds, refs, own, brands, site: p.site, title: p.title }), now, runId);
  }).immediate();
  return { credits, total: list.length };
}

// ---------- 排队：一次只跑一个研究；服务重启后接着跑没跑完的 ----------
const queue = [];
let working = false;
async function pump() {
  if (working) return;
  working = true;
  try {
    while (queue.length) {
      const id = queue.shift();
      const started = db.prepare("UPDATE kw_runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'").run(new Date().toISOString(), id);
      if (!started.changes) continue;
      try {
        await research(id);
      } catch (e) {
        console.error('[keywords] 研究失败', id, e.message);
        db.prepare("UPDATE kw_runs SET status = 'failed', step = NULL, error = ?, finished_at = ? WHERE id = ?")
          .run(String(e.message || e).slice(0, 500), new Date().toISOString(), id);
      }
    }
  } finally {
    working = false;
  }
}
function enqueue(runId) {
  queue.push(runId);
  pump();
}
function resume() {
  db.prepare("UPDATE kw_runs SET status = 'queued' WHERE status = 'running'").run();
  db.prepare("SELECT id FROM kw_runs WHERE status = 'queued' ORDER BY id").all().forEach(r => enqueue(r.id));
}

// 西柚的周额度每周一 00:00（北京时间）重置：本周已花多少（按自己记的调用）
function weekStart(now = Date.now()) {
  const sh = new Date(now + 8 * 3600000);
  const sinceMonday = (sh.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(sh.getUTCFullYear(), sh.getUTCMonth(), sh.getUTCDate() - sinceMonday) - 8 * 3600000).toISOString();
}
const weekUsed = () => db.prepare('SELECT IFNULL(SUM(credits), 0) AS c FROM xydc_calls WHERE at >= ?').get(weekStart()).c;

module.exports = {
  settings, productInfo, suggestSeeds, ownAsins, estimate, research, enqueue, resume, weekStart, weekUsed,
  score, classify, variantHits, growthOf, words,
};
