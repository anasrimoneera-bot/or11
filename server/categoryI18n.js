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
  const segs = path.split(SEP);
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
  return alias ? dictZh(country, [alias, ...segs.slice(1)].join(SEP)) : null;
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

module.exports = { repairPath, displayPath, zhLeaf, zhPath, repairStoredCategories };
