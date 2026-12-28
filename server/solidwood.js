// 高端实木家具供应商：图片 ZIP 解压 + 供应商 CSV 解析。
// 供应商表里没有图片链接，图片每个 SKU 一个 ZIP，ZIP 文件名就是 SKU（IN1830.zip），
// 解到 data/product-images/solidwood/<SKU>/，由 index.js 以 /product-images 公开（亚马逊要能抓到）。
// 供应商名字不能出现在任何地方（页面、提示、文件名、图片地址、接口路径）。
const fs = require('fs');
const path = require('path');
const yauzl = require('yauzl');
const XLSX = require('xlsx');

const IMAGE_ROOT = path.join(__dirname, '..', 'data', 'product-images');
const IMAGE_DIR = path.join(IMAGE_ROOT, 'solidwood');
const TMP_DIR = path.join(__dirname, '..', 'data', 'uploads-tmp');
// 最近一次导入的供应商 CSV 原样存一份（<US|UK>.csv），AI 工具服务端读它生成销售总表
const CSV_DIR = path.join(__dirname, '..', 'data', 'solidwood');
for (const d of [IMAGE_DIR, TMP_DIR, CSV_DIR]) if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png']);
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
const SITE_URL = (process.env.SITE_URL || 'https://erp.b2bsxlj.com').replace(/\/+$/, '');

// 一个 ZIP = 一个 SKU，ZIP 文件名就是 SKU（「ASB 274.zip」→ ASB274；「IN1830 (1).zip」这种副本名也认 IN1830）
function skuFromZipName(name) {
  const m = /^([A-Za-z]+)[\s_-]*(\d+)/.exec(path.basename(name, path.extname(name)).trim());
  return m ? (m[1] + m[2]).toUpperCase() : '';
}

// 图片的先后按文件名末尾的数字（IN1830-2.jpg → 2），没数字的排最后
function imageOrder(stem) {
  const m = /(\d+)\D*$/.exec(stem);
  return m ? Number(m[1]) : Infinity;
}

// 把 ZIP 里的 jpg / png 解到 dir/，返回 [{ tmp, ext, order, orig }]（不管图片原来叫什么）
function extractZip(zipPath, dir) {
  return new Promise((resolve, reject) => {
    // decodeStrings:false：供应商的 ZIP 带「/」这种根目录条目，yauzl 自带的路径校验会整包拒收；
    // 这里只用临时文件名写入（不会写到别的目录），不需要它的校验
    yauzl.open(zipPath, { lazyEntries: true, decodeStrings: false }, (err, zf) => {
      if (err) return reject(err);
      const items = [];
      zf.on('error', reject);
      zf.on('end', () => resolve(items));
      zf.on('entry', (entry) => {
        const fileName = entry.fileName.toString('utf8').replace(/\\/g, '/');
        const base = path.posix.basename(fileName);
        const ext = path.extname(base).toLowerCase();
        if (fileName.endsWith('/') || !IMAGE_EXTS.has(ext) || base.startsWith('._')
            || fileName.includes('__MACOSX/') || entry.uncompressedSize > MAX_IMAGE_BYTES) return zf.readEntry();
        zf.openReadStream(entry, (e2, rs) => {
          if (e2) return reject(e2);
          const item = { tmp: `${items.length}.tmp`, ext: ext === '.jpeg' ? '.jpg' : ext,
            order: imageOrder(base.slice(0, -ext.length)), orig: base };
          const ws = fs.createWriteStream(path.join(dir, item.tmp));
          rs.on('error', reject);
          ws.on('error', reject);
          ws.on('finish', () => { items.push(item); zf.readEntry(); });
          rs.pipe(ws);
        });
      });
      zf.readEntry();
    });
  });
}

// 一次上传的多个 ZIP：每个先解到暂存目录，再整组替换该 SKU 的旧图片（同 SKU 再传 = 换图）。
// 图片按顺序改名成 <SKU>-1.jpg、<SKU>-2.jpg …，最多 10 张。
// files = multer 落盘的文件；返回 { skus: [{ sku, count }], errors: [{ zip, error }] }。
async function saveZipUploads(files, username, db) {
  const stageDir = path.join(IMAGE_DIR, `.stage-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const upsert = db.prepare(`INSERT INTO solidwood_images (sku, files, uploaded_by, updated_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(sku) DO UPDATE SET files = excluded.files,
    uploaded_by = excluded.uploaded_by, updated_at = excluded.updated_at`);
  const now = new Date().toISOString();
  const done = new Map();
  const errors = [];
  try {
    for (const [i, f] of files.entries()) {
      const sku = skuFromZipName(f.originalname);
      if (!sku) { errors.push({ zip: f.originalname, error: 'ZIP 文件名不是 SKU（应为 IN1830.zip 这样）' }); continue; }
      try {
        const dir = path.join(stageDir, String(i));
        fs.mkdirSync(dir, { recursive: true });
        const items = (await extractZip(f.path, dir))
          .sort((a, b) => a.order - b.order || a.orig.localeCompare(b.orig)).slice(0, MAX_IMAGES);
        if (!items.length) { errors.push({ zip: f.originalname, error: 'ZIP 里没有 jpg / png 图片' }); continue; }
        const names = items.map((x, k) => `${sku}-${k + 1}${x.ext}`);
        const finalDir = path.join(IMAGE_DIR, sku);
        fs.rmSync(finalDir, { recursive: true, force: true });
        fs.mkdirSync(finalDir);
        items.forEach((x, k) => fs.renameSync(path.join(dir, x.tmp), path.join(finalDir, names[k])));
        upsert.run(sku, JSON.stringify(names), username || null, now);
        if (done.has(sku)) errors.push({ zip: f.originalname, error: `和前面的 ZIP 是同一个 SKU ${sku}，用了这一个` });
        done.set(sku, names.length);
      } catch (e) {
        errors.push({ zip: f.originalname, error: e.message || String(e) });
      }
    }
    const skus = [...done].map(([sku, count]) => ({ sku, count })).sort((a, b) => a.sku.localeCompare(b.sku));
    return { skus, errors };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
    for (const f of files) fs.rmSync(f.path, { force: true });
  }
}

// files 列（JSON）→ 图片地址。absolute=true 给 AI 工具 / 亚马逊用（完整域名），否则站内相对路径。
function imageUrls(sku, filesJson, absolute = false) {
  let names = [];
  try { names = JSON.parse(filesJson || '[]'); } catch { names = []; }
  const base = `${absolute ? SITE_URL : ''}/product-images/solidwood/${encodeURIComponent(sku)}`;
  return names.map(n => `${base}/${encodeURIComponent(n)}`);
}

// 供应商每次另存编码都可能不同：UTF-8 / 整份 GBK（中文 Excel 另存）/ UTF-8 夹坏字节。
// 英文表用 GBK 解出汉字 = 其实不是 GBK。
function decodeCsv(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, ''); } catch {}
  try {
    const t = new TextDecoder('gbk', { fatal: true }).decode(buf);
    if (!/[\u3400-\u9fff]/.test(t)) return t.normalize('NFKC');
  } catch {}
  return new TextDecoder('utf-8').decode(buf).replace(/^\uFEFF/, '');
}

// 供应商导出时就丢掉、变成 ? 的字符（源文件里就是问号）；与 AI 工具 solidwood_import.fix_lost_chars 一致
function fixLostChars(s) {
  return s
    .replace(/(\d\s?(?:cm|mm|in)?)\s\?{1,2}\s(?=[A-Za-z]?\d)/g, '$1 × ')
    .replace(/\b([Ff])a\?{1,2}ade/g, '$1açade')
    .replace(/\b([Dd])\?{1,2}cor/g, '$1écor')
    .replace(/\b([Bb])oucl\?{1,2}/g, '$1ouclé')
    .replace(/([A-Za-z])\?{1,2}(?=(?:s|t|re|ll|ve|d|m)\b)/g, "$1'")
    .replace(/\?\?|\?(?=[A-Za-z])/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

// 供应商名字也是个英文单词，它自己的标题 / 描述里常写：换成普通词，页面上不出现供应商名字。
// 与 AI 工具 solidwood_import.scrub_supplier_name 一致。拆开写：源码里也不出现这个词。
const W = 'arti' + 'san';
const NAME_WORDS = [[`${W}[- ]made`, 'handcrafted'], [`${W}al`, 'handcrafted'], [`${W}s`, 'craftsmen'], [W, 'craftsman']]
  .map(([p, rep]) => [new RegExp(`\\b${p}\\b`, 'gi'), rep]);
function scrubSupplierName(s) {
  return NAME_WORDS.reduce((t, [re, rep]) =>
    t.replace(re, m => (m[0] === m[0].toUpperCase() ? rep[0].toUpperCase() + rep.slice(1) : rep)), s)
    .replace(/\b([Aa])n (?=(?:[Hh]andcrafted|[Cc]raftsm[ae]n)\b)/g, '$1 ');
}

// ---------- 详情页参数（与 AI 工具 solidwood_import 的 build_properties 同一套取法）----------
const num = (v) => { const n = parseFloat(String(v ?? '').replace(/,/g, '').trim()); return Number.isFinite(n) && n > 0 ? n : null; };
const SHIPPING = { parcel: '快递包裹', 'one man': '单人送货上门', palett: '托盘配送', pallet: '托盘配送' };
const FINISH_ADJ = new Set(['rich', 'warm', 'fine', 'lovely', 'beautiful', 'deep', 'radiant', 'natural', 'elegant',
  'smooth', 'soft', 'classic', 'timeless', 'subtle', 'light', 'dark', 'gorgeous', 'stunning', 'attractive']);
const KNOWN_FINISHES = ['california walnut', 'golden teak', 'honey caramel', 'velvet mocha', 'roasted almond',
  'winewood oak', 'amber oak', 'oak-ish', 'chestnut', 'walnut', 'cherry', 'teak', 'black', 'white', 'natural'];
const cap = (s) => s.split(/\s+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');

function extractFinish(title, desc) {
  const m = /\b(?:in|with) (?:an? |the |its )?([a-z][a-z\- ]{1,30}?) finish/i.exec(desc || '');
  if (m) {
    const words = m[1].toLowerCase().split(/\s+/).filter(Boolean);
    while (words.length && FINISH_ADJ.has(words[0])) words.shift();
    if (words.length >= 1 && words.length <= 3 && !words.includes('and')) return cap(words.join(' '));
  }
  const low = `${title} ${desc}`.toLowerCase();
  const f = KNOWN_FINISHES.find(x => low.includes(x));
  return f ? cap(f) : '';
}

function extractMaterial(desc) {
  const m = /\bsolid ([a-z]+) wood/i.exec(desc || '');
  if (!m || ['turned', 'carved'].includes(m[1].toLowerCase())) return '';
  return `Solid ${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} Wood`;
}

// 表里同一个意思有多种写法：Knock Down / Knock down / Knock-Down Legs
function normAssembly(v) {
  const low = String(v || '').replace(/[\s-]+/g, ' ').trim().toLowerCase();
  if (!low) return '';
  if (low.startsWith('knock down')) return low.includes('leg') ? '需要组装（装腿）' : '需要组装';
  if (low === 'fully assembled') return '已组装好';
  return String(v).trim();
}

// 长度单位按 箱规长宽高 × 单位 ≈ CartonCubicM 判（美国表英寸、英国表厘米）
function detectLengthUnit(rows, I) {
  let vin = 0, vcm = 0;
  for (const r of rows) {
    const w = num(r[I.cw]), d = num(r[I.cd]), h = num(r[I.ch]), m3 = num(r[I.m3]);
    if (!(w && d && h && m3)) continue;
    const vol = w * d * h;
    if (Math.abs(vol * 0.0254 ** 3 - m3) < Math.abs(vol * 1e-6 - m3)) vin++; else vcm++;
  }
  return vin >= vcm ? 'in' : 'cm';
}

function buildSpecs(r, I, unit, weightUnit, title, desc) {
  const dims = (a, b, c) => { const v = [num(r[a]), num(r[b]), num(r[c])]; return v.every(Boolean) ? v : null; };
  const ship = String(r[I.ship] || '').trim();
  return JSON.stringify({
    unit, weight_unit: weightUnit,
    size: dims(I.w, I.d, I.h), carton: dims(I.cw, I.cd, I.ch), cubic_m: num(r[I.m3]),
    weight: num(r[I.pw]), boxed_weight: num(r[I.bw]),
    assembly: normAssembly(r[I.asm]), shipping: SHIPPING[ship.toLowerCase()] || ship,
    material: extractMaterial(desc), finish: extractFinish(title, desc),
  });
}

// 返回 { currency: '£' | '$' | '', rows: [{ sku, title, stock, description, price, specs }] }
// weightUnit：重量单位按国家（美国 lb、英国 kg）
function parseSupplierCsv(buf, { weightUnit = '' } = {}) {
  const wb = XLSX.read(decodeCsv(buf), { type: 'string', raw: true });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '', raw: false });
  const head = (rows[0] || []).map(h => String(h).replace(/\s+/g, ' ').trim().toLowerCase());
  const at = name => head.indexOf(name);
  const iSku = at('sku'), iTitle = at('title'), iStock = at('stock'), iDesc = at('short description');
  if (iSku < 0 || iTitle < 0) throw new Error('不像高端实木家具供应商表（找不到 Sku / Title 列）');
  const priceHead = head.find(h => h.startsWith('dropship price')) || '';
  const currency = priceHead.includes('£') ? '£' : priceHead.includes('$') ? '$' : '';
  const iPrice = priceHead ? head.indexOf(priceHead) : -1;
  const I = { cw: at('carton width'), cd: at('carton depth'), ch: at('carton height'), m3: at('cartoncubicm'),
    w: at('width'), d: at('depth'), h: at('height'), pw: at('product weight'), bw: at('boxed weight'),
    asm: at('assembly instructions'), ship: at('shipping profile') };
  const unit = detectLengthUnit(rows.slice(1), I);
  const out = new Map();
  for (const r of rows.slice(1)) {
    const sku = String(r[iSku] || '').trim().toUpperCase();
    if (!sku) continue;
    const title = scrubSupplierName(fixLostChars(String(r[iTitle] || '')));
    const description = iDesc >= 0 ? scrubSupplierName(fixLostChars(String(r[iDesc] || ''))) : '';
    out.set(sku, {
      sku, title, description,
      stock: parseInt(String(iStock >= 0 ? r[iStock] : '').trim(), 10) || 0,
      price: iPrice >= 0 ? (parseFloat(String(r[iPrice]).replace(/[^\d.]/g, '')) || null) : null,
      specs: buildSpecs(r, I, unit, weightUnit, title, description),
    });
  }
  return { currency, rows: [...out.values()] };
}

function saveSourceCsv(code, buf) {
  const dest = path.join(CSV_DIR, `${code}.csv`);
  const tmp = `${dest}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, dest);
}

const WEIGHT_UNIT = { 美国: 'lb', 英国: 'kg' };
const CODE_COUNTRY = { US: '美国', UK: '英国' };

// 加 specs 列之前导入的产品：用存档的供应商表补上详情页参数（只补空的；每国几百行，启动时跑一次）
function backfillSpecs(db) {
  for (const [code, country] of Object.entries(CODE_COUNTRY)) {
    const file = path.join(CSV_DIR, `${code}.csv`);
    const missing = db.prepare('SELECT COUNT(*) AS n FROM solidwood_products WHERE country = ? AND specs IS NULL').get(country).n;
    if (!missing || !fs.existsSync(file)) continue;
    try {
      const { rows } = parseSupplierCsv(fs.readFileSync(file), { weightUnit: WEIGHT_UNIT[country] });
      const upd = db.prepare('UPDATE solidwood_products SET specs = ? WHERE country = ? AND sku = ? AND specs IS NULL');
      db.transaction(() => rows.forEach(r => upd.run(r.specs, country, r.sku)))();
    } catch (e) {
      console.error(`[solidwood] ${code} 详情参数补齐失败：`, e.message);
    }
  }
}

module.exports = { IMAGE_ROOT, TMP_DIR, WEIGHT_UNIT, saveZipUploads, imageUrls, parseSupplierCsv, saveSourceCsv, backfillSpecs };
