const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'erp.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
// 子进程（server/workers/*.js）等别的进程写完再写，最多 30 秒：几个同步 / 导入子进程同时写库时，
// 默认 5 秒等不到会在启动建表这一步就报 database is locked 退出。主进程保持默认 5 秒（同步库，等锁会卡住整站）。
// 按入口脚本判断，不用 process.send（pm2 下主进程也可能有 IPC）
if (/[\\/]workers[\\/][^\\/]+\.js$/.test(require.main?.filename || '')) db.pragma('busy_timeout = 30000');
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT,
  email TEXT,
  phone TEXT,
  company TEXT,
  address TEXT,
  role TEXT DEFAULT 'distributor',
  is_admin INTEGER DEFAULT 0,
  is_owner INTEGER DEFAULT 0,
  parent_id INTEGER,
  member_level TEXT DEFAULT '一级分销',
  member_days INTEGER DEFAULT 0,
  sku_limit INTEGER DEFAULT 100,
  markup_pct REAL DEFAULT 30,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS balance_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  amount REAL NOT NULL,
  balance_after REAL NOT NULL,
  description TEXT,
  related_order TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- 按订单汇总余额变动（订单取消 / 删除退款时算净扣款）走索引
CREATE INDEX IF NOT EXISTS idx_balance_records_order ON balance_records(related_order);

CREATE TABLE IF NOT EXISTS user_balance (
  user_id INTEGER PRIMARY KEY,
  balance REAL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  order_no TEXT UNIQUE NOT NULL,
  customer_ref TEXT,
  shop_name TEXT,
  country TEXT,
  amazon_amount REAL DEFAULT 0,
  amazon_tax_amount REAL DEFAULT 0,
  shipping_fee REAL DEFAULT 0,
  real_amount_usd REAL DEFAULT 0,
  purchase_amount_usd REAL DEFAULT 0,
  purchase_amount_cny REAL DEFAULT 0,
  exchange_rate REAL DEFAULT 6.86,
  markup_pct REAL DEFAULT 30,
  distributor_refund REAL DEFAULT 0,
  tracking_no TEXT,
  status TEXT DEFAULT 'pending_purchase',
  dropxl_order_id TEXT,
  raw_payload TEXT,
  raw_response TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS purchase_order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  sku TEXT NOT NULL,
  product_name TEXT,
  quantity INTEGER DEFAULT 1,
  unit_price REAL DEFAULT 0
);
-- 按订单查明细（订单详情、列表里待采购订单的 SKU）走索引，避免扫整张明细表
CREATE INDEX IF NOT EXISTS idx_purchase_order_items_order ON purchase_order_items(order_id);

CREATE TABLE IF NOT EXISTS aftersales_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  order_id INTEGER,
  order_no TEXT,
  country TEXT,
  title TEXT,
  reason TEXT,
  description TEXT,
  priority TEXT DEFAULT '中优先级',
  status TEXT DEFAULT 'pending',
  has_new_message INTEGER DEFAULT 0,
  refund_amount REAL DEFAULT 0,
  admin_note TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS aftersales_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  original_name TEXT,
  mimetype TEXT,
  size INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS aftersales_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  author TEXT,
  is_admin INTEGER DEFAULT 0,
  content TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS shops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  country TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  username TEXT,
  display_name TEXT,
  is_owner INTEGER DEFAULT 0,
  method TEXT,
  path TEXT,
  action TEXT,
  target_type TEXT,
  target_id TEXT,
  target_name TEXT,
  summary TEXT,
  changes TEXT,
  payload TEXT,
  ip TEXT,
  status INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS purchase_order_shipping (
  order_id INTEGER PRIMARY KEY,
  name TEXT,
  address1 TEXT,
  address2 TEXT,
  city TEXT,
  state TEXT,
  postal TEXT,
  country TEXT,
  phone TEXT,
  buyer_email TEXT
);

CREATE TABLE IF NOT EXISTS dropxl_products (
  country TEXT NOT NULL,
  code TEXT NOT NULL,
  b2b_price REAL DEFAULT 0,
  stock INTEGER DEFAULT 0,
  image_url TEXT,
  uploaded_at TEXT,
  PRIMARY KEY (country, code)
);
CREATE INDEX IF NOT EXISTS idx_dropxl_products_country ON dropxl_products(country);
CREATE INDEX IF NOT EXISTS idx_dropxl_products_code ON dropxl_products(code);
-- 商品列表按 (country, 数值化的 code) 排序分页。没有这个表达式索引时，
-- ORDER BY CAST(code AS INTEGER) 会对全国 55 万行做临时 B-tree 全排序(~350ms/次)，
-- 同步期间被反复触发会把主线程事件循环卡死。有了它走索引区间扫描，<1ms。
CREATE INDEX IF NOT EXISTS idx_dropxl_products_sort ON dropxl_products(country, CAST(code AS INTEGER), code);

CREATE TABLE IF NOT EXISTS inventory_uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  country TEXT NOT NULL,
  original_filename TEXT,
  stored_filename TEXT,
  rows_count INTEGER DEFAULT 0,
  in_stock_count INTEGER DEFAULT 0,
  uploaded_by TEXT,
  uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_inventory_uploads_country ON inventory_uploads(country, uploaded_at DESC);

-- 各国增值税率（仅 BOSS 可见可设）：展示采购价 = B2B 原价 × (1+增值税%) × (1+加价%)，真实成本 = 原价 × (1+增值税%)
CREATE TABLE IF NOT EXISTS country_vat (
  country TEXT PRIMARY KEY,
  vat_pct REAL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS country_markup (
  country TEXT PRIMARY KEY,
  markup_pct REAL DEFAULT 30,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS dropxl_accounts (
  country TEXT PRIMARY KEY,
  email TEXT,
  token TEXT,
  base_url TEXT,
  enabled INTEGER DEFAULT 1,
  last_test_at TEXT,
  last_test_ok INTEGER DEFAULT 0,
  last_test_error TEXT,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 各国销售白名单 + 主图链接（店主上传的"总表"）
-- 商品库存价格管理 / 批量采购 只显示该表里有的 SKU
-- A 列 Image 1 -> image_url；B 列 SKU -> sku
CREATE TABLE IF NOT EXISTS country_master_skus (
  country TEXT NOT NULL,
  sku TEXT NOT NULL,
  image_url TEXT,
  uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (country, sku)
);
CREATE INDEX IF NOT EXISTS idx_master_country ON country_master_skus(country);

-- 高端实木家具供应商，与 DropXL 的商品 / 总表完全分开
-- 产品：管理员上传的各国供应商 CSV（整国替换，只动本表）。
-- price = Dropship price（原价，不含增值税），只在服务端算价用，不返回给分销商
-- specs = 详情页参数 JSON（尺寸 / 包装 / 重量 / 组装 / 配送 / 材质 / 颜色），导入时从供应商表算好
CREATE TABLE IF NOT EXISTS solidwood_products (
  country TEXT NOT NULL,
  sku TEXT NOT NULL,
  title TEXT,
  stock INTEGER DEFAULT 0,
  description TEXT,
  price REAL,
  specs TEXT,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (country, sku)
);
-- 图片：管理员上传的 ZIP 解到 data/product-images/solidwood/<SKU>/，files = 文件名 JSON 数组（按序号）
CREATE TABLE IF NOT EXISTS solidwood_images (
  sku TEXT PRIMARY KEY,
  files TEXT NOT NULL,
  uploaded_by TEXT,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 各国总表上传记录（含原始文件名给店主下载源文件）
CREATE TABLE IF NOT EXISTS country_master_uploads (
  country TEXT PRIMARY KEY,
  original_filename TEXT,
  stored_filename TEXT,
  rows_count INTEGER DEFAULT 0,
  uploaded_by TEXT,
  uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 亚马逊各国汇率（与采购汇率独立维护；采购汇率含店主汇差，不能拿来算亚马逊收入）
-- 店主在订单管理页保存 amazon_amount 时把当前 rate 锁到 purchase_orders.amazon_rate_locked
CREATE TABLE IF NOT EXISTS country_amazon_rate (
  country TEXT PRIMARY KEY,
  rate REAL NOT NULL DEFAULT 0,
  currency TEXT,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 各币种采购汇率（外币 → CNY，独立于亚马逊汇率，含店主自定汇差）
-- USD/EUR/GBP/PLN 四个币种，订单创建时按订单国家映射到对应币种再查这里
CREATE TABLE IF NOT EXISTS currency_purchase_rate (
  currency TEXT PRIMARY KEY,
  rate REAL NOT NULL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS password_reset_codes (
  user_id INTEGER PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER DEFAULT 0,
  last_sent_at INTEGER DEFAULT 0
);
`);

// 迁移：PR-B 早期版本曾使用 code 作为单一 PK + 多个 API 同步相关字段。
// 现在改为 (country, code) 复合 PK，schema 不兼容，检测后重建。
(function migrateDropxlProducts() {
  const info = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='dropxl_products'").get();
  if (!info?.sql) return;
  if (info.sql.includes('PRIMARY KEY (country, code)')) return;
  db.exec('DROP TABLE dropxl_products');
  db.exec(`
    CREATE TABLE dropxl_products (
      country TEXT NOT NULL,
      code TEXT NOT NULL,
      b2b_price REAL DEFAULT 0,
      stock INTEGER DEFAULT 0,
      uploaded_at TEXT,
      PRIMARY KEY (country, code)
    );
    CREATE INDEX IF NOT EXISTS idx_dropxl_products_country ON dropxl_products(country);
    CREATE INDEX IF NOT EXISTS idx_dropxl_products_code ON dropxl_products(code);
  `);
})();

// 给 inventory_uploads 加 source 列：'upload' = 店主上传 xlsx；'api' = DropXL API 同步
(function ensureUploadSourceColumn() {
  const cols = db.prepare("PRAGMA table_info(inventory_uploads)").all();
  if (!cols.some(c => c.name === 'source')) {
    db.exec("ALTER TABLE inventory_uploads ADD COLUMN source TEXT DEFAULT 'upload'");
  }
})();

// 给 dropxl_products 加 image_url 列（API 同步可能返回；XLSX 上传无该字段）
(function ensureProductImageColumn() {
  const cols = db.prepare("PRAGMA table_info(dropxl_products)").all();
  if (!cols.some(c => c.name === 'image_url')) {
    db.exec("ALTER TABLE dropxl_products ADD COLUMN image_url TEXT");
  }
})();

// 账户有效期（BOSS 设定有效天数后写入到期时间）：NULL = 不限期；到期后禁止登录，已登录的下一次请求即退出。BOSS 账号不受限
(function ensureUserExpiryColumn() {
  const cols = new Set(db.prepare("PRAGMA table_info(users)").all().map(c => c.name));
  if (!cols.has('expires_at')) db.exec("ALTER TABLE users ADD COLUMN expires_at TEXT");
})();

// 用户单独加价（在国家加价之上再乘一层）：user_markup_pct 只有 BOSS 能设（NULL = 没设），
// user_markup_enabled 管理员可开关。绝不返回给分销商（见 server/userMarkup.js）。
// 旧的 users.markup_pct 列（DEFAULT 30）从未被用过，这里不复用它，免得老用户凭空多出 30%。
(function ensureUserMarkupColumns() {
  const cols = new Set(db.prepare("PRAGMA table_info(users)").all().map(c => c.name));
  if (!cols.has('user_markup_pct')) db.exec("ALTER TABLE users ADD COLUMN user_markup_pct REAL");
  if (!cols.has('user_markup_enabled')) db.exec("ALTER TABLE users ADD COLUMN user_markup_enabled INTEGER DEFAULT 0");
})();

// 高端实木家具详情页参数（已上线的库先建表、后加的列）；老数据由 routes/solidwood.js 启动时从存档的供应商表补齐
(function ensureSolidwoodSpecsColumn() {
  const cols = new Set(db.prepare("PRAGMA table_info(solidwood_products)").all().map(c => c.name));
  if (!cols.has('specs')) db.exec("ALTER TABLE solidwood_products ADD COLUMN specs TEXT");
})();

// 订单明细的亚马逊 ASIN（订单报告 / 模板里的 asin 列），订单页可直接打开对应站点的商品详情
(function ensureItemAsinColumn() {
  const cols = new Set(db.prepare("PRAGMA table_info(purchase_order_items)").all().map(c => c.name));
  if (!cols.has('asin')) db.exec("ALTER TABLE purchase_order_items ADD COLUMN asin TEXT");
})();

// 商品名称 / 分类（API 同步时写入；category 为 category_path 第一级，供分类筛选）
(function ensureProductDetailColumns() {
  const cols = new Set(db.prepare("PRAGMA table_info(dropxl_products)").all().map(c => c.name));
  if (!cols.has('name')) db.exec("ALTER TABLE dropxl_products ADD COLUMN name TEXT");
  if (!cols.has('category_path')) db.exec("ALTER TABLE dropxl_products ADD COLUMN category_path TEXT");
  if (!cols.has('category')) db.exec("ALTER TABLE dropxl_products ADD COLUMN category TEXT");
  // 按分类筛选 + 按 code 数值排序分页走索引，避免几十万行临时排序
  db.exec("CREATE INDEX IF NOT EXISTS idx_dropxl_products_cat_sort ON dropxl_products(country, category, CAST(code AS INTEGER), code)");
  // 各国分类计数快照（由同步 / 总表导入子进程刷新，见 server/categoryStats.js）
  db.exec(`CREATE TABLE IF NOT EXISTS product_category_stats (
    country TEXT NOT NULL,
    category TEXT NOT NULL,
    total INTEGER DEFAULT 0,
    in_stock INTEGER DEFAULT 0,
    PRIMARY KEY (country, category)
  )`);
  // 分类中文名（BOSS 手工设置，优先于内置分类词典；category 为完整分类路径）
  db.exec(`CREATE TABLE IF NOT EXISTS category_zh (
    country TEXT NOT NULL,
    category TEXT NOT NULL,
    zh TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (country, category)
  )`);
})();

// 销售总表的商品资料（标题 / 属性 / 描述 / 分类 / 图片1-9），产品展示优先用总表数据
(function ensureMasterDetailColumns() {
  const cols = new Set(db.prepare("PRAGMA table_info(country_master_skus)").all().map(c => c.name));
  // family = 总表 F-SKU（同一个值 = 同一组父子变体），color / size = 子体的颜色、尺寸
  for (const c of ['title', 'category_path', 'category', 'properties', 'description', 'images', 'family', 'color', 'size']) {
    if (!cols.has(c)) db.exec(`ALTER TABLE country_master_skus ADD COLUMN ${c} TEXT`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_master_family ON country_master_skus(country, family)');
  // 分类计数快照里的「产品数」（同一 F-SKU 算一个，产品展示按父子合并时用）
  const statCols = new Set(db.prepare("PRAGMA table_info(product_category_stats)").all().map(c => c.name));
  for (const c of ['families', 'families_in_stock']) {
    if (!statCols.has(c)) db.exec(`ALTER TABLE product_category_stats ADD COLUMN ${c} INTEGER`);
  }
  // 标记总表是否已按新格式（含商品资料）导入；旧总表启动后由 adminProducts.reimportStoredMasters 自动补导
  const upCols = new Set(db.prepare("PRAGMA table_info(country_master_uploads)").all().map(c => c.name));
  if (!upCols.has('detail_imported')) db.exec("ALTER TABLE country_master_uploads ADD COLUMN detail_imported INTEGER DEFAULT 0");
  // 产品展示按 SKU 数值排序分页 / 按分类筛选走索引
  db.exec("CREATE INDEX IF NOT EXISTS idx_master_sort ON country_master_skus(country, CAST(sku AS INTEGER), sku)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_master_cat_sort ON country_master_skus(country, category, CAST(sku AS INTEGER), sku)");
})();

// 浏览器 / 手机推送订阅（Web Push）：目前只给 BOSS 推送充值审核提醒
db.exec(`CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id)');

// 分类自动译名：分类表里查不到的分类，按同一 SKU 在其它国家的分类译名对齐（分类计数子进程写入）
db.exec(`CREATE TABLE IF NOT EXISTS category_zh_auto (
  country TEXT NOT NULL,
  category TEXT NOT NULL,
  zh TEXT NOT NULL,
  PRIMARY KEY (country, category)
)`);

// 销售总表回收站：产品展示「从总表删除」的商品先放这里，30 天内可一键恢复
// db_row = 删除前 country_master_skus 那一行；xlsx_header / xlsx_row = 总表文件里的表头和那一行（删行子进程填）
db.exec(`CREATE TABLE IF NOT EXISTS master_recycle (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  country TEXT NOT NULL,
  sku TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  db_row TEXT,
  xlsx_header TEXT,
  xlsx_row TEXT,
  deleted_by TEXT,
  deleted_at TEXT NOT NULL,
  restored_at TEXT,
  restored_by TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_master_recycle ON master_recycle(country, deleted_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_master_recycle_batch ON master_recycle(batch_id, sku)');

// 爆款分析：每次更新库存时，记下每个 SKU 比上次少了多少（按 UTC 日期累计，只记减少）。
// source = 供货来源（droplj = DropXL 的 API 同步，drophw = 实木家具 CSV 导入）；
// 供应商下架被清 0 的不记；只保留最近 30 天。
(function ensureStockDrops() {
  const cols = db.prepare('PRAGMA table_info(stock_drops)').all();
  if (cols.length && !cols.some(c => c.name === 'source')) {
    // 早期版本没有 source 列（只有 DropXL 的数据）：换成带 source 的主键，旧数据记为 droplj
    db.transaction(() => {
      db.exec('ALTER TABLE stock_drops RENAME TO stock_drops_v1');
      db.exec('DROP INDEX IF EXISTS idx_stock_drops_day');
      createStockDrops();
      db.exec("INSERT INTO stock_drops (source, country, code, day, qty) SELECT 'droplj', country, code, day, qty FROM stock_drops_v1");
      db.exec('DROP TABLE stock_drops_v1');
    })();
  } else {
    createStockDrops();
  }
  function createStockDrops() {
    db.exec(`CREATE TABLE IF NOT EXISTS stock_drops (
      source TEXT NOT NULL,
      country TEXT NOT NULL,
      code TEXT NOT NULL,
      day TEXT NOT NULL,
      qty INTEGER NOT NULL,
      PRIMARY KEY (source, country, code, day)
    )`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_stock_drops_day ON stock_drops(source, country, day)');
  }
})();

// DropHR（HomeRoots，只有美国）：产品列表接口给资料，库存接口逐个给价格 / 库存。
// sku = 'HR' + ocid（ERP 里下单、选品用它，和 DropLJ 的纯数字 SKU 区分开）；JSON 列存数组 / 对象原样。
// cost 相关：price 原价、sales_price 促销价（sales_start ~ sales_end 内生效）、shipping_cost 运费，只在服务端算价用。
db.exec(`CREATE TABLE IF NOT EXISTS homeroots_products (
  ocid INTEGER PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  barcode TEXT,
  title TEXT,
  description TEXT,
  bullets TEXT,
  images TEXT,
  attributes TEXT,
  specs TEXT,
  price REAL,
  sales_price REAL,
  sales_start TEXT,
  sales_end TEXT,
  shipping_cost REAL,
  stock INTEGER DEFAULT 0,
  eta TEXT,
  leadtime INTEGER,
  list_seen_at TEXT,
  inventory_at TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_homeroots_inventory_at ON homeroots_products(inventory_at)');
// 产品所在的 HomeRoots 分类（同步列表时按分类翻页得到，最底层分类的 c_id）+ 分类树（每次同步整表替换）
(function ensureHomerootsCategories() {
  const cols = new Set(db.prepare('PRAGMA table_info(homeroots_products)').all().map(c => c.name));
  if (!cols.has('category_id')) db.exec('ALTER TABLE homeroots_products ADD COLUMN category_id INTEGER');
  // active = 在最近一份「Inventory & Pricing Feed」里（不在 = HomeRoots 不再代发：产品页不显示、库存清 0，之后的 feed 里又有就恢复）
  if (!cols.has('active')) db.exec('ALTER TABLE homeroots_products ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
  db.exec('CREATE INDEX IF NOT EXISTS idx_homeroots_category ON homeroots_products(category_id)');
  // 父子变体（parent_child 文件，每次导入整表替换）：同一个 parent_sku = 同一组；variants = 这个子体的款式 [{ type, value }]
  db.exec(`CREATE TABLE IF NOT EXISTS homeroots_families (
    ocid INTEGER PRIMARY KEY,
    parent_sku TEXT NOT NULL,
    variants TEXT
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_homeroots_families_parent ON homeroots_families(parent_sku)');
  // 产品表上也记一份父体编号（= homeroots_families.parent_sku，没有父子的为 NULL）：按父子合并的列表直接在产品表上分组，
  // 配合 idx_homeroots_shown 覆盖索引，一页几十毫秒（联表分组要 0.5 秒）
  if (!cols.has('family')) {
    db.exec('ALTER TABLE homeroots_products ADD COLUMN family TEXT');
    db.exec('UPDATE homeroots_products SET family = (SELECT parent_sku FROM homeroots_families f WHERE f.ocid = homeroots_products.ocid) WHERE ocid IN (SELECT ocid FROM homeroots_families)');
  }
  // BOSS 在产品展示勾选删除的：deleted_at 不为空 = 已删除，哪里都不显示。导入 feed 不碰这两列，
  // 所以以后重新上传 feed 也不会再出现，只能在「已删除的产品」里恢复（active 仍然只表示在不在最新 feed 里）
  if (!cols.has('deleted_at')) db.exec('ALTER TABLE homeroots_products ADD COLUMN deleted_at TEXT');
  if (!cols.has('deleted_by')) db.exec('ALTER TABLE homeroots_products ADD COLUMN deleted_by TEXT');
  db.exec('DROP INDEX IF EXISTS idx_homeroots_browse');
  db.exec('CREATE INDEX IF NOT EXISTS idx_homeroots_shown ON homeroots_products(active, deleted_at, category_id, stock, family, ocid)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_homeroots_deleted ON homeroots_products(deleted_at) WHERE deleted_at IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_homeroots_family ON homeroots_products(family)');
  db.exec(`CREATE TABLE IF NOT EXISTS homeroots_categories (
    c_id INTEGER PRIMARY KEY,
    name TEXT,
    parent INTEGER,
    level INTEGER,
    active INTEGER
  )`);
  // BOSS 手工改的分类中文名（优先于 homerootsCategoryZh.js 里的译名）
  db.exec('CREATE TABLE IF NOT EXISTS homeroots_category_zh (c_id INTEGER PRIMARY KEY, zh TEXT NOT NULL)');
})();

// 外观专利检测（月亮树以图检索）：每个商品留最近一次检测。status = pending（月亮树分析中）/ done / failed；
// total = 月亮树返回的总数，saved = 存进 patent_check_hits 的个数（rank 1 = 最相近），countries = 检索的月亮树国家代码
db.exec(`CREATE TABLE IF NOT EXISTS patent_checks (
  source TEXT NOT NULL,
  country TEXT NOT NULL,
  code TEXT NOT NULL,
  image_url TEXT,
  countries TEXT,
  patent_id TEXT,
  status TEXT NOT NULL,
  total INTEGER,
  top_score REAL,
  saved INTEGER,
  error TEXT,
  created_by INTEGER,
  created_at TEXT,
  polled_at TEXT,
  updated_at TEXT,
  PRIMARY KEY (source, country, code)
)`);
// hits_v：存结果时的格式版本（routes/patent.js 的 HITS_V），旧版本的结果打开时免费重新取一次
if (!db.prepare('PRAGMA table_info(patent_checks)').all().some(c => c.name === 'hits_v')) {
  db.exec('ALTER TABLE patent_checks ADD COLUMN hits_v INTEGER');
}
db.exec(`CREATE TABLE IF NOT EXISTS patent_check_hits (
  source TEXT NOT NULL,
  country TEXT NOT NULL,
  code TEXT NOT NULL,
  rank INTEGER NOT NULL,
  hit TEXT NOT NULL,
  PRIMARY KEY (source, country, code, rank)
)`);

// 蓝海关键词（西柚洞察）：每次研究一行。product_key = 父子组（DropLJ 的 F-SKU、DropHR 的父体编号，前缀 f:）或单个 SKU（前缀 s:），
// 同一组的子体共用研究结果和关键词库。status = queued / running / done / failed；params = 种子词、参考 ASIN、竞品品牌等
db.exec(`CREATE TABLE IF NOT EXISTS kw_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  country TEXT NOT NULL,
  code TEXT NOT NULL,
  product_key TEXT NOT NULL,
  params TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  step TEXT,
  credits_est INTEGER DEFAULT 0,
  credits_used INTEGER DEFAULT 0,
  total INTEGER DEFAULT 0,
  blue INTEGER DEFAULT 0,
  error TEXT,
  created_by INTEGER,
  created_at TEXT,
  started_at TEXT,
  finished_at TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_kw_runs_product ON kw_runs(source, country, product_key, id)');
// 一次研究找到的每个关键词：data = 指标 / 趋势 / 竞品情况（JSON），score = 蓝海分，tier = blue / promising / red / off
db.exec(`CREATE TABLE IF NOT EXISTS kw_candidates (
  run_id INTEGER NOT NULL,
  keyword TEXT NOT NULL,
  score REAL,
  tier TEXT,
  data TEXT NOT NULL,
  PRIMARY KEY (run_id, keyword)
) WITHOUT ROWID`);
// 关键词库：按产品组记采用 / 忽略（重新研究不丢），manual = 手动加的词
db.exec(`CREATE TABLE IF NOT EXISTS kw_library (
  source TEXT NOT NULL,
  country TEXT NOT NULL,
  product_key TEXT NOT NULL,
  keyword TEXT NOT NULL,
  status TEXT NOT NULL,
  manual INTEGER DEFAULT 0,
  updated_by INTEGER,
  updated_at TEXT,
  PRIMARY KEY (source, country, product_key, keyword)
) WITHOUT ROWID`);
// 每次调用西柚的记录：花了多少额度、是否成功（周预算按这里算）
db.exec(`CREATE TABLE IF NOT EXISTS xydc_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  tool TEXT NOT NULL,
  run_id INTEGER,
  credits INTEGER DEFAULT 0,
  ok INTEGER DEFAULT 1,
  ms INTEGER,
  error TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_xydc_calls_at ON xydc_calls(at)');
// 西柚的成功结果缓存（同样的工具 + 参数一周内直接用，不再扣额度；西柚的关键词数据本来就是按周更新）
db.exec(`CREATE TABLE IF NOT EXISTS xydc_cache (
  key TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  at TEXT NOT NULL,
  data TEXT NOT NULL
)`);
// 关键词在亚马逊前台的搜索结果数（书签在用户自己的亚马逊页面上数的，按站点 + 关键词存，所有产品共用）
db.exec(`CREATE TABLE IF NOT EXISTS kw_amazon_counts (
  site TEXT NOT NULL,
  keyword TEXT NOT NULL,
  results INTEGER,
  checked_at TEXT NOT NULL,
  checked_by INTEGER,
  PRIMARY KEY (site, keyword)
)`);

// 订单的供货来源：NULL = DropLJ（DropXL，原来的全部订单）；'drophr' = HomeRoots。
// 确认采购时按它决定推送到哪个供应商；DropHR 订单的供应商单号存在 dropxl_order_id（HomeRoots 发票号）。
(function ensureOrderSupplierColumn() {
  const cols = new Set(db.prepare('PRAGMA table_info(purchase_orders)').all().map(c => c.name));
  if (!cols.has('supplier')) db.exec('ALTER TABLE purchase_orders ADD COLUMN supplier TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_purchase_orders_supplier ON purchase_orders(supplier, status)');
})();

// 首次启动：把 .env 的 DROPXL_API_EMAIL / DROPXL_API_TOKEN 作为美国账户种子数据
// （DropXL 每个国家独立账户独立 token，初版只配置了美国）
(function seedUsDropxlAccount() {
  const email = process.env.DROPXL_API_EMAIL;
  const token = process.env.DROPXL_API_TOKEN;
  if (!email || !token) return;
  const existing = db.prepare('SELECT country FROM dropxl_accounts WHERE country = ?').get('美国');
  if (existing) return;
  db.prepare(`
    INSERT INTO dropxl_accounts (country, email, token, base_url, enabled)
    VALUES (?, ?, ?, ?, 1)
  `).run('美国', email, token, process.env.DROPXL_API_BASE || 'https://b2b.dropxl.com/api_customer');
})();

// 给 purchase_orders 加 DropXL API 推送状态字段
(function ensureDropxlPushColumns() {
  const cols = db.prepare("PRAGMA table_info(purchase_orders)").all();
  const names = new Set(cols.map(c => c.name));
  const add = (col, def) => { if (!names.has(col)) db.exec(`ALTER TABLE purchase_orders ADD COLUMN ${col} ${def}`); };
  add('dropxl_push_status', 'TEXT');     // null / 'success' / 'failed'
  add('dropxl_push_error', 'TEXT');
  add('dropxl_pushed_at', 'TEXT');
  // 亚马逊金额锁定的汇率快照（与订单采购汇率分离）
  add('amazon_rate_locked', 'REAL');
  // PayPal 支付汇率（店主向 DropXL 用 PayPal 付款时 PayPal 显示的汇率, 1 CNY = ? USD）
  // 用于按真实 USD 算真实人民币成本, 再和用户采购价算店主+合伙人的差价利润
  add('paypal_rate', 'REAL');
  // 供应商同步回来的承运商名称
  add('shipping_carrier', 'TEXT');
})();

// 首次初始化亚马逊各国汇率（rate=0 表示未设置，店主需在系统设置页维护）
(function seedAmazonRates() {
  const CURRENCY_BY_COUNTRY = {
    美国: 'USD', 英国: 'GBP',
    德国: 'EUR', 法国: 'EUR', 荷兰: 'EUR', 意大利: 'EUR', 西班牙: 'EUR',
    波兰: 'PLN',
  };
  const ins = db.prepare('INSERT OR IGNORE INTO country_amazon_rate (country, rate, currency) VALUES (?, 0, ?)');
  for (const [c, cur] of Object.entries(CURRENCY_BY_COUNTRY)) ins.run(c, cur);
})();

// 采购汇率初始化：USD 沿用原全局 exchange_rate_cny_per_usd 的值，其他币种默认 0 等店主填
(function seedCurrencyPurchaseRate() {
  const usdRow = db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate_cny_per_usd'").get();
  const usdRate = Number(usdRow?.value) || 6.86;
  const seeds = { USD: usdRate, EUR: 0, GBP: 0, PLN: 0 };
  const ins = db.prepare('INSERT OR IGNORE INTO currency_purchase_rate (currency, rate) VALUES (?, ?)');
  for (const [cur, r] of Object.entries(seeds)) ins.run(cur, r);
})();

// 外币余额（USD/GBP/EUR，各币种独立、不可互换）。人民币余额仍在 user_balance，不动。
// balance_records 加 currency（旧记录均为人民币）；订单记录实际付款币种与金额，退款按此原路退回。
(function ensureFxWallet() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_fx_balance (
      user_id INTEGER NOT NULL,
      currency TEXT NOT NULL,
      balance REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, currency)
    );
    -- 充值申请：分销商转账后提交回单，BOSS 审核通过才入账（人民币=个人银行卡，外币=万里汇）
    CREATE TABLE IF NOT EXISTS recharge_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      currency TEXT NOT NULL,
      amount REAL NOT NULL,
      txn_ref TEXT,
      note TEXT,
      receipt_file TEXT NOT NULL,
      receipt_name TEXT,
      receipt_mimetype TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      review_note TEXT,
      reviewed_by INTEGER,
      reviewed_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_recharge_requests_status ON recharge_requests(status, id);
    CREATE INDEX IF NOT EXISTS idx_recharge_requests_user ON recharge_requests(user_id, id);
    -- 同一笔转账流水号不能重复入账（被驳回的不占用）
    CREATE UNIQUE INDEX IF NOT EXISTS uq_recharge_requests_txn
      ON recharge_requests(currency, txn_ref) WHERE txn_ref IS NOT NULL AND status != 'rejected';
  `);
  const has = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
  if (!has('balance_records', 'currency')) db.exec("ALTER TABLE balance_records ADD COLUMN currency TEXT NOT NULL DEFAULT 'CNY'");
  if (!has('purchase_orders', 'paid_currency')) db.exec('ALTER TABLE purchase_orders ADD COLUMN paid_currency TEXT');
  if (!has('purchase_orders', 'paid_amount')) db.exec('ALTER TABLE purchase_orders ADD COLUMN paid_amount REAL');
  if (!has('aftersales_tickets', 'refund_currency')) db.exec('ALTER TABLE aftersales_tickets ADD COLUMN refund_currency TEXT');
})();

// 把已有店主账号的显示名从 '店主' 改成 'BOSS账号'（仅当还是默认 '店主' 时，不覆盖用户自定义的）
(function renameOwnerToBoss() {
  try {
    db.prepare("UPDATE users SET display_name = 'BOSS账号' WHERE is_owner = 1 AND display_name = '店主'").run();
  } catch {}
})();

function ensureDefaultUser() {
  // 创建管理员账号
  const adminName = process.env.ADMIN_USERNAME || 'admin';
  const adminPass = process.env.ADMIN_PASSWORD || 'admin123';
  if (!db.prepare('SELECT id FROM users WHERE username = ?').get(adminName)) {
    const hash = bcrypt.hashSync(adminPass, 10);
    const info = db.prepare(`
      INSERT INTO users (username, password_hash, display_name, role, is_admin, is_owner)
      VALUES (?, ?, 'BOSS账号', 'owner', 1, 1)
    `).run(adminName, hash);
    db.prepare('INSERT INTO user_balance (user_id, balance) VALUES (?, 0)').run(info.lastInsertRowid);
  }

  // 创建演示分销商账号
  if (!db.prepare('SELECT id FROM users WHERE username = ?').get('demo')) {
    const hash = bcrypt.hashSync('demo123', 10);
    const info = db.prepare(`
      INSERT INTO users (username, password_hash, display_name, email, role, member_level, member_days, sku_limit)
      VALUES (?, ?, '张瑞文', '594931721@qq.com', 'distributor', '一级分销', 0, 123)
    `).run('demo', hash);
    db.prepare('INSERT INTO user_balance (user_id, balance) VALUES (?, 0)').run(info.lastInsertRowid);
    db.prepare('INSERT INTO shops (user_id, name, country) VALUES (?, ?, ?)').run(info.lastInsertRowid, 'EV', '美国');
    db.prepare('INSERT INTO shops (user_id, name, country) VALUES (?, ?, ?)').run(info.lastInsertRowid, 'FF', '美国');
  }
}

function ensureColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(c => c.name === column)) {
    db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
  }
}

// 历史库添加 PR-C 新列
ensureColumn('purchase_orders', 'dropxl_exported_at', 'TEXT');

// 管理员功能权限：BOSS 可给每个管理员单独开通的功能 key（JSON 数组）。
// 空/NULL = 只有基础管理员功能；BOSS(is_owner) 隐式拥有全部，不依赖此列。
ensureColumn('users', 'permissions', 'TEXT');

// 售后附件挂到具体的沟通消息上（NULL = 用户建单时的原始附件）。管理员/用户回复可带附件。
ensureColumn('aftersales_attachments', 'message_id', 'INTEGER');

// 管理员侧未读：分销商在工单下发新消息时置 1，管理员打开工单详情时清 0。
// （has_new_message 是给分销商看的未读标记，管理员回复时置 1，二者方向相反不能共用）
ensureColumn('aftersales_tickets', 'admin_unread', 'INTEGER DEFAULT 0');

// 售后沟通消息撤回：撤回后保留记录（显示「已撤回」），清空内容并删除该消息的附件记录
ensureColumn('aftersales_messages', 'recalled', 'INTEGER DEFAULT 0');

// 售后工单 ↔ 供应商售后邮箱：一键发邮件给供应商、收取供应商回信（管理员审核后才转给分销商）
// supplier_order_id：手动填的供应商订单号（关联订单没有 dropxl_order_id 时用），邮件里写成 Order #<id>
// supplier_pending：待审核的供应商回信条数（列表页显示提醒，不用每次 COUNT）
ensureColumn('aftersales_tickets', 'supplier_order_id', 'TEXT');
ensureColumn('aftersales_tickets', 'supplier_pending', 'INTEGER DEFAULT 0');
db.exec(`
CREATE TABLE IF NOT EXISTS aftersales_supplier_mails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  direction TEXT NOT NULL,            -- out = 发给供应商；in = 供应商回信
  message_id TEXT,
  subject TEXT,
  body TEXT,
  status TEXT,                        -- out: sent；in: pending / approved / rejected
  author TEXT,                        -- out: 发送的管理员；in: 审核的管理员
  reviewed_at TEXT,
  relayed_message_id INTEGER,         -- 审核通过后生成的 aftersales_messages.id
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_as_supplier_mails_msgid ON aftersales_supplier_mails(message_id);
CREATE INDEX IF NOT EXISTS idx_as_supplier_mails_ticket ON aftersales_supplier_mails(ticket_id);
CREATE TABLE IF NOT EXISTS aftersales_supplier_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mail_id INTEGER NOT NULL,
  ticket_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  original_name TEXT,
  mimetype TEXT,
  size INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_as_supplier_files_mail ON aftersales_supplier_files(mail_id);
`);
// 供应商回信的原始主题 / References 头（不给前端看）：一键发信时用它们回复到供应商最新那封信的同一线程
ensureColumn('aftersales_supplier_mails', 'raw_subject', 'TEXT');
ensureColumn('aftersales_supplier_mails', 'references_hdr', 'TEXT');
// 供应商回信原文（默认只显示 body = 核心内容，原文给管理员展开看）
ensureColumn('aftersales_supplier_mails', 'full_body', 'TEXT');

// 确认采购（转入待发货）的时间：订单列表据此给 12 小时内新确认的订单显示「新」标识
ensureColumn('purchase_orders', 'confirmed_at', 'TEXT');

// ERP 选品 → AI 工具一键上架（选品码）+ 店铺已上架 SKU（AI 工具下载商品报告后回传）
// shelf_sync_key：用户的「店铺同步码」，填进 AI 工具后它下载商品报告时把已上架 SKU 回传到本账号
ensureColumn('users', 'shelf_sync_key', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS shelf_selections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  country TEXT NOT NULL,
  pick_code TEXT NOT NULL UNIQUE,
  name TEXT,
  skus TEXT NOT NULL,
  sku_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',
  stats TEXT,
  last_shop TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  claimed_at TEXT,
  updated_at TEXT,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_shelf_selections_user ON shelf_selections(user_id, id DESC);
CREATE TABLE IF NOT EXISTS store_listed_skus (
  user_id INTEGER NOT NULL,
  shop TEXT NOT NULL,
  country TEXT NOT NULL,
  code TEXT NOT NULL,
  PRIMARY KEY (user_id, shop, country, code)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS store_listed_meta (
  user_id INTEGER NOT NULL,
  shop TEXT NOT NULL,
  country TEXT NOT NULL,
  sku_count INTEGER DEFAULT 0,
  report_name TEXT,
  updated_at TEXT,
  PRIMARY KEY (user_id, shop, country)
);
-- AI 工具登记的店铺名单（还没回传过上架数据的店铺也能在下拉里看到）
CREATE TABLE IF NOT EXISTS shelf_stores (
  user_id INTEGER NOT NULL,
  shop TEXT NOT NULL,
  updated_at TEXT,
  PRIMARY KEY (user_id, shop)
) WITHOUT ROWID;
`);

// 已有跟踪号却仍停在「待发货」的订单，启动时统一转为「已发货」（之后由同步/填写跟踪号时逐单维护）。
// 只在主进程跑一次：子进程（workers）也会加载本文件，有 process.send 的是 fork 出来的子进程
if (!process.send) db.prepare("UPDATE purchase_orders SET status = 'shipped', updated_at = CURRENT_TIMESTAMP WHERE status = 'pending_shipment' AND COALESCE(tracking_no, '') <> ''").run();

ensureDefaultUser();

function ensureDefaultSettings() {
  const defaults = [
    { key: 'exchange_rate_cny_per_usd', value: '6.86' },
  ];
  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const d of defaults) ins.run(d.key, d.value);
}

ensureDefaultSettings();

function ensureDefaultCountryMarkup() {
  const defaults = ['美国', '英国', '德国', '法国', '意大利', '荷兰', '西班牙', '波兰'];
  const ins = db.prepare('INSERT OR IGNORE INTO country_markup (country, markup_pct) VALUES (?, 30)');
  const insVat = db.prepare('INSERT OR IGNORE INTO country_vat (country, vat_pct) VALUES (?, 0)');
  for (const c of defaults) { ins.run(c); insVat.run(c); }
}

ensureDefaultCountryMarkup();

// 选品码由谁生成（代 BOSS 选品的管理员生成的记在 BOSS 名下，created_by 记实际操作人）
(function () {
  const cols = new Set(db.prepare('PRAGMA table_info(shelf_selections)').all().map(c => c.name));
  if (!cols.has('created_by')) db.exec('ALTER TABLE shelf_selections ADD COLUMN created_by INTEGER');
})();

// 售后工单补全国家：以前只在提交人自己名下匹配订单，订单在别的用户名下 / 匹配不到时工单没国家。
// 订单号全局唯一，按订单号在全部订单里补（只补空的，不改管理员已填的）。工单表很小、order_no 有唯一索引，启动时跑一遍无压力
db.exec(`
  UPDATE aftersales_tickets
     SET country = (SELECT po.country FROM purchase_orders po WHERE po.order_no = aftersales_tickets.order_no)
   WHERE (country IS NULL OR country = '')
     AND EXISTS (SELECT 1 FROM purchase_orders po WHERE po.order_no = aftersales_tickets.order_no AND po.country IS NOT NULL AND po.country != '')
`);

module.exports = db;
