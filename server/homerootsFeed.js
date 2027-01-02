// DropHR（HomeRoots）Feed 文件：HomeRoots 后台「Data Feeds → Export to File」导出的四个文件，认表头不认文件名：
//   inventory    = inventory_and_pricing.csv（全部可代发产品的价格 / 促销价 / 运费 / 库存 / 分类）
//   product      = dropshipping.csv（全部产品的标题 / 描述 / 卖点 / 图片 / 尺寸重量 / 包装 / 属性）
//                  dropshipping_newness.csv（同样的表头，只有新品，几千行）
//   parent_child = parentChild.xlsx（ParentSKU → SKU + 款式类型 / 款式值）
// SKU 就是 API 里的 ocid（ERP 里记成 HR + SKU）。这里只放解析，写库在 workers/homerootsFeedImport.js
const { StringDecoder } = require('string_decoder');

// CSV 逐行解析（字段里的逗号 / 换行 / 双引号转义都支持），输入是 Buffer 或字符串块的异步流；第一行表头
async function* csvRows(stream) {
  const decoder = new StringDecoder('utf8');
  let row = [], field = '', quoted = false, quotePending = false, first = true;
  const take = function* (text) {
    for (let i = 0; i < text.length; i++) {
      let ch = text[i];
      if (first) { first = false; if (ch === '\uFEFF') continue; }
      if (quotePending) {
        quotePending = false;
        if (ch === '"') { field += '"'; continue; }
        quoted = false;
      }
      if (quoted) { if (ch === '"') quotePending = true; else field += ch; continue; }
      if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n') { row.push(field); field = ''; yield row; row = []; }
      else if (ch !== '\r') field += ch;
    }
  };
  for await (const chunk of stream) yield* take(typeof chunk === 'string' ? chunk : decoder.write(chunk));
  yield* take(decoder.end());
  if (field || row.length) { row.push(field); yield row; }
}

const norm = (h) => String(h ?? '').replace(/^\uFEFF/, '').trim().toLowerCase();
// 按表头认是哪种文件
function feedType(header) {
  const h = new Set(header.map(norm));
  if (h.has('parentsku') && h.has('sku')) return 'parent_child';
  if (h.has('sku') && h.has('description') && h.has('image 1')) return 'product';
  if (h.has('sku') && h.has('price') && h.has('quantity in stock')) return 'inventory';
  return null;
}
// 列名 → 下标（同名列取第一个）
function columns(header) {
  const map = new Map();
  header.forEach((h, i) => { const k = norm(h); if (!map.has(k)) map.set(k, i); });
  return (row, name) => { const i = map.get(name); return i == null ? '' : String(row[i] ?? '').trim(); };
}

const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
// 05/07/2026 → 2026-05-07（也认 2026-05-07）
function isoDate(v) {
  const s = String(v || '').trim();
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
const ocidOfFeedSku = (v) => (/^\d+$/.test(String(v || '').trim()) ? Number(String(v).trim()) : null);

// 库存价格一行 → 要写的字段
function inventoryRow(row, col) {
  const ocid = ocidOfFeedSku(col(row, 'sku'));
  if (ocid == null) return null;
  return {
    ocid,
    barcode: col(row, 'barcode') || null,
    title: col(row, 'title') || null,
    stock: Math.max(0, Math.round(num(col(row, 'quantity in stock')) ?? 0)),
    eta: isoDate(col(row, 'eta')),
    price: num(col(row, 'price')),
    sales_price: num(col(row, 'salesprice')),
    sales_start: isoDate(col(row, 'salesstartdate')),
    sales_end: isoDate(col(row, 'salesenddate')),
    shipping_cost: num(col(row, 'shipping cost')),
    category_id: num(col(row, 'category id')),
    category_name: col(row, 'category name') || null,
  };
}

// 产品资料里放进「参数」的列（其余几十个认证 / 合规列多半空着，不放）
const ATTRIBUTE_COLS = ['Material', 'Material Breakdown', 'Assembly Required', 'Country Of Manufacture', 'Commercial Use',
  'Additional Intended Use For Child', 'Prop65', 'Prop65 Reason', 'Canada Product Restriction', 'HTS Code',
  'Case Pack', 'Min Order', 'Ship from ZIP Code', 'FreightClass'];

// 同名列（比如 "Material " 和 "Material"）取第一个有值的
function columnsAll(header) {
  const map = new Map();
  header.forEach((h, i) => { const k = norm(h); if (!map.has(k)) map.set(k, []); map.get(k).push(i); });
  return (row, name) => {
    for (const i of map.get(name) || []) { const v = String(row[i] ?? '').trim(); if (v) return v; }
    return '';
  };
}

// "34.00 Pounds" → { weight: 34, unit: 'Pounds' }
function weightOf(v) {
  const m = /^([\d.]+)\s*(.*)$/.exec(String(v || '').trim());
  return m && Number(m[1]) > 0 ? { weight: Number(m[1]), unit: m[2] || 'Pounds' } : null;
}

// 产品资料一行 → 要写的字段（specs 的格式和以前 API 同步的一样：dimensions / weight / shipping）
function productRow(row, col) {
  const ocid = ocidOfFeedSku(col(row, 'sku'));
  if (ocid == null) return null;
  const images = [];
  for (let i = 1; i <= 9; i++) images.push(col(row, `image ${i}`));
  images.push(col(row, 'lifestyle image'), col(row, 'dimension image'));
  const bullets = [];
  for (let i = 1; i <= 6; i++) { const b = col(row, `bullet${i}`); if (b) bullets.push(b); }
  const cartons = [];
  for (let i = 1; i <= 7; i++) {
    const c = {
      box_number: i, weight: num(col(row, `shipping weight (carton ${i})`)), height: num(col(row, `carton height (carton ${i})`)),
      width: num(col(row, `carton width (carton ${i})`)), depth: num(col(row, `carton depth (carton ${i})`)),
    };
    if (c.weight || c.height || c.width || c.depth) cartons.push(c);
  }
  const weight = weightOf(col(row, 'weight'));
  const total = cartons.length === 1 ? { ...cartons[0] } : cartons.length
    ? { weight: Math.round(cartons.reduce((s, c) => s + (c.weight || 0), 0) * 100) / 100 } : null;
  if (total) delete total.box_number;
  const attributes = ATTRIBUTE_COLS.map(name => ({ name, value: col(row, norm(name)) })).filter(a => a.value);
  return {
    ocid,
    barcode: col(row, 'barcode') || null,
    title: col(row, 'title') || null,
    description: col(row, 'description') || null,
    bullets: JSON.stringify(bullets),
    images: JSON.stringify([...new Set(images.filter(u => /^https?:\/\//i.test(u)))]),
    attributes: JSON.stringify(attributes),
    specs: JSON.stringify({
      dimensions: { height: num(col(row, 'product height')), width: num(col(row, 'product width')), depth: num(col(row, 'product depth')), scale: 'Inches' },
      weight,
      shipping: {
        method: col(row, 'shippingmethod') || null, palletized: col(row, 'ships palletized').toUpperCase() === 'Y',
        number_of_cartons: num(col(row, 'number of cartons')), total, cartons,
      },
    }),
    leadtime: num(col(row, 'lead time')),
    category_id: num(col(row, 'category id')),
    category_name: col(row, 'category name') || null,
  };
}

// 父子关系一行 → { parent, ocid, variants: [{ type, value }] }
function parentChildRow(row, col) {
  const ocid = ocidOfFeedSku(col(row, 'sku'));
  const parent = String(col(row, 'parentsku') || '').trim();
  if (ocid == null || !parent) return null;
  const variants = [];
  for (const n of [1, 2, 3]) {
    const type = col(row, `variationtype${n}`), value = col(row, `variationvalue${n}`);
    if (type && value) variants.push({ type: type.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()), value });
  }
  return { parent, ocid, variants };
}

module.exports = { csvRows, feedType, columns, columnsAll, inventoryRow, productRow, parentChildRow, isoDate };
