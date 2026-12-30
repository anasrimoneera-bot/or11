const express = require('express');
const multer = require('multer');
const XLSX = require('xlsx');
const db = require('../db');
const { vatFactor } = require('../vat');
const { userMarkupPct, combinedMarkupPct } = require('../userMarkup');
const { authRequired } = require('../middleware/auth');
const homeroots = require('../homeroots');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// 亚马逊订单模板 → DropXL 采购模板字段映射
const AMAZON_COLS = {
  order_id: 'order-id',
  order_item_id: 'order-item-id',
  asin: 'asin',
  sku: 'sku',
  quantity: 'quantity-purchased',
  recipient_name: 'recipient-name',
  ship_address1: 'ship-address-1',
  ship_address2: 'ship-address-2',
  ship_city: 'ship-city',
  ship_state: 'ship-state',
  ship_postal: 'ship-postal-code',
  ship_country: 'ship-country',
  ship_phone: 'ship-phone-number',
  buyer_email: 'buyer-email',
  shop_name: 'shop-name',
  product_name: 'product-name',
  item_price: 'item-price',
  item_tax: 'item-tax',
  shipping_price: 'shipping-price',
  shipping_tax: 'shipping-tax',
};

// 地址一必须包含房屋号供应商才能下单，而亚马逊订单的房屋号大多在 ship-address-2：
// - ship-address-2 只是房屋号（如 7、7a、12-14、12/1）：拼到地址一后面（空格分隔），地址二留空
// - ship-address-2 为空：不处理，避免地址一为空
// - 其他情况：地址一/地址二对调
function swapAddress(a1, a2) {
  if (/^\d+\s?[a-zA-Z]?(\s?[-/]\s?\d+\s?[a-zA-Z]?)?$/.test(a2)) return { ship_address1: a1 ? `${a1} ${a2}` : a2, ship_address2: '' };
  return a2 ? { ship_address1: a2, ship_address2: a1 } : { ship_address1: a1, ship_address2: a2 };
}

// ASIN 是 10 位字母数字（如 B0XXXXXXXX），不合格的丢弃，避免拼进亚马逊链接时出问题
const cleanAsin = (v) => {
  const s = String(v || '').trim().toUpperCase();
  return /^[A-Z0-9]{10}$/.test(s) ? s : null;
};

function parseAmazonTemplate(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) return [];
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
  return rows.map((r, idx) => {
    const get = (col) => {
      const v = r[col];
      return v === undefined || v === null ? '' : String(v).trim();
    };
    return {
      row_no: idx + 2, // 表头是第 1 行
      amazon_order_id: get(AMAZON_COLS.order_id),
      amazon_order_item_id: get(AMAZON_COLS.order_item_id),
      asin: cleanAsin(get(AMAZON_COLS.asin)),
      sku: get(AMAZON_COLS.sku),
      quantity: Number(get(AMAZON_COLS.quantity)) || 0,
      recipient_name: get(AMAZON_COLS.recipient_name),
      ...swapAddress(get(AMAZON_COLS.ship_address1), get(AMAZON_COLS.ship_address2)),
      ship_city: get(AMAZON_COLS.ship_city),
      ship_state: get(AMAZON_COLS.ship_state),
      ship_postal: get(AMAZON_COLS.ship_postal),
      ship_country: get(AMAZON_COLS.ship_country),
      ship_phone: get(AMAZON_COLS.ship_phone),
      buyer_email: get(AMAZON_COLS.buyer_email),
      shop_name: get(AMAZON_COLS.shop_name),
      product_name: get(AMAZON_COLS.product_name),
      item_price: Number(get(AMAZON_COLS.item_price)) || 0,
      item_tax: Number(get(AMAZON_COLS.item_tax)) || 0,
      shipping_price: Number(get(AMAZON_COLS.shipping_price)) || 0,
      shipping_tax: Number(get(AMAZON_COLS.shipping_tax)) || 0,
    };
  }).filter(r => r.amazon_order_id || r.sku);
}

// 亚马逊后台下载的订单报告 TXT（制表符分隔）解析：美国/德国报告在系统所需列上列名完全一致，
// 一个解析器通吃，国家由每行 ship-country 识别。与 xlsx 模板的差异列按固定规则生成：
// - sku：取报告 sku（或 shop-sku）列最后一个 - 后的数字，如 JZPTPFPC-42009942 → 42009942
// - product-name：固定填 1
// - shop-name：上传时强制用户填写（店铺首字母拼音或大写），整个文件统一使用
function parseAmazonReportTxt(buffer, shopName) {
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== '');
  if (lines.length < 2) return [];
  const headers = lines[0].split('\t').map(h => h.trim().toLowerCase());
  const idx = (name) => headers.indexOf(name);
  const iSku = idx('sku') >= 0 ? idx('sku') : idx('shop-sku');
  const cols = {
    order_id: idx('order-id'),
    order_item_id: idx('order-item-id'),
    asin: idx('asin'),
    quantity: idx('quantity-purchased'),
    recipient_name: idx('recipient-name'),
    ship_address1: idx('ship-address-1'),
    ship_address2: idx('ship-address-2'),
    ship_city: idx('ship-city'),
    ship_state: idx('ship-state'),
    ship_postal: idx('ship-postal-code'),
    ship_country: idx('ship-country'),
    ship_phone: idx('ship-phone-number'),
    buyer_email: idx('buyer-email'),
    item_price: idx('item-price'),
    item_tax: idx('item-tax'),
    shipping_price: idx('shipping-price'),
    shipping_tax: idx('shipping-tax'),
  };
  if (cols.order_id < 0 || iSku < 0) {
    throw new Error('未找到 order-id / sku 列，请确认上传的是亚马逊后台下载的订单报告 TXT');
  }
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split('\t');
    const get = (ci) => (ci >= 0 && parts[ci] !== undefined) ? String(parts[ci]).trim() : '';
    const rawSku = get(iSku);
    const dash = rawSku.lastIndexOf('-');
    rows.push({
      row_no: i + 1,
      amazon_order_id: get(cols.order_id),
      amazon_order_item_id: get(cols.order_item_id),
      asin: cleanAsin(get(cols.asin)),
      sku: dash >= 0 ? rawSku.slice(dash + 1) : rawSku,
      quantity: Number(get(cols.quantity)) || 0,
      recipient_name: get(cols.recipient_name),
      ...swapAddress(get(cols.ship_address1), get(cols.ship_address2)),
      ship_city: get(cols.ship_city),
      ship_state: get(cols.ship_state),
      ship_postal: get(cols.ship_postal),
      ship_country: get(cols.ship_country),
      ship_phone: get(cols.ship_phone),
      buyer_email: get(cols.buyer_email),
      shop_name: shopName,
      product_name: '1',
      item_price: Number(get(cols.item_price)) || 0,
      item_tax: Number(get(cols.item_tax)) || 0,
      shipping_price: Number(get(cols.shipping_price)) || 0,
      shipping_tax: Number(get(cols.shipping_tax)) || 0,
    });
  }
  return rows.filter(r => r.amazon_order_id || r.sku);
}

// 国家识别：覆盖系统支持的全部 8 国，兼容 2 位代码 / 中文名 / 英文名 / 本地语言名，
// 统一映射到中文国家名。（toUpperCase 后中文不变，所以中文/带重音字符直接作 key 也能命中）
// 其它国家暂未开通，但识别已提前配好，开通后直接可用。
const COUNTRY_CODE_TO_NAME = {
  // 美国 US
  US: '美国', USA: '美国', 'UNITED STATES': '美国', 'UNITED STATES OF AMERICA': '美国', AMERICA: '美国', 美国: '美国',
  // 英国 GB/UK
  GB: '英国', UK: '英国', GBR: '英国', 'UNITED KINGDOM': '英国', 'GREAT BRITAIN': '英国', BRITAIN: '英国', ENGLAND: '英国', 英国: '英国',
  // 德国 DE
  DE: '德国', DEU: '德国', GERMANY: '德国', DEUTSCHLAND: '德国', 德国: '德国',
  // 法国 FR
  FR: '法国', FRA: '法国', FRANCE: '法国', 法国: '法国',
  // 荷兰 NL
  NL: '荷兰', NLD: '荷兰', NETHERLANDS: '荷兰', 'THE NETHERLANDS': '荷兰', HOLLAND: '荷兰', NEDERLAND: '荷兰', 荷兰: '荷兰',
  // 意大利 IT
  IT: '意大利', ITA: '意大利', ITALY: '意大利', ITALIA: '意大利', 意大利: '意大利',
  // 西班牙 ES（含带重音/不带重音）
  ES: '西班牙', ESP: '西班牙', SPAIN: '西班牙', 'ESPAÑA': '西班牙', ESPANA: '西班牙', 西班牙: '西班牙',
  // 波兰 PL
  PL: '波兰', POL: '波兰', POLAND: '波兰', POLSKA: '波兰', 波兰: '波兰',
};

function inferCountryName(rawCountry) {
  const c = String(rawCountry || '').trim().toUpperCase();
  return COUNTRY_CODE_TO_NAME[c] || null;
}

// 预编译语句(模块级，prepare 一次复用，避免每行重复 prepare)
const Q_PRODUCT = db.prepare('SELECT country, code, b2b_price, stock, image_url FROM dropxl_products WHERE country = ? AND code = ?');
const Q_MASTER = db.prepare('SELECT sku, image_url FROM country_master_skus WHERE country = ? AND sku = ?');
const Q_MARKUP = db.prepare('SELECT markup_pct FROM country_markup WHERE country = ?');

// 每个国家只查一次的缓存(markup 对同一国家是固定的，不该每行重查)
// userPct：当前用户自己的加价%（没开 = 0），叠加在国家加价上；国家没设加价仍返回 null（价格暂不可用）
function makeEnrichCache(userPct = 0) {
  const mk = new Map();
  const vt = new Map();
  return {
    markup(c) { if (!c) return null; if (!mk.has(c)) { const m = Q_MARKUP.get(c); mk.set(c, m ? combinedMarkupPct(Number(m.markup_pct), userPct) : null); } return mk.get(c); },
    vat(c) { if (!vt.has(c)) vt.set(c, vatFactor(c)); return vt.get(c); },
  };
}

function enrichRow(row, cache) {
  const errors = [];
  if (!row.amazon_order_id) errors.push('缺少 order-id');
  if (!row.sku) errors.push('缺少 sku');
  if (row.quantity <= 0) errors.push('数量必须大于 0');

  const sku = String(row.sku).trim();
  const country = inferCountryName(row.ship_country);
  // HR 开头的是 DropHR（HomeRoots）产品，只发美国，价格取 DropHR 产品库
  const isHr = homeroots.isHrSku(sku);
  const hrProduct = isHr ? homeroots.product(sku) : null;
  if (isHr && country && country !== homeroots.COUNTRY) errors.push('DropHR 产品只能发美国订单');

  // 商品按 (国家, SKU) 复合查询（有 (country,code) 主键索引，单条很快）
  const product = (!isHr && sku && country) ? Q_PRODUCT.get(country, sku) : null;
  // 总表主图（店主上传的精选 SKU 名单，仅用于取图，不再做白名单拦截）
  const masterRow = (!isHr && sku && country) ? Q_MASTER.get(country, sku) : null;
  // 加价率：每国只查一次（走缓存）
  const markupPct = cache.markup(country);

  const baseCost = isHr ? homeroots.costOf(hrProduct) : (product ? Number(product.b2b_price) : null);
  let unitPriceUsd = null;
  if (baseCost != null && markupPct != null) {
    unitPriceUsd = baseCost * cache.vat(country) * (1 + markupPct / 100);
  }

  const imageUrl = isHr ? homeroots.firstImage(hrProduct?.images) : (masterRow?.image_url || product?.image_url || null);
  const stockRow = isHr ? (hrProduct && { code: sku, stock: hrProduct.stock }) : product;
  // SKU 不在库存/总表时不再拦截：允许照常提交（成本按 0 记，管理员后续核价）
  const matched = !!sku;

  return {
    ...row,
    country_name: country,
    matched,
    dropxl_product: stockRow ? { code: stockRow.code, stock: stockRow.stock, image_url: imageUrl } : null,
    unit_price_usd: unitPriceUsd,
    errors: errors.concat(
      !country && row.ship_country ? [`国家代码 ${row.ship_country} 无法识别`] : [],
      // 文案对分销商可见：不能出现"加价"等内部定价字眼
      markupPct == null && country ? [`${country} 采购价格暂不可用，请联系管理员`] : [],
    ),
    warnings: stockRow && stockRow.stock <= 0 ? [`${country} 当前无库存（仍可下单，供应商补货后发货）`] : [],
  };
}

// ============ 1. 上传 + 预览 ============
router.post('/preview', authRequired, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '请选择文件' });
  const isTxt = /\.txt$/i.test(req.file.originalname || '');
  let rows;
  try {
    if (isTxt) {
      const shopName = String(req.body?.shop_name || '').trim().toUpperCase();
      if (!shopName) return res.status(400).json({ error: '上传订单报告 TXT 时必须填写店铺名（店铺首字母拼音或大写）' });
      rows = parseAmazonReportTxt(req.file.buffer, shopName);
    } else {
      rows = parseAmazonTemplate(req.file.buffer);
    }
  } catch (e) {
    return res.status(400).json({ error: '文件解析失败: ' + e.message });
  }
  if (rows.length === 0) return res.status(400).json({ error: '文件中未找到有效数据行' });

  // 大表格时：每国只查一次(缓存) + 每 1024 行让出一次事件循环，
  // 避免 O(N) 同步查询把主线程占满导致整站卡死
  const cache = makeEnrichCache(userMarkupPct(req.user.id));
  const enriched = [];
  for (let i = 0; i < rows.length; i++) {
    enriched.push(enrichRow(rows[i], cache));
    if ((i & 1023) === 1023) await new Promise(r => setImmediate(r));
  }
  // 采购汇率 = 该国亚马逊汇率 × 1.012，按订单国家取
  const { purchaseRateForCountry } = require('../settings');
  const CURRENCY_BY_COUNTRY = { 美国: 'USD', 英国: 'GBP', 德国: 'EUR', 法国: 'EUR', 荷兰: 'EUR', 意大利: 'EUR', 西班牙: 'EUR', 波兰: 'PLN' };
  const rateForCountry = (cn) => purchaseRateForCountry(cn);
  // 兼容老字段：summary 给前端展示的 'exchange_rate'
  const exchangeRate = rateForCountry('美国');

  // 检测当前用户已经下过的 Amazon 订单号，预览阶段就标红屏蔽
  const existingOrderNos = new Set(
    db.prepare('SELECT order_no FROM purchase_orders WHERE user_id = ?')
      .all(req.user.id).map(r => r.order_no)
  );

  // 按 amazon_order_id 分组为 order_group（同一亚马逊订单的多个 SKU 合并）
  const groupsMap = new Map();
  for (const r of enriched) {
    if (!r.amazon_order_id) continue;
    if (!groupsMap.has(r.amazon_order_id)) {
      const cc = (r.ship_country || '').toLowerCase();
      groupsMap.set(r.amazon_order_id, {
        order_id: `${cc || 'xx'}-${r.amazon_order_id}`,
        amazon_order_id: r.amazon_order_id,
        country_code: cc,
        country_name: r.country_name,
        shop_name: r.shop_name,
        shipping: {
          name: r.recipient_name,
          phone: r.ship_phone,
          email: r.buyer_email,
          address1: r.ship_address1,
          address2: r.ship_address2,
          city: r.ship_city,
          state: r.ship_state,
          postal: r.ship_postal,
        },
        items: [],
        total_usd: 0,
        total_cny: 0,
        all_matched: true,
        errors: [],
        currency: (CURRENCY_BY_COUNTRY[r.country_name] || 'USD'),
        exchange_rate: rateForCountry(r.country_name), // 该 group 用的汇率
      });
    }
    const g = groupsMap.get(r.amazon_order_id);
    const groupRate = g.exchange_rate;
    const subtotalUsd = (r.unit_price_usd || 0) * (Number(r.quantity) || 0);
    const subtotalCny = subtotalUsd * groupRate;
    g.items.push({
      row_no: r.row_no,
      sku: r.sku,
      product_name: r.product_name,
      image_url: r.dropxl_product?.image_url || null,
      quantity: Number(r.quantity) || 0,
      unit_price_usd: r.unit_price_usd,
      item_price: r.item_price,
      item_tax: r.item_tax,
      after_tax_amount: Math.max(0, Number(r.item_price) - Number(r.item_tax)),
      subtotal_usd: subtotalUsd,
      subtotal_cny: subtotalCny,
      stock: r.dropxl_product?.stock,
      matched: r.matched,
      errors: r.errors,
      warnings: r.warnings,
    });
    g.total_usd += subtotalUsd;
    g.total_cny += subtotalCny;
    if (!r.matched || r.errors.length > 0) g.all_matched = false;
    for (const e of r.errors) if (!g.errors.includes(e)) g.errors.push(e);
  }
  const groups = Array.from(groupsMap.values());
  // 标记重复下单：本用户已经下过同 amazon_order_id
  for (const g of groups) {
    if (existingOrderNos.has(g.amazon_order_id)) {
      g.already_exists = true;
      g.all_matched = false;
      const msg = `订单 ${g.amazon_order_id} 已下过单，不能重复提交`;
      if (!g.errors.includes(msg)) g.errors.push(msg);
      // 把每行也标 errors，submit 时过滤掉
      for (const it of g.items) {
        it.matched = false;
        if (!it.errors) it.errors = [];
        if (!it.errors.includes(msg)) it.errors.push(msg);
      }
    }
  }
  // 同步回 enriched 行级 errors（前端 rows.filter(r => r.matched && r.errors.length===0)）
  const dupOrderIds = new Set(groups.filter(g => g.already_exists).map(g => g.amazon_order_id));
  for (const r of enriched) {
    if (dupOrderIds.has(r.amazon_order_id)) {
      r.matched = false;
      const msg = `订单 ${r.amazon_order_id} 已下过单，不能重复提交`;
      if (!r.errors.includes(msg)) r.errors.push(msg);
    }
  }
  const grandTotalUsd = groups.filter(g => g.all_matched).reduce((s, g) => s + g.total_usd, 0);
  // 多币种 grand total CNY：每个 group 按自己的汇率算 CNY 再求和
  const grandTotalCny = groups.filter(g => g.all_matched).reduce((s, g) => s + (g.total_cny || 0), 0);

  res.json({
    rows: enriched,
    groups,
    summary: {
      total_items: enriched.length,
      total_groups: groups.length,
      ready_to_submit_groups: groups.filter(g => g.all_matched).length,
      total_usd: grandTotalUsd,
      total_cny: grandTotalCny,
    },
    exchange_rate: exchangeRate,
  });
});

// ============ 2. 提交（仅匹配成功的行） ============
router.post('/submit', authRequired, async (req, res) => {
  const { rows = [] } = req.body || {};
  if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: '提交内容为空' });

  // 采购汇率 = 该国亚马逊汇率 × 1.012
  const { purchaseRateForCountry } = require('../settings');
  const rateForCountry = (cn) => purchaseRateForCountry(cn);

  // 按 amazon_order_id 分组：同一个亚马逊订单的多行 SKU 合并为一个 purchase_order
  const groups = new Map();
  for (const r of rows) {
    if (!r.amazon_order_id || !r.sku) continue;
    if (!r.matched) continue;
    const key = r.amazon_order_id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const results = { created: [], skipped: [], failed: [] };

  const insOrder = db.prepare(`
    INSERT INTO purchase_orders
      (user_id, order_no, customer_ref, shop_name, country,
       real_amount_usd, purchase_amount_usd, purchase_amount_cny, exchange_rate, markup_pct,
       amazon_amount, amazon_rate_locked,
       status, supplier)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_purchase', ?)
  `);
  const insItem = db.prepare(`
    INSERT INTO purchase_order_items (order_id, sku, product_name, quantity, unit_price, asin)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insShip = db.prepare(`
    INSERT OR REPLACE INTO purchase_order_shipping
      (order_id, name, address1, address2, city, state, postal, country, phone, buyer_email)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const findExisting = db.prepare('SELECT id FROM purchase_orders WHERE order_no = ? AND user_id = ?');

  const userPct = userMarkupPct(req.user.id);
  const tx = db.transaction(() => {
    for (const [orderId, items] of groups.entries()) {
      if (findExisting.get(orderId, req.user.id)) {
        results.skipped.push({ amazon_order_id: orderId, reason: '订单已存在' });
        continue;
      }
      const first = items[0];
      const country = first.country_name || inferCountryName(first.ship_country);
      if (!country) {
        results.failed.push({ amazon_order_id: orderId, reason: '无法识别国家' });
        continue;
      }
      // 不信任客户端传的价格，服务端按 (country, sku) 重新查 DropXL 库 + country_markup
      // 用预编译语句(模块级)，避免在事务里逐单/逐行重复 prepare
      const markupRow = Q_MARKUP.get(country);
      const markupPct = combinedMarkupPct(Number(markupRow?.markup_pct) || 0, userPct);
      // 同一个亚马逊订单的商品必须同一个供货来源（DropHR 只发美国）
      let supplier;
      try { supplier = homeroots.orderSupplier(items.map(it => String(it.sku).trim()), country); } catch (e) {
        results.failed.push({ amazon_order_id: orderId, reason: e.message });
        continue;
      }

      let realUsd = 0;
      const resolvedItems = [];
      const factor = 1 + markupPct / 100;
      const vf = vatFactor(country);
      for (const it of items) {
        const sku = String(it.sku).trim();
        // SKU 不在库存时不再拦截：按 0 成本入库，采购价由管理员后续核定
        // 真实成本按含增值税的原价计（vf，仅 BOSS 可设）
        const qty = Number(it.quantity) || 1;
        const rawUnit = (supplier ? homeroots.unitCost(sku) : Number(Q_PRODUCT.get(country, sku)?.b2b_price) || 0) * vf;
        realUsd += rawUnit * qty;
        resolvedItems.push({
          sku: it.sku,
          product_name: it.product_name || '',
          quantity: qty,
          unit_marked_up: rawUnit * factor,
          asin: cleanAsin(it.asin), // 提交的行来自客户端，服务端再校验一次
        });
      }
      const displayUsd = realUsd * factor;
      // 按订单国家对应币种的采购汇率算 CNY（不再全用 USD 汇率）
      const purchaseRate = rateForCountry(country);
      const displayCny = displayUsd * purchaseRate;

      // 亚马逊到账金额预填: 全单 item-price 合计 × 0.85（剔除平台 commission/税估算）
      // 仅在导入时一次性填充，店主之后可在订单管理页手动覆写
      const amazonAmount = items.reduce((s, it) => s + (Number(it.item_price) || 0), 0) * 0.85;
      // 当前国家亚马逊汇率锁到订单，避免后续改汇率影响历史利润
      const amazonRateRow = db.prepare('SELECT rate FROM country_amazon_rate WHERE country = ?').get(country);
      const amazonRateLocked = Number(amazonRateRow?.rate) || null;

      try {
        const info = insOrder.run(
          req.user.id, orderId, orderId,
          first.shop_name || null,
          country,
          realUsd, displayUsd, displayCny, purchaseRate, markupPct,
          amazonAmount, amazonRateLocked, supplier,
        );
        const id = info.lastInsertRowid;
        insShip.run(
          id, first.recipient_name, first.ship_address1, first.ship_address2,
          first.ship_city, first.ship_state, first.ship_postal, first.ship_country,
          first.ship_phone, first.buyer_email,
        );
        for (const it of resolvedItems) {
          // unit_price 存加价后的单价 - 分销商查看订单详情时看到的就是他们支付的单价
          // 不暴露 raw b2b_price（避免泄露真实成本）。总成本通过 purchase_orders.real_amount_usd 记录
          insItem.run(id, it.sku, it.product_name, it.quantity, it.unit_marked_up, it.asin);
        }
        results.created.push({ amazon_order_id: orderId, id, lines: resolvedItems.length });
      } catch (e) {
        results.failed.push({ amazon_order_id: orderId, reason: e.message });
      }
    }
  });
  tx();

  // 只在本地入库（待采购），不推送供应商：分销商/管理员点击「确认采购」时才推送，
  // 避免不能采购的订单被误下到供应商
  res.json({
    ok: true,
    ...results,
    summary: {
      created: results.created.length,
      skipped: results.skipped.length,
      failed: results.failed.length,
    },
  });
});

module.exports = router;
