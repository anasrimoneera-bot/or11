// 商品分类：修复乱码（ä/ö/ü/ß 等被上游写成「?」，如 M?bel → Möbel）+ 中文翻译。
// 供应商分类就是 Google 商品分类（Google Product Taxonomy），各语言版本按分类 ID 一一对应；
// category-taxonomy.json 存各语言的分类名（按 ID 对齐，parent 为父级下标）和中文名。
const TAX = require('./category-taxonomy.json');

// 供应商自定义、不在 Google 分类表里的分类名（按语言）：分类表没有译名时按最后一级名称补译
const EXTRA_ZH = {
  de: { 'TV-Möbel': '电视柜', Gartenboxen: '户外储物箱', Andere: '其他' },
  en: { Other: '其他', Others: '其他' },
  fr: { Autre: '其他', Autres: '其他' },
  it: { Altro: '其他', Altri: '其他' },
  es: { Otro: '其他', Otros: '其他' },
  nl: { Overig: '其他', Overige: '其他', Andere: '其他' },
  pl: { Inne: '其他', Pozostałe: '其他' },
};

// 供应商用的是旧版 Google 分类：第一级名称跟现在的分类表不一样（下级照旧）。
// 查不到译名时把第一级换成现名再查一次。
const ROOT_ALIAS = {
  de: { 'Tier- & Haustierbedarf': 'Tiere & Tierbedarf', 'Fahrzeuge & Zubehör': 'Fahrzeuge & Teile' },
};

const LANG_OF_COUNTRY = { 美国: 'en', 英国: 'en', 德国: 'de', 法国: 'fr', 荷兰: 'nl', 意大利: 'it', 西班牙: 'es', 波兰: 'pl' };
const SEP = ' > ';

// 乱码比对键：非 ASCII 字符和「?」都记成「?」，于是 M?bel、Möbel 得到同一个键
const qKey = (s) => String(s).replace(/[^\x00-\x7F]|\?/g, '?');
// 乱码字符：「?」或 Unicode 替换字符「�」
const BAD = /[?\uFFFD]/;
const isBad = (c) => c === '?' || c === '\uFFFD';
// 只在唯一时记录；同键不同值记成 null（有歧义就不猜）
const putUnique = (m, k, v) => { if (!m.has(k)) m.set(k, v); else if (m.get(k) !== v) m.set(k, null); };

// 含非 ASCII 字母的单词（≥3 个字符），按长度从长到短：用来修复分类表里没有的名称（如 TV-M?bel）
function wordList(names) {
  const m = new Map();
  for (const n of names) {
    for (const w of String(n).split(/[^\p{L}]+/u)) {
      if (w.length >= 3 && /[^\x00-\x7F]/.test(w)) m.set(w.toLowerCase(), w.toLowerCase());
    }
  }
  return [...m.values()].sort((a, b) => b.length - a.length).map(w => ({ q: qKey(w), w }));
}
// 按单词片段修复「?」：片段和已知单词对得上、且覆盖到「?」时，用该单词的字母替换「?」
function fixByWords(seg, words) {
  const low = qKey(seg).toLowerCase();
  const chars = seg.split('');
  for (const { q, w } of words) {
    for (let at = low.indexOf(q); at >= 0; at = low.indexOf(q, at + 1)) {
      for (let j = 0; j < q.length; j++) {
        if (!isBad(chars[at + j])) continue;
        const wordStart = at + j === 0 || !/\p{L}/u.test(chars[at + j - 1]);
        chars[at + j] = wordStart ? w[j].toUpperCase() : w[j];
      }
    }
    if (!BAD.test(chars.join(''))) break;
  }
  return chars.join('');
}

// 宽松比对键：忽略大小写 / 多余空格，「&」与各语言的「和」（und/and/et/e/y/en/i）视为相同
const looseKey = (s) => String(s).toLowerCase().replace(/\s+(?:&|und|and|et|e|y|en|i)\s+/g, ' & ').replace(/\s+/g, ' ').trim();

const cache = new Map();
function dict(lang) {
  if (cache.has(lang)) return cache.get(lang);
  const names = TAX[lang];
  const d = { pathZh: new Map(), leafZh: new Map(), loosePath: new Map(), looseLeaf: new Map(), qPath: new Map(), qLeaf: new Map(), words: wordList(names || []) };
  if (names) {
    const paths = [];
    names.forEach((name, i) => {
      const p = TAX.parent[i];
      paths[i] = p >= 0 ? paths[p] + SEP + name : name;
    });
    paths.forEach((path, i) => {
      d.pathZh.set(path, TAX.zh[i]);
      putUnique(d.leafZh, names[i], TAX.zh[i]);
      putUnique(d.loosePath, looseKey(path), TAX.zh[i]);
      putUnique(d.looseLeaf, looseKey(names[i]), TAX.zh[i]);
      putUnique(d.qPath, qKey(path), path);
      putUnique(d.qLeaf, qKey(names[i]), names[i]);
    });
  }
  cache.set(lang, d);
  return d;
}
const dictOf = (country) => dict(LANG_OF_COUNTRY[country] || 'en');

// 修复分类路径（「A > B > C」）里的「?」。依次：按整条路径前缀匹配分类表 → 按单级名称匹配 →
// 该国已有的正确分类名（extra.seg：qKey → 名称）→ 按单词片段修复（分类表 + 该国分类里的单词）；
// 都对不上的「?」保持原样。
function repairPath(country, path, extra) {
  if (!path || !BAD.test(path)) return path;
  const d = dictOf(country);
  // 2 字节的 UTF-8 字符（é ü ä 等）被按单字节解码时会变成两个「�」：先合成一个再修
  const segs = path.replace(/\uFFFD\uFFFD/g, '\uFFFD').split(SEP);
  for (let i = 0; i < segs.length; i++) {
    if (!BAD.test(segs[i])) continue;
    const k = qKey(segs[i]);
    const full = d.qPath.get(qKey(segs.slice(0, i + 1).join(SEP)));
    const fix = (full && full.split(SEP)[i]) || d.qLeaf.get(k) || extra?.seg.get(k);
    if (fix) segs[i] = fix;
    else {
      segs[i] = fixByWords(segs[i], d.words);
      if (BAD.test(segs[i]) && extra) segs[i] = fixByWords(segs[i], extra.words);
    }
  }
  return segs.join(SEP);
}

// 接口展示用：按国家 + 路径缓存修复结果（分类数有限），库里的存量数据还没修好时页面也显示正确名称
const fixedCache = new Map();
function displayPath(country, path) {
  if (!path || !BAD.test(path)) return path;
  const k = country + '\n' + path;
  if (!fixedCache.has(k)) {
    if (fixedCache.size > 50000) fixedCache.clear();
    fixedCache.set(k, repairPath(country, path));
  }
  return fixedCache.get(k);
}

// 分类路径最后一级的中文名：BOSS 手工设置（overrides：完整路径 → 中文）优先，
// 其次整条路径匹配分类词典，再按最后一级名称找（名称唯一时）；找不到返回 null
function zhLeaf(country, path, overrides) {
  if (!path) return null;
  const hit = overrides?.get(path) || dictZh(country, path);
  if (hit) return hit;
  const segs = path.split(SEP);
  const alias = ROOT_ALIAS[LANG_OF_COUNTRY[country] || 'en']?.[segs[0]];
  return (alias && dictZh(country, [alias, ...segs.slice(1)].join(SEP))) || autoZh(country).get(path) || null;
}

// ---- 跨国家自动对齐译名 ----
// 供应商各国用的是不同年代 / 自己改过名的分类（意大利「Mobili」、荷兰「Dierbenodigdheden」…），分类表里查不到。
// 同一个 SKU 在各国是同一个商品、分类层级一一对应：拿它在已能翻译的国家（德国 / 美国 …）里的分类译名，
// 按层级补给查不到的那一级。在分类计数子进程里算好存进 category_zh_auto，接口只读这张表（按国家缓存 60 秒）。
const AUTO_TTL = 60000;
const autoCache = new Map();
let Q_AUTO = null;
function autoZh(country) {
  const hit = autoCache.get(country);
  if (hit && Date.now() - hit.at < AUTO_TTL) return hit.map;
  let map = new Map();
  try {
    if (!Q_AUTO) Q_AUTO = require('./db').prepare('SELECT category, zh FROM category_zh_auto WHERE country = ?');
    map = new Map(Q_AUTO.all(country).map(r => [r.category, r.zh]));
  } catch { /* 表还没建好时当作没有 */ }
  autoCache.set(country, { at: Date.now(), map });
  return map;
}

// 参照国家顺序：先用分类译名最全的
const REF_ORDER = ['德国', '美国', '英国', '法国', '意大利', '西班牙', '荷兰', '波兰'];
const SAMPLES = 5; // 每条分类路径最多看几个 SKU

function learnCategoryZh(db, country) {
  const hasMaster = (c) => !!db.prepare('SELECT 1 FROM country_master_uploads WHERE country = ? LIMIT 1').get(c);
  const manual = (c) => new Map(db.prepare('SELECT category, zh FROM category_zh WHERE country = ?').all(c).map(r => [r.category, r.zh]));
  const others = REF_ORDER.filter(c => c !== country);
  const getters = new Map();
  for (const c of others) {
    const q = hasMaster(c)
      ? db.prepare('SELECT category_path AS p FROM country_master_skus WHERE country = ? AND sku = ?')
      : db.prepare("SELECT REPLACE(category_path, '/', ' > ') AS p FROM dropxl_products WHERE country = ? AND code = ?");
    getters.set(c, { q, manual: manual(c), memo: new Map() });
  }
  const own = manual(country);
  // 只用分类表 / 手工译名判断「这一级有没有译名」，不用自动学来的（不然学过一次就不再更新）
  const baseZh = (c, path, ov) => {
    const segs = path.split(SEP);
    return segs.map((_, i) => {
      const p = segs.slice(0, i + 1).join(SEP);
      const h = ov?.get(p) || dictZh(c, p);
      if (h) return h;
      const alias = ROOT_ALIAS[LANG_OF_COUNTRY[c] || 'en']?.[segs[0]];
      return alias ? dictZh(c, [alias, ...segs.slice(1, i + 1)].join(SEP)) : null;
    });
  };

  // 找出缺译名的路径，每条留几个 SKU
  const src = hasMaster(country)
    ? db.prepare('SELECT sku AS k, category_path AS p FROM country_master_skus WHERE country = ?')
    : db.prepare("SELECT code AS k, REPLACE(category_path, '/', ' > ') AS p FROM dropxl_products WHERE country = ?");
  const need = new Map(); // fixed path → { zh: [...], skus: [] }
  const checked = new Map();
  for (const r of src.iterate(country)) {
    if (!r.p) continue;
    const path = displayPath(country, r.p);
    let ent = checked.get(path);
    if (ent === undefined) {
      const zh = baseZh(country, path, own);
      ent = zh.every(Boolean) ? null : { zh, skus: [] };
      checked.set(path, ent);
      if (ent) need.set(path, ent);
    }
    if (ent && ent.skus.length < SAMPLES) ent.skus.push(String(r.k));
  }

  const votes = new Map(); // prefix → Map(zh → 票数)
  for (const [path, ent] of need) {
    const segs = path.split(SEP);
    for (const sku of ent.skus) {
      for (const c of others) {
        const g = getters.get(c);
        const op = g.q.get(c, sku)?.p;
        if (!op) continue;
        const ofix = displayPath(c, op);
        if (ofix.split(SEP).length !== segs.length) continue; // 层级对不上不用
        let ozh = g.memo.get(ofix);
        if (!ozh) { ozh = baseZh(c, ofix, g.manual); g.memo.set(ofix, ozh); }
        if (!ozh.some(Boolean)) continue;
        segs.forEach((_, i) => {
          if (ent.zh[i] || !ozh[i]) return;
          const prefix = segs.slice(0, i + 1).join(SEP);
          if (!votes.has(prefix)) votes.set(prefix, new Map());
          const v = votes.get(prefix);
          v.set(ozh[i], (v.get(ozh[i]) || 0) + 1);
        });
        break; // 一个 SKU 用一个参照国家就够
      }
    }
  }

  const del = db.prepare('DELETE FROM category_zh_auto WHERE country = ?');
  const ins = db.prepare('INSERT OR REPLACE INTO category_zh_auto (country, category, zh) VALUES (?, ?, ?)');
  db.transaction(() => {
    del.run(country);
    for (const [prefix, v] of votes) ins.run(country, prefix, [...v].sort((a, b) => b[1] - a[1])[0][0]);
  })();
  return { missing: need.size, learned: votes.size };
}
function dictZh(country, path) {
  const d = dictOf(country);
  const leaf = path.split(SEP).pop();
  return d.pathZh.get(path) || d.leafZh.get(leaf)
    || d.loosePath.get(looseKey(path)) || d.looseLeaf.get(looseKey(leaf))
    || EXTRA_ZH[LANG_OF_COUNTRY[country] || 'en']?.[leaf] || null;
}

// 路径每一级的中文名（没有译名的那一级为 null）
function zhPath(country, path, overrides) {
  if (!path) return [];
  const segs = path.split(SEP);
  return segs.map((_, i) => zhLeaf(country, segs.slice(0, i + 1).join(SEP), overrides));
}

// 修复库里该国所有带「?」的分类（总表 + 库存表），在子进程里调用（扫该国全部行）
function repairStoredCategories(db, country) {
  // 该国已有的正确分类名 / 单词，作为分类表之外的兜底词库
  const seg = new Map();
  const names = [];
  const addSegs = (path, sep) => {
    for (const x of String(path || '').split(sep).map(t => t.trim())) {
      if (x && !BAD.test(x)) { putUnique(seg, qKey(x), x); names.push(x); }
    }
  };
  for (const r of db.prepare('SELECT DISTINCT category_path FROM country_master_skus WHERE country = ?').iterate(country)) addSegs(r.category_path, SEP);
  for (const r of db.prepare('SELECT DISTINCT category_path FROM dropxl_products WHERE country = ?').iterate(country)) addSegs(r.category_path, '/');
  const extra = { seg, words: wordList(names) };

  let fixed = 0;
  const run = (table, key, sep) => {
    const rows = db.prepare(`SELECT ${key} AS k, category_path FROM ${table}
      WHERE country = ? AND (category_path LIKE '%?%' OR category_path LIKE '%\uFFFD%')`).all(country);
    const upd = db.prepare(`UPDATE ${table} SET category_path = ?, category = ? WHERE country = ? AND ${key} = ?`);
    const memo = new Map(); // 同一分类路径只算一次（几十万行只有几百种路径）
    db.transaction(() => {
      for (const r of rows) {
        const segs = r.category_path.split(sep).map(s => s.trim());
        const cur = segs.join(SEP);
        if (!memo.has(cur)) memo.set(cur, repairPath(country, cur, extra));
        const next = memo.get(cur);
        if (next === segs.join(SEP)) continue;
        const nextSegs = next.split(SEP);
        upd.run(nextSegs.join(sep), nextSegs[0], country, r.k);
        fixed++;
      }
    })();
  };
  run('country_master_skus', 'sku', SEP);
  run('dropxl_products', 'code', '/');
  return fixed;
}

module.exports = { repairPath, displayPath, zhLeaf, zhPath, repairStoredCategories, learnCategoryZh };
