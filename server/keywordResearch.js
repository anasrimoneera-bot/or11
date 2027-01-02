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
// 件数也算（7-tlg.、3-teilig、2er、4-pack、5 pièces）
const MEASURE = /\d+(?:[.,]\d+)?\s*(?:"|''|'|″|′|inch(?:es)?|in\b|cm|mm|m\b|ft|feet|l\b|kg|lbs?|pcs?|pieces?|stück|pz|-?\s*tlg\b\.?|-?\s*teilig\w*|er\b|-?\s*pack\b|pièces?|pezzi|piezas)?(?:\s*[x×]\s*\d+(?:[.,]\d+)?\s*(?:"|'|cm|mm|m\b|ft)?)*/gi;
const CLAUSE = /\s(?:with|w\/|for|featuring|including|mit|für|avec|pour|con|per|para)\s.*$/i;
const COLOURS = new Set(('black white grey gray dark light brown beige blue green red yellow pink purple orange cream taupe ivory gold silver '
  + 'anthracite natural multicolour multicolor and schwarz weiß weiss grau dunkelgrau hellgrau braun blau grün rot gelb rosa lila creme anthrazit natur '
  + 'noir blanc gris foncé clair marron bleu vert rouge jaune rose violet crème nero bianco grigio scuro chiaro marrone blu verde rosso giallo '
  + 'viola crema antracite negro blanco oscuro marrón azul rojo amarillo morado antracita').split(' '));
// 连字符连着的词拆开（Garten-Essgruppe → garten essgruppe，亚马逊搜索词里一般是分开写的）
const words = (s) => String(s).toLowerCase().replace(/(\p{L})-(?=\p{L})/gu, '$1 ').replace(/[^\p{L}\p{N}\s'-]/gu, ' ').split(/\s+/)
  .map(w => w.replace(/^[-']+|[-']+$/g, '')).filter(w => w && w.length > 1 && !/^\d+$/.test(w));
// 德语等的复合词：gartenmöbel 含 garten、polyrattan 含 rattan 都算同一个词（至少 4 个字母才按包含算）
const hit = (kws, w) => kws.some(k => k === w || (w.length >= 4 && k.includes(w)) || (k.length >= 5 && w.includes(k)));
const stemHits = (kw, stems) => {
  const kws = words(kw);
  return stems.filter(s => hit(kws, s)).length;
};
// 介词 / 连词 / 冠词：比较关键词和种子词、标题时不算（tisch mit 6 stühlen set ≈ outdoor tisch und stühle set）
const STOP = new Set(('mit und für von aus der die das with for and or of the a an in on to de la le les et pour avec du des con per di del da '
  + 'para el los las').split(' '));
const content = (s) => words(s).filter(w => !STOP.has(w));
const stemsOf = (title) => [...new Set(content(String(title || '').replace(BRAND_WORDS, ' ').replace(MEASURE, ' ')))]
  .filter(w => w.length >= 4 && !COLOURS.has(w) && !/\d/.test(w));
// 非英文站的配件（罩子、垫子…）：只看关键词主体（mit / für … 前面），德语复合词看词尾（sitzkissen、gartenmöbelabdeckung）
const ACCESSORY = new Set(('cover covers housse housses bâche coussin coussins copertura telo cuscino cuscini fodera '
  + 'funda fundas cubierta lona cojín cojines').split(' '));
const ACCESSORY_DE = ['abdeckung', 'abdeckhaube', 'abdeckplane', 'plane', 'hülle', 'auflage', 'auflagen', 'kissen', 'bezug', 'bezüge', 'ersatzteile'];
const accessoryOf = (s) => words(String(s).replace(CLAUSE, '')).find(w => ACCESSORY.has(w) || ACCESSORY_DE.some(a => w.endsWith(a)));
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
// 书签在亚马逊搜索框里联想用的产品主词（从宽到窄，最多 3 个）：产品名的 2 个词、3 个词；非英文站再加产品名里的长复合词（essgruppe）
function suggestPrefixes(title, site = 'US') {
  const seed = suggestSeeds(title, site)[0];
  if (!seed) return [];
  const w = seed.split(' ');
  const english = site === 'US' || site === 'UK';
  const list = [(english ? w.slice(-2) : w.slice(0, 2)).join(' '), seed];
  if (!english) list.push(w.find(x => x.length >= 8 && !STOP.has(x)));
  return [...new Set(list.filter(Boolean))].slice(0, 3);
}

// ---------- 去亚马逊搜的词：产品核心词 + 使用场景词 ----------
// 核心词 = 标题里产品名那一段（去掉品牌、件数尺寸、颜色、mit / with 后面的配置，最多 4 个词；英文站取最后 3 个词，前面有 twin / queen 这类尺寸就带上），
// 标题里有材质（rattan、holz…）而核心词里没有就补上；场景词 = 同一类使用场景里标题没写的 2 个（garten → balkon、terrasse），
// 标题没写用在哪、但有 for / für … 就用它后面的词；都没有就只搜核心词
const SCENES = {
  EN: { outdoor: ['patio', 'balcony', 'garden'], indoor: ['living room', 'dining room', 'kitchen', 'bedroom'] },
  DE: { outdoor: ['balkon', 'terrasse', 'garten'], indoor: ['wohnzimmer', 'esszimmer', 'küche', 'schlafzimmer'] },
  FR: { outdoor: ['balcon', 'terrasse', 'jardin'], indoor: ['salon', 'salle à manger', 'cuisine', 'chambre'] },
  IT: { outdoor: ['balcone', 'terrazzo', 'giardino'], indoor: ['soggiorno', 'sala da pranzo', 'cucina', 'camera da letto'] },
  ES: { outdoor: ['balcón', 'terraza', 'jardín'], indoor: ['salón', 'comedor', 'cocina', 'dormitorio'] },
};
const FIT_SIZES = ['twin', 'full', 'queen', 'king'];
const trimStop = (ws) => {
  let a = 0;
  let b = ws.length;
  while (a < b && STOP.has(ws[a])) a++;
  while (b > a && STOP.has(ws[b - 1])) b--;
  return ws.slice(a, b);
};
function amazonSearches(title, site = 'US') {
  const t = String(title || '').replace(BRAND_WORDS, ' ').replace(/\s+/g, ' ').trim();
  const english = site === 'US' || site === 'UK';
  const parts = t.replace(MEASURE, '|').split('|').map(s => s.replace(CLAUSE, '').trim()).filter(Boolean);
  const seg = /^\s*\d/.test(t) ? parts.slice().sort((a, b) => words(b).length - words(a).length)[0] : parts[0];
  const all = words(seg || '').filter(x => !COLOURS.has(x) && !/\d/.test(x));
  let core;
  if (english) {
    const w = all.filter(x => !STOP.has(x));
    core = w.slice(-3);
    const size = w.find(x => FIT_SIZES.includes(x));
    if (size && !core.includes(size)) core = [size, ...core];
  } else {
    // 德 / 法 / 意 / 西：前 4 个实词，中间的 de / da 之类留着（salon de jardin、set da pranzo）
    core = [];
    for (const x of all) { if (!STOP.has(x) && core.filter(y => !STOP.has(y)).length >= 4) break; core.push(x); }
    core = trimStop(core);
  }
  if (!core.length) return { core: '', scenes: [] };
  const mat = words(t).find(x => MATERIAL.some(([, xs]) => xs.some(m => x === m || (m.length >= 4 && x.includes(m)))));
  if (mat && !core.some(x => x.includes(mat) || mat.includes(x))) core = english ? [mat, ...core] : [...core, mat];
  const coreText = core.join(' ');
  const titleText = words(t).join(' ');
  const scenes = [];
  // 标题写了用在哪（for kitchen、für den Balkon）就先搜这个
  const use = trimStop(words(t.match(/\s(?:for|für|pour|per|para)\s+([^,;()]+)/i)?.[1] || '').filter(x => !COLOURS.has(x) && !/\d/.test(x))).slice(0, 2);
  if (use.length) scenes.push(`${coreText} ${use.join(' ')}`);
  // 同一类场景里标题没写的：把核心词里的场景词换掉（garten essgruppe → essgruppe balkon）；换完只剩 1 个词就整个核心词后面加（salon de jardin balcon）
  const lang = english ? 'EN' : site;
  const place = groupsIn(t, PLACE, true).find(g => SCENES[lang]?.[g]);
  if (place) {
    // 场景词连同前面的介词一起去掉（da giardino、de jardin）
    const kept = [];
    for (const x of core) {
      if (groupsIn(x, PLACE, true).length) { if (STOP.has(kept[kept.length - 1])) kept.pop(); } else kept.push(x);
    }
    const rest = trimStop(kept);
    const base = rest.filter(x => !STOP.has(x)).length >= 2 ? rest.join(' ') : coreText;
    for (const s of SCENES[lang][place]) {
      if (scenes.length >= 2) break;
      if (!hasPhrase(titleText, s) && !use.join(' ').includes(s)) scenes.push(`${base} ${s}`);
    }
  }
  return { core: coreText, scenes: scenes.slice(0, 2) };
}

// ---------- 产品规格：件数 / 人数 / 材质 / 颜色，关键词和它对不上就不是这个产品（7 件套 vs 9-teilig、4 personen；rattan vs holz）----------
const PIECES = /(\d+)\s*-?\s*(?:tlg\b|teilig|pcs?\b|pieces?\b|pièces?\b|pezzi\b|piezas\b|pz\b)/i;
const SEATS = /(\d+)\s*-?\s*(?:personen|person\b|persons?\b|pers\b|sitzer|sitzplätze|stühle|stuhl\b|chairs?\b|seaters?\b|seats?\b|people\b|personnes?\b|places\b|chaises\b|posti\b|persone\b|sedie\b|plazas\b|personas\b|sillas\b)/i;
const SEATS_FOR = /\b(?:for|für|pour|per|para)\s+(\d+)\b/i;
const DINING = /essgruppe|essgarnitur|dining\s*set|ensemble\s+(?:à|de)\s+(?:manger|repas)|set\s+da\s+pranzo|(?:juego|set|conjunto)\s+de\s+comedor/i;
const groups = (o) => Object.entries(o).map(([k, v]) => [k, v.split(' ')]);
const MATERIAL = groups({ rattan: 'rattan rotin wicker ratán', wood: 'holz wood wooden bois legno madera', acacia: 'akazie acacia', teak: 'teak teck',
  aluminium: 'aluminium aluminum alu', metal: 'metall metal métal metallo stahl steel acier acciaio acero eisen iron ferro hierro',
  plastic: 'kunststoff plastik plastic plastique plastica plástico' });
const COLOUR = groups({ black: 'black schwarz noir nero negro', white: 'white weiß weiss blanc bianco blanco',
  grey: 'grey gray grau gris grigio anthracite anthrazit antracite antracita', brown: 'brown braun marron marrone marrón',
  beige: 'beige creme cream crème crema taupe', blue: 'blue blau bleu blu azul', green: 'green grün vert verde',
  red: 'red rot rouge rosso rojo', yellow: 'yellow gelb jaune giallo amarillo' });
// 室外产品（花园 / 阳台）和室内的词（esszimmer、küche…）对不上，反过来也一样
const PLACE = groups({ outdoor: 'garten garden outdoor terrasse balkon patio jardin giardino jardín exterior', camping: 'camping',
  indoor: 'esszimmer esstisch wohnzimmer küche schlafzimmer indoor kitchen bedroom cuisine soggiorno cucina cocina' });
// 材质按包含算（polyrattan、akazienholz），颜色按词尾算（dunkelgrau），不到 4 个字母的要整词一样
const groupsIn = (s, list, contains) => {
  const ws = words(s);
  return list.filter(([, xs]) => ws.some(w => xs.some(x => w === x || (x.length >= 4 && (contains ? w.includes(x) : w.endsWith(x)))))).map(([k]) => k);
};
const countIn = (s, re) => { const m = re.exec(String(s || '')); return m ? Number(m[1]) : null; };
const seatsIn = (s) => countIn(s, SEATS) ?? countIn(s, SEATS_FOR);
// 整组款式都算：件数 / 人数 = 标题 + 各款式值里写的；餐桌椅没写人数就按 件数 - 1（7 件套 = 1 桌 6 椅）；
// 颜色要每个款式都认得出颜色才比（款式值是别的语言时不比）
function specOf(p) {
  const texts = [p.title, ...p.variants.map(v => v.values.join(' '))];
  const pieces = new Set(texts.map(t => countIn(t, PIECES)).filter(n => n > 1));
  const seats = new Set(texts.map(seatsIn).filter(n => n > 0));
  if (!seats.size && DINING.test(p.title)) pieces.forEach(n => { if (n >= 3) seats.add(n - 1); });
  const known = p.variants.length <= 1 || p.variants.every(v => groupsIn(v.values.join(' '), COLOUR, false).length);
  return {
    pieces, seats, materials: new Set(groupsIn(p.title, MATERIAL, true)), places: new Set(groupsIn(p.title, PLACE, true)),
    colours: known ? new Set(texts.flatMap(t => groupsIn(t, COLOUR, false))) : new Set(),
  };
}
function mismatchOf(kw, spec) {
  if (!spec) return null;
  const n = countIn(kw, PIECES);
  if (n != null && spec.pieces.size && !spec.pieces.has(n)) return 'pieces';
  const seat = seatsIn(kw);
  if (seat != null && spec.seats.size && !spec.seats.has(seat)) return 'seats';
  const mats = groupsIn(kw, MATERIAL, true);
  if (mats.length && spec.materials.size && !mats.some(m => spec.materials.has(m))) return 'material';
  const cols = groupsIn(kw, COLOUR, false);
  if (cols.length && spec.colours.size && !cols.some(c => spec.colours.has(c))) return 'colour';
  const places = groupsIn(kw, PLACE, true);
  if (places.length && spec.places?.size && !places.some(x => spec.places.has(x))) return 'place';
  return null;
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

// 档位：blue 蓝海 / promising 潜力 / red 红海 / off 不适用（reason 说明为什么）。
// relevant = 和这个产品严格相关（面板默认只显示这些）：品牌 / 信息类 / ASIN / 别的产品 / 规格对不上 / 不相关 / 只沾边的都不算；
// 搜索量太少、西柚没有搜索量、分数低的还是相关词，只是进不了 蓝海 / 潜力 / 红海
function classify(c, ctx, s) {
  const off = (reason, extra) => ({ tier: 'off', reason, relevant: false, ...extra });
  const kw = c.keyword;
  // 英文站：产品名词不在标题 / 种子词里（topper、cover、frame…）→ 是别的产品，西柚也说很相关的除外；
  // 其他站：关键词主体是配件（产品本身是配件的不算）
  if (!(c.relevance >= s.minRelevance)) {
    const head = ctx.english ? headNoun(kw, ctx.attrWords) : null;
    if (head && !ctx.typeWords.has(head)) return off('other_product');
    if (!ctx.english && !ctx.accessory && accessoryOf(kw)) return off('other_product');
  }
  if (ctx.brands.some(b => hasPhrase(kw, b))) return off('brand');
  if (INFO_PHRASES.some(p => hasPhrase(kw, p))) return off('info');
  if (/\bb0[a-z0-9]{8}\b/i.test(kw)) return off('asin');
  const mismatch = mismatchOf(kw, ctx.spec);
  if (mismatch) return off('mismatch', { mismatch });
  // 有西柚相关度就按它；没有（没参考 ASIN、只出现在竞品流量词里、或这个站点西柚给不出相关度）按词判断：
  // 包含某个种子词的每个词 / 买家搜这个词点得最多的商品在我们的参考 ASIN 里 / 有 2 个标题里的词 /
  // 至少 2 个竞品靠它拿流量、又和标题或种子词有共同词 → 相关；只有 1 个标题里的词 → 沾边（最多算潜力）
  let relevant;
  let broad;
  if (c.relevance != null) {
    relevant = c.relevance >= s.minRelevance;
    broad = c.relevance >= 40;
  } else {
    const kws = words(kw);
    const seedMatch = ctx.seeds.some(sd => { const cw = content(sd); return cw.length > 0 && cw.every(w => hit(kws, w)); });
    const titleHits = (ctx.titleStems || []).filter(w => hit(kws, w)).length;
    const clicked = (c.top_asins || []).some(a => ctx.refSet?.has(a));
    const seedHit = ctx.seedWords.some(w => hit(kws, w));
    const refs = c.competitor_refs || 0;
    relevant = seedMatch || clicked || titleHits >= 2 || (refs >= 2 && (titleHits >= 1 || seedHit));
    broad = relevant || titleHits >= 1;
  }
  // 只沾边的（西柚相关度 40~60，或和标题只有 1 个词对得上）不算；提到同组其他款式尺寸 / 颜色的照样算（归到那一款）
  if (!relevant && broad && variantHits(kw, ctx.variants || [])?.length) relevant = true;
  if (!relevant) return off(broad ? 'loose' : 'irrelevant');
  const ok = (tier, reason = null) => ({ tier, reason, relevant: true });
  if (c.volume == null) return ok('off', 'no_data');
  if (c.volume < s.minVolume) return ok('off', 'low_volume');
  if (c.difficulty_tier === 'difficult' || c.difficulty_tier === 'very_difficult' || (c.top3_click || 0) >= 0.6) return ok('red');
  if (c.score >= 70) return ok('blue');
  if (c.score >= 50) return ok('promising');
  return ok('off', 'weak');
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

// 开始前估算要花的额度（按西柚计费规则）：参考 ASIN 来自亚马逊时查 20 个的品牌（40）+ 30 个分两批反查（每批 100 个词 25），
// 否则西柚商品库找（10）+ 一批反查（25）；每个种子词 50、补指标 15、亚马逊联想词每 10 个 1、长尾第二轮 60、趋势 60、头部竞争 10
function estimate(seedCount, fromAmazon = true, suggestCount = 0) {
  return (fromAmazon ? 40 + 50 : 10 + 25) + seedCount * 50 + 15 + Math.ceil(suggestCount / 10) + 60 + 60 + 10;
}

// ---------- 亚马逊：各站点域名和随机配送邮编（大城市，避开海岛 / 偏远地区），搜索词 = 产品页上的完整标题去掉我们的占位品牌 ----------
const AMAZON = {
  US: { host: 'www.amazon.com', zips: ['10001', '90012', '60601', '77002', '85004', '19103', '78205', '92101', '75201', '95113', '98101', '33131', '30303', '02108', '80202'] },
  UK: { host: 'www.amazon.co.uk', zips: ['SW1A 1AA', 'M1 1AE', 'B1 1BB', 'LS1 1UR', 'G1 1XQ', 'L1 8JQ', 'BS1 4DJ', 'EH1 1YZ', 'CF10 1EP', 'NE1 7RU', 'NG1 5FS', 'S1 2HE'] },
  DE: { host: 'www.amazon.de', zips: ['10115', '20095', '80331', '50667', '60311', '70173', '40213', '04109', '44135', '45127', '28195', '01067', '30159', '90402'] },
  FR: { host: 'www.amazon.fr', zips: ['75001', '13001', '69001', '31000', '06000', '44000', '67000', '34000', '33000', '59000'] },
  IT: { host: 'www.amazon.it', zips: ['00118', '20121', '80121', '10121', '16121', '40121', '50122', '70121', '30121', '37121'] },
  ES: { host: 'www.amazon.es', zips: ['28001', '08001', '46001', '41001', '50001', '29001', '30001', '48001', '47001', '15001'] },
};
const amazonQuery = (title) => String(title || '').replace(BRAND_WORDS, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
// ---------- 执行一次研究 ----------
const Q_RUN = db.prepare('SELECT * FROM kw_runs WHERE id = ?');
const Q_STEP = db.prepare('UPDATE kw_runs SET step = ?, credits_used = ? WHERE id = ?');
const Q_ADD = db.prepare('INSERT OR REPLACE INTO kw_candidates (run_id, keyword, score, tier, data) VALUES (?, ?, ?, ?, ?)');
const Q_DONE = db.prepare(`UPDATE kw_runs SET status = 'done', step = NULL, credits_used = ?, total = ?, blue = ?, params = ?, error = NULL, finished_at = ?
  WHERE id = ?`);
const lc = (k) => String(k || '').toLowerCase().trim();
// 去重、大写、只留 10 位的 ASIN，顺序不变
const asinList = (list) => [...new Set((Array.isArray(list) ? list : []).map(a => String(a || '').trim().toUpperCase()).filter(a => /^[A-Z0-9]{10}$/.test(a)))];

const SPARSE = 15;   // 少于这么多个词 = 西柚这段时间数据太少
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

  // 1. 参考 ASIN：面板上「去亚马逊搜」用完整标题、随机邮编搜到的前 30 个自然结果（按页面顺序）+ 我们订单里的；
  //    没给就退回到西柚商品库按标题里的词找（没结果不扣额度）
  step('asins');
  const own = ownAsins(run.country, p.variants.map(v => v.sku));
  const picked = asinList(params.asins).slice(0, 30);
  let searched = picked;
  let brandNames = [];
  if (!picked.length) {
    const w = words(suggestSeeds(p.title, p.site)[0] || '');
    for (const t of [...new Set([w.slice(-3), w.slice(-2)].filter(x => x.length).map(x => x.join(' ')))]) {
      const r = add(await xydc.searchProducts(p.site, { include: t.split(' '), pageSize: 10 }, opts));
      if (!r.list.length) continue;
      searched = r.list.slice().sort((a, b) => (b.sales || 0) - (a.sales || 0)).map(x => x.asin);
      brandNames = r.list.map(x => x.brand);
      break;
    }
  }
  const refs = asinList([...own, ...searched]).slice(0, 20); // 西柚相关度最多用 20 个参考 ASIN
  // 参考商品的品牌（带品牌的词不推荐）：亚马逊搜来的 ASIN 查一次基础信息（每个 2 额度）
  if (picked.length) brandNames = add(await xydc.asinInfo(p.site, refs, opts)).list.map(x => x.brand);
  const brandList = (seedList) => [...new Set([...brandNames.map(lc), ...s.blocklist, 'vidaxl', 'b2bsxlj', 'homeroots'])]
    .filter(b => b.length >= 3 && !seedList.some(sd => hasPhrase(sd, b)));

  // 2. 竞品流量词：全部参考 ASIN（亚马逊搜到的 30 个 + 我们订单里的）20 个一批一起反查近 7 天靠哪些词拿流量，
  //    refs = 几个 ASIN 靠这个词拿流量；合起来不到 15 个词 = 西柚这个站点数据少（欧洲站的小众产品常见）→
  //    改查近 12 个月，后面以词找词也按 12 个月
  step('competitors');
  const pool = asinList([...searched, ...own]).slice(0, 40);
  const merge = (map, list) => {
    for (const k of list) {
      const key = lc(k.keyword);
      if (!key) continue;
      const e = map.get(key) || { traffic: 0, asins: new Set(), zh: k.zh, relevance: null };
      e.traffic += k.traffic || 0;
      k.asins.forEach(a => e.asins.add(a));
      if (k.relevance != null) e.relevance = Math.max(e.relevance ?? 0, k.relevance);
      e.refs = e.asins.size;
      map.set(key, e);
    }
  };
  const compOf = async (months) => {
    const map = new Map();
    for (let i = 0; i < pool.length; i += 20) merge(map, add(await xydc.multiAsinKeywords(p.site, pool.slice(i, i + 20), { pageSize: 100, months }, opts)).list);
    return map;
  };
  let months = 0;
  let comp = await compOf(0);
  if (comp.size < SPARSE && pool.length) {
    months = 12;
    comp = await compOf(months);
  }
  // 子体近 12 个月也没什么词（新上架的常见）→ 每个 ASIN 再按父体（同一组款式合起来）反查近 12 个月，没数据不扣额度
  const childWords = comp.size;
  if (months && comp.size < SPARSE) {
    for (const asin of pool.slice(0, 30)) merge(comp, add(await xydc.parentAsinKeywords(p.site, asin, { pageSize: 100, months }, opts)).list);
  }
  const funnel = {
    asins: pool.length, asins_with_data: new Set([...comp.values()].flatMap(e => [...e.asins])).size,
    reverse: comp.size, parent: comp.size - childWords, parent_checked: months && childWords < SPARSE ? Math.min(pool.length, 30) : 0,
  };
  // 亚马逊搜索框联想词（书签在亚马逊页面上取回来的，买家真实在搜的词）
  const suggest = [...new Set((params.suggest || []).map(lc).filter(k => k && k.length <= 80 && !/\bb0[a-z0-9]{8}\b/i.test(k)))].slice(0, 300);
  const spec = specOf(p);

  // 种子词：手填的；没填就用竞品流量词里的 2 个（几个竞品都有的优先，再看和标题有几个共同词、流量，不超过 4 个词、
  // 不重复、非英文站不要配件词），都没有再从标题里推
  const english = p.site === 'US' || p.site === 'UK';
  const titleStems = stemsOf(p.title);
  const accessoryProduct = !!accessoryOf(p.title);
  let seeds = (params.seeds || []).map(lc).filter(Boolean).slice(0, 3);
  let seedFrom = seeds.length ? 'manual' : null;
  if (!seeds.length) {
    const noBrand = brandList([]);
    const common = (k) => Math.min(2, stemHits(k, titleStems));
    const usable = (k) => content(k).length <= 4 && !noBrand.some(b => hasPhrase(k, b)) && !/\bb0[a-z0-9]{8}\b/i.test(k)
      && (english || accessoryProduct || !accessoryOf(k)) && !mismatchOf(k, spec);
    const want = months ? 4 : 2;   // 近 12 个月模式不带参考 ASIN，以词找词便宜，多查两个
    const pick = (k) => {
      const key = content(k).sort().join(' ');
      if (seeds.length < want && !seeds.some(sd => content(sd).sort().join(' ') === key)) seeds.push(k);
    };
    [...comp.entries()].filter(([k]) => usable(k))
      .sort((a, b) => (b[1].refs >= 2) - (a[1].refs >= 2) || common(b[0]) - common(a[0]) || b[1].traffic - a[1].traffic)
      .forEach(([k]) => pick(k));
    const fromComp = seeds.length;
    // 竞品流量词不够就用亚马逊联想词补：和标题共同词多、短的优先
    suggest.filter(k => usable(k) && common(k) >= 1).sort((a, b) => common(b) - common(a) || content(a).length - content(b).length).forEach(pick);
    if (seeds.length) seedFrom = !fromComp ? 'amazon' : fromComp < seeds.length ? 'mixed' : 'competitors';
  }
  if (!seeds.length) {
    seeds = suggestSeeds(p.title, p.site).map(lc);
    seedFrom = 'title';
  }
  if (!seeds.length) throw new Error('没有种子词：请先「去亚马逊搜」取参考 ASIN，或手动填一个种子词');
  const brands = brandList(seeds);

  // 3. 以词找词（有 2 个以上参考 ASIN 才有相关度）；近 7 天词太少的种子词改查近 12 个月。
  //    参考 ASIN 近 7 天都没流量词时西柚算不出相关度，这时不带参考 ASIN（省 4/5 额度）
  step('related');
  const cands = new Map();
  let monthly = months > 0;
  for (const seed of seeds) {
    let r = add(await xydc.relatedKeywords(p.site, seed, { referenceAsins: months ? [] : refs, pageSize: 200, months }, opts));
    if (!months && r.list.length < SPARSE) {
      const more = add(await xydc.relatedKeywords(p.site, seed, { referenceAsins: refs, pageSize: 200, months: 12 }, opts));
      if (more.list.length > r.list.length) { r = more; monthly = true; }
    }
    for (const k of r.list) {
      const key = lc(k.keyword);
      const prev = cands.get(key);
      if (key && (!prev || (k.relevance ?? -1) > (prev.relevance ?? -1))) cands.set(key, { ...k, keyword: key, origin: 'related', seed });
    }
  }
  funnel.related = cands.size;
  for (const [key, e] of comp) {
    const c = cands.get(key);
    if (c) Object.assign(c, { competitor_refs: e.refs, competitor_traffic: e.traffic });
  }

  // 4. 以词找词没找到的反查词（按流量前 150 个）和亚马逊联想词补基础指标，三种来源的词合在一起
  step('metrics');
  const compOnly = [...comp.entries()].filter(([k]) => !cands.has(k)).sort((a, b) => b[1].traffic - a[1].traffic).slice(0, 150);
  const sugOnly = suggest.filter(k => !cands.has(k) && !comp.has(k));
  if (compOnly.length || sugOnly.length) {
    const r = add(await xydc.keywordInfo(p.site, [...compOnly.map(([k]) => k), ...sugOnly], opts));
    const info = new Map(r.list.map(x => [lc(x.keyword), x]));
    for (const [k, e] of compOnly) {
      cands.set(k, { ...(info.get(k) || {}), keyword: k, zh: info.get(k)?.zh || e.zh || null, relevance: e.relevance,
        origin: 'competitor', competitor_refs: e.refs, competitor_traffic: e.traffic });
    }
    for (const k of sugOnly) cands.set(k, { ...(info.get(k) || {}), keyword: k, zh: info.get(k)?.zh || null, relevance: null, origin: 'amazon' });
  }
  for (const k of suggest) if (cands.has(k)) cands.get(k).amazon = true;
  const list = [...cands.values()];
  // 参考 ASIN 在西柚没什么流量数据时相关度全是 0 / 个位数，没有参考价值 → 不用它，按词判断
  const rels = list.map(c => c.relevance).filter(x => x != null);
  const relevanceBy = rels.length && Math.max(...rels) >= 40 ? 'xydc' : 'words';
  if (relevanceBy === 'words') for (const c of list) { c.xydc_relevance = c.relevance; c.relevance = null; }
  const attrValues = [...new Set(p.variants.flatMap(v => v.values.flatMap(x => lc(x).split(/\s*\/\s*/))).filter(Boolean))];
  const seedWords = [...new Set(seeds.flatMap(content))];
  const ctx = {
    seeds, seedWords, brands, attrValues, medianCvr: median(list.map(c => c.cvr)), english, titleStems,
    attrWords: new Set(attrValues.flatMap(words)),
    typeWords: new Set([...words(p.title), ...seedWords].map(sing)),
    refSet: new Set([...own, ...searched]), accessory: accessoryProduct, spec, variants: p.variants,
  };
  const scoreAll = () => {
    for (const c of list) {
      c.score = score(c, ctx);
      Object.assign(c, { reason: null, mismatch: null }, classify(c, ctx, s));
    }
  };
  scoreAll();

  // 4b. 长尾第二轮：严格相关的词里搜索量最高、还没当过种子词的 6 个再各以词找词一次（不带参考 ASIN，每 20 个词 1 额度），
  //     找到的新词（多是带尺寸 / 人数 / 材质 / 用途的长尾词）一起筛
  const usedSeeds = new Set(seeds.map(sd => content(sd).sort().join(' ')));
  // 近 12 个月模式下很多词这时还没有搜索量（后面查 52 周趋势才补上），没搜索量的按反查流量排在后面
  const seeds2 = list.filter(c => c.relevant && content(c.keyword).length <= 4 && !usedSeeds.has(content(c.keyword).sort().join(' ')))
    .sort((a, b) => (b.volume ?? -1) - (a.volume ?? -1) || (b.competitor_traffic || 0) - (a.competitor_traffic || 0)).slice(0, 6).map(c => c.keyword);
  funnel.longtail = 0;
  if (seeds2.length) {
    step('related');
    for (const seed of seeds2) {
      const r = add(await xydc.relatedKeywords(p.site, seed, { pageSize: 200, months: monthly ? 12 : 0 }, opts));
      for (const k of r.list) {
        const key = lc(k.keyword);
        if (!key || cands.has(key)) continue;
        const c = { ...k, keyword: key, relevance: null, origin: 'related', seed, pass: 2 };
        cands.set(key, c);
        list.push(c);
        funnel.longtail++;
      }
    }
    if (funnel.longtail) scoreAll();
  }
  funnel.seeds2 = seeds2;

  // 5. 能用的前 100 个查 12 周搜索量趋势。近 12 个月模式查 52 周（每 20 个词·周 1 额度，所以最多 40 个）：
  //    最新一周没有搜索量的（季节性产品淡季常见）用这 52 周里有数据那几周的平均，和以词找词按 12 个月给的周平均一致
  step('trends');
  const need = list.filter(c => c.tier !== 'off' || (months && c.relevant && c.reason === 'no_data'))
    .sort((a, b) => (b.tier !== 'off') - (a.tier !== 'off')
      || (a.tier !== 'off' ? b.score - a.score : (b.competitor_traffic || 0) - (a.competitor_traffic || 0)))
    .slice(0, months ? 40 : 100);
  if (need.length) {
    const r = add(await xydc.abaTrends(p.site, need.map(c => c.keyword), months ? 52 : 12, opts));
    const byKw = new Map([...r.map].map(([k, v]) => [lc(k), v]));
    for (const c of need) {
      const t = byKw.get(c.keyword) || null;
      c.trend = t ? t.slice(-12) : null;
      const v = (t || []).map(x => x.volume).filter(x => x != null);
      if (c.volume == null && v.length >= 4) Object.assign(c, { volume: Math.round(v.reduce((a, x) => a + x, 0) / v.length), volume_from: 'aba52' });
    }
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
    Object.assign(funnel, { amazon: suggest.length, total: list.length, relevant: list.filter(c => c.relevant).length });
    Q_DONE.run(credits, list.length, list.filter(c => c.tier === 'blue').length,
      JSON.stringify({ ...params, seeds, seed_from: seedFrom, refs, own, brands, ref_source: picked.length ? 'amazon' : 'xydc',
        period: monthly ? 'months12' : 'last7days', relevance_by: relevanceBy, funnel, site: p.site, title: p.title }),
      now, runId);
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
  settings, productInfo, suggestSeeds, suggestPrefixes, ownAsins, estimate, research, enqueue, resume, weekStart, weekUsed, AMAZON, amazonQuery, amazonSearches,
  score, classify, variantHits, growthOf, words, specOf, mismatchOf,
};
