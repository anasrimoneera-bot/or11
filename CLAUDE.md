# CLAUDE.md

Behavioral guidelines to reduce common LLM coding mistakes. Merge with project-specific instructions as needed.

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

## 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:
- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

## 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

## 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

## 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:
```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

---

**These guidelines are working if:** fewer unnecessary changes in diffs, fewer rewrites due to overcomplication, and clarifying questions come before implementation rather than after mistakes.

---

## 项目专属（蓝鲸跨境海外仓 / DropXL B2B 分销 ERP）

技术栈：后端 Node + Express + better-sqlite3（**同步**库）；前端 React + Vite。**同一个 Node 进程既托管前端静态资源又服务全部 API**。

### 运行 / 构建
- 后端：`npm start`（`server/index.js`，默认端口 5000）
- 前端：`cd client && npm run build`（产物 `client/dist` 由后端托管）
- 数据库：`data/erp.db`；建表与迁移都在 `server/db.js`，进程启动时自动执行

### 绝不阻塞事件循环（最重要，踩过最多的坑）
better-sqlite3 是同步的，且同一进程还服务前端 + 所有 API，任何重活都会卡死整站：
- 重活（DropXL 商品/订单同步、总表解析、大国 20 万+行的 xlsx 生成、批量预览）一律 `fork` 到 `server/workers/*` 子进程跑，主进程只通过 IPC 转发进度。
- 被前端轮询或高频调用的接口里，**禁止**对大表（`dropxl_products`、`purchase_orders` 可达数十万行）做全表扫描 / 排序 / 相关子查询（correlated subquery）。
  - 需要排序分页 → 建表达式索引（参考 `idx_dropxl_products_sort`），别让 `ORDER BY CAST(code AS INTEGER)` 走临时 B-tree 全排序。
  - 需要计数 → 用快照列（如 `inventory_uploads` 里的行数），别每次 `COUNT(*)` 扫全表。

### 分销商数据安全边界（务必守住）
- 分销商可达接口（`/api/orders`、`/api/aftersales` 等）查 `purchase_orders` **必须用列白名单，禁止 `SELECT *`**。
- **绝不**向分销商返回：`real_amount_usd`、`markup_pct`、`paypal_rate`、`raw_payload`、`raw_response`（真实成本 / 加价 / 利润）。
- 权限分层（`server/middleware/auth.js`）：`authRequired` → `adminRequired`（`/api/admin/*`）→ `ownerRequired`（仅 BOSS）→ `permRequired(key)`（BOSS 或被授权的管理员）。可分配的功能权限注册在 `GRANTABLE_PERMISSIONS`，前端 `AdminStaff.jsx` 的 `FEATURES` 需同步。
  - 仅 BOSS 改订单金额（`PUT /api/admin/orders/:id/purchase-price` / `real-price` / `markup` / `purchase-cny` 直接改采购¥）都**只订正记录**：已扣过款的订单不补扣 / 退差额，都记审计日志。账户有效期 `PUT /api/admin/users/:id/expiry`：`mode: 'extend'` 续期 = 在现在的到期时间上加天数（已到期 / 不限期的从现在起算），否则从现在起 N 天；`days: null` = 不限期。

### 约定
- 提交信息用中文，格式 `type(scope): 描述`。
- 改动尽量小、贴合现有风格，不顺手重构无关代码。

### 售后工单 ↔ 供应商售后邮箱（`server/aftersalesMail.js` + `server/workers/aftersalesMail.js`）
- 管理员在工单详情「📤 一键发给供应商」：从 BOSS 配的售后邮箱（系统设置 → 售后邮箱）发到该国家的供应商售后邮箱，正文/主题必带 `Order #<供应商ID>`（供应商ID = 工单手填的 `supplier_order_id`，否则订单 `dropxl_order_id`），主题带 `[Ref AS<工单号>]`。附件 = 分销商建单附件 + 分销商沟通里发的附件。
- **供应商邮箱只写不读**：存 settings `supplier_aftersales_emails`，任何接口都不返回地址（BOSS 自己也看不到），只返回已配置的国家；发送报错里的地址用 `maskSupplierEmails` 打码。
- 收信：主进程每 3 分钟 fork 子进程用 IMAP 收（`as_imap_last_uid` 记进度，首次只收 14 天），只认已配置供应商邮箱发来的信；按 In-Reply-To/References → `[Ref AS<n>]` → `Order #<id>` 挂到工单，状态 pending，附件存 `aftersales_supplier_files`。对不上工单的只计数（`as_imap_last_run.unmatched`），不保存。
- **审核前分销商看不到**：回信只在 `aftersales_supplier_mails`；管理员「审核通过」才插一条 `aftersales_messages`（is_admin=1）+ 把勾选的附件复制成 `aftersales_attachments`。`supplier_order_id` / `supplier_pending` 已加进分销商接口的 `forDistributor` 剔除列表。
- 供应商回信默认只显示**核心内容**（`body`）：认出供应商工单系统格式（`##- Please type your reply above this line -##`、`-----` 分隔、每段首行「姓名, Dec 13, 2026, 08:41 GMT+1」）就只取最新一段，去掉 logo、往来记录、页脚和 `[XXXXXX-XXXXX]` 工单号；认不出按普通邮件去引用。原文存 `full_body`，管理员可点「显示原文」。核心段里 `Attachment(s):` 列出的附件如果只是 HTML 里的下载链接，会下载下来存成附件。旧数据在模块加载时自动重算。
- 工单订单匹配：不管谁提交，都按订单号在**系统全部订单**里匹配（`order_no` 全局唯一）。找到 → 国家取订单的，工单归属**下单用户**（管理员代提时选了别的用户也改归下单用户，返回 `reassigned` 提示）；分销商提交别人的订单直接拒绝（「该订单不属于你的账户」）。找不到（历史单）→ 管理员必须选归属用户 + 国家，分销商必须选国家。工单详情里管理员可补填 / 改正国家（`PUT /api/admin/aftersales/:id` 带 `country`），没国家的旧工单（如 #137）在这里补。管理员侧（工单列表/详情、一键发供应商、IMAP 收信匹配）关联订单只按 `order_no`，不再要求订单和工单同一用户，所以旧工单（订单在别的用户名下）也能显示供应商ID / 店铺；`db.js` 启动时按订单号给没国家的旧工单补国家（只补空的）。分销商侧仍按自己名下的订单查。


### 高端实木家具（`server/solidwood.js` + `routes/solidwood.js` + `pages/SolidWoodFurniture.jsx`）
- **供应商名字不能出现在任何地方**（页面、提示、文件名、图片地址、接口路径、表名、注释、提交说明），一律叫「高端实木家具」/ `solidwood`。
- 第二个供应商，和 DropXL **完全分开**：产品在 `solidwood_products(country, sku, price…)`，图片在 `solidwood_images(sku, files JSON)`，不碰 `dropxl_products` / 总表。国家只有美国、英国。
- 管理员 / BOSS（`adminRequired`）在「高端实木家具」页：① 上传图片 ZIP（可多个，最大 500MB）：**一个 ZIP = 一个 SKU，SKU 只取 ZIP 文件名**（`ASB 274.zip` → ASB274，`IN1830 (1).zip` → IN1830；文件名不是「字母+数字」开头的拒收），ZIP 里图片叫什么都行，按文件名末尾数字排序后改名 `<SKU>-1.jpg`、`<SKU>-2.jpg`…；只收 jpg/png，每 SKU 最多 10 张；同 SKU 再传整组替换，一次上传里同 SKU 两个 ZIP 用后一个并提示。解到 `data/product-images/solidwood/<SKU>/`。② 导入某国供应商 CSV：整国替换 `solidwood_products`；价格列是 £ / $ 跟所选国家对不上就拒绝。CSV 编码会变（UTF-8 / GBK），`decodeCsv` 自动判。
- `/product-images` 是**公开静态目录**（亚马逊要能抓图），不存在的文件直接 404，不落到前端页面。`data/` 在 gitignore 里，部署 `git reset --hard` 不会删图片，但换服务器要一起搬。
- `POST /api/solidwood/image-links`（不用登录）：AI 工具生成销售总表时按 SKU 查完整图片地址（`SITE_URL`，默认 erp.b2bsxlj.com）。
- ZIP 用 `yauzl` 读，`decodeStrings:false`：供应商的 ZIP 带「/」根目录条目，yauzl 自带校验会整包拒收；文件只取最后一段名字写入，不会写到别的目录。
- `price` = CSV 的 Dropship price（原价，只在服务端用）。页面卡片跟亚马逊产品页一样：国家码 / 库存角标、SKU、标题、价格 = 原价 × (1+增值税%) × (1+国家加价%) × (1+用户加价%)（复用 `catalog.js` 导出的 `priceFactor` / `toPrice`），可「只看有库存（N）」，每页 50 个（前端分页，整国一次返回）。不能下单。
- 产品详情页 `pages/SolidWoodDetail.jsx`（`/catalog/solid-wood-furniture/:country/:sku`，后台同路径加 `/admin`）：`GET /api/solidwood/products/:country/:sku` 返回图片、算好的价格、库存、描述和 `specs`。`specs` 是导入时从供应商表算好的 JSON（`solidwood.js buildSpecs`）：产品尺寸 / 包装尺寸（宽 × 深 × 高）、包装体积、产品重量、含箱重量、组装、配送方式、材质 / 颜色（从描述里抽，同 AI 工具）。长度单位按 箱规 × 单位 ≈ CartonCubicM 判（美国英寸、英国厘米），重量单位按国家（美国 lb、英国 kg），英寸 / 磅页面上括号补厘米 / 千克。加 `specs` 列之前导入的产品，启动时用 `data/solidwood/<US|UK>.csv` 补齐（`backfillSpecs`，只补空的）。列表页的国家 / 搜索 / 筛选 / 页码放在网址参数里，从详情页返回还在原位置。
- 随机选品生成选品码（同亚马逊产品页的「🎲 随机选 N 个 → 🎯 生成选品码」）：`POST /api/shelf/selections` 带 `source: 'solidwood'`，`shelf.js` 用 `solidwoodScope` 代替 `buildScope`，只从**有图片**的产品里抽（没主图上不了架），可带搜索词 / 只看有库存。AI 工具「ERP选品上架」填这个码，从本国家单独的高端实木家具销售总表里取这些 SKU。
- 导入 CSV 时原样存一份 `data/solidwood/<US|UK>.csv`。AI 工具服务端（`/home/bw_server/app.py`，只读打开 erp.db）：`/api/solidwood_csv` 把它交给 AI 工具生成每个国家单独的高端实木家具销售总表，参与「ERP选品上架」随机选品（只选有图片的）；`/api/inventory_price_xlsx`（库存价格表）同一个加价因子追加高端实木家具的行，一键改价照样改。改 `solidwood_products` 列名 / `data/solidwood` 路径要同步改那边。

### 亚马逊产品按父子关系合并（`catalogScope.js` + `routes/catalog.js` + `pages/Catalog.jsx` / `CatalogDetail.jsx`）
- 父子关系 = 销售总表的 **F-SKU**（同一个值 = 同一组变体，AI 工具也按它算「一个产品」）。总表导入存进 `country_master_skus.family`，子体的 `Color` / `Size` 存 `color` / `size`。导入格式版本在 `masterFormat.js`（`detail_imported`）：已保存的总表版本低于它时，启动后 `reimportStoredMasters` 用服务器上的总表文件逐国补导（子进程，导入期间该国总表删除 / 恢复 / 上传会提示稍后再试）。没上传总表的国家没有 F-SKU，照旧一个 SKU 一张卡片。
- 列表 `GET /api/catalog?group=1`（前端默认；页面上「按父子关系合并」取消 = 网址 `flat=1`，一个 SKU 一张，可单独勾选 / 删除子体）：一组只出一张卡片，代表 = 这组在当前筛选范围里 SKU 最小的那个（「只看有库存 / 未上架 / 搜索」都按组里有一个符合就显示）。卡片带 `variants`（几款）、`codes`（全部子体，勾选卡片 = 勾选整组）、价格区间、库存合计、`labels`（颜色或尺寸），选了店铺时 `listed_count`（已上架几款）。`total` = 产品数，`sku_total` = SKU 数。
- 产品数快照：`product_category_stats.families / families_in_stock`（`categoryStats.js` 在子进程里算，同一 F-SKU 算一个；没有总表的国家为 NULL）。快照还没有产品数时列表先按 SKU 返回（`grouped: false`），不在主进程实时数整国。只看未上架 = 快照产品数 − 子体全都已上架的产品数（从已上架表出发算，1 分钟缓存）。
- 查询要固定走索引（本库没跑过 ANALYZE，不固定会整国扫描）：代表行判断是 `NOT EXISTS` 查同组排在前面的子体，子查询用 `INDEXED BY idx_master_family` + `CROSS JOIN`；取当前页主表用 `CROSS JOIN` 让排序索引在外层；按 F-SKU 取子体也用 `INDEXED BY idx_master_family`（否则为了 ORDER BY 走排序索引扫整国）。
- 详情 `GET /api/catalog/item` 多返回 `color` / `size` / `family`（同组全部子体：SKU、颜色、尺寸、主图、库存、算好的价格）。详情页显示颜色（带图）/ 尺寸 / 全部款式，点哪款就换成它的图片、价格、库存、描述（`navigate replace`，「返回上一页」回列表）。颜色、尺寸都一样但标题有别的区别（如 2 区 / 3 区）的子体在「全部款式」里点。
- 「🎲 随机选 N 个产品」：筛选条件带 `by_family`，`shelf.js` 随机抽 N 个 F-SKU，选品码里带上它们在范围内的全部子体。手动勾选的 SKU（`POST /selections` 的 `skus`、爆款分析 DropLJ 的勾选 / 全选）也默认带上同组父子体（`withFamilies`，只收可售范围内的；请求带 `with_family: false` 不带，页面上是「带上同组父子体」勾选框），返回 `family_added`。

### 供货来源 / 爆款分析 / DropHR（HomeRoots）
- 产品展示按来源分：**DropLJ** = DropXL（原「亚马逊产品」）、**DropHW** = 高端实木家具、**DropHR** = HomeRoots、**SnapsakeCase** = 定制手机壳（占位页）。
- 爆款分析（`components/BestsellerPanel.jsx`，嵌在 DropLJ / DropHW / DropHR 页里，网址 `view=best`；SnapsakeCase 没有）：`stock_drops(source, country, code, day, qty)` 记每次库存更新比上次少了多少（新品、补货、供应商下架清 0 都不记，保留 30 天）。DropLJ 在 API 同步时记，DropHW 在导入 CSV 时记，DropHR 在导入库存价格 feed 时记。`GET /api/catalog/bestsellers?source=` 按近 3/7/10/15 天排名；筛选 `min_drop`（所选天数里至少减少几件，默认 1）、`in_stock=1`（排除当前库存为 0 的），对整个排名生效（排名缓存 `dropRanking` 里带了各来源的当前库存，DropLJ 手工上传库存表也会刷新缓存），页面网址 `bmin` / `bstock`。
  - 店铺上架（DropLJ / DropHW，组件 `BestsellerShelf.jsx`；DropHR 不接 AI 工具所以没有）：`stores=店1,店2` 时每行带 `listed{店铺: 是否已上架}`（查 `store_listed_skus`，代 BOSS 的管理员用 BOSS 的店铺），`unlisted=1` 只留在所选店铺里至少一个没上架的。`POST /api/shelf/bestseller-selections`（`skus` 勾选的 / `all: true` 当前天数 + 筛选条件下排名里的全部，页面上是「选中符合条件的全部 N 个」；body 带同样的 `min_drop` / `in_stock`）给每个所选店铺各生成一个选品码，只含该店铺还没上架的（DropHW 另外要有图片），都已上架的店铺跳过；选品码同样只限美 / 德 / 英。
- DropHR（`homeroots.js` + `homerootsFeed.js` + `homerootsJobs.js` + `workers/homerootsFeedImport.js` + `routes/homeroots.js`）：只有美国。**产品数据不再走 API**（逐个查价格库存太慢，19 万个要几十个小时），全部来自管理员在系统设置上传的 HomeRoots 后台 Feed 文件（Data Feeds → Export to File），按表头认类型，一次最多 4 个：`inventory_and_pricing.csv`（价格 / 促销价和日期 / 运费 / 库存 / ETA / 分类，约 16.6 万行 28MB）、`dropshipping.csv`（全部产品资料：标题 / 描述 / 卖点 / Image 1~9 + 场景图 + 尺寸图 / 尺寸重量 / 多箱包装 / 部分属性，约 385MB）、`dropshipping_newness.csv`（表头和 dropshipping.csv 一样、只有新品，几千行；页面按文件名显示成「新品资料」）、`parentChild.xlsx`（ParentSKU → SKU + 款式）。Feed 的 SKU 就是 API 的 ocid。网页上传前用浏览器 `CompressionStream` 把 CSV gzip 成 `.csv.gz`（385MB → 29MB，2 秒左右；xlsx 本身是压缩包不再压），multer 存 `data/uploads-tmp`（单个最大 1GB），子进程边解压边流式导入（产品资料 → 库存价格 → 父子，四个一起约 25 秒），用完删文件；「价格库存更新于」（settings `homeroots_feed_at`）只在这批里有库存价格文件时更新。
  - 库存价格 feed：比上次少的记入爆款分析；行数不少于现有在售产品的一半才算整份，导完把不在里面的产品 `active = 0`、库存清 0（产品页 / 分类计数 / 爆款都不显示，详情 404），之后的 feed 里又有就恢复；少于一半当部分更新，不下架别的。产品资料 feed 里的新产品先 `active = 0`，等库存价格 feed 里有才上架（价格库存只认库存价格 feed）。父子文件整表替换 `homeroots_families`（行数少于现有一半拒收）。分类：feed 只有最底层分类 ID + 完整路径名，已有的分类不动，缺的按路径名接到已有上级下面（上级也没有就新建，ID 从 1000000 起）。
  - 按父子关系合并（同 DropLJ）：`homeroots_products.family` = 父体编号（`homeroots_families.parent_sku` 的副本，每次导入结束对齐），配合覆盖索引 `idx_homeroots_shown` 在产品表上直接分组（联表分组一页要 0.5 秒，现在几十毫秒）。`GET /api/homeroots/products?group=1`（页面默认，网址 `flat=1` 关掉）一组一张卡片，代表 = 当前筛选范围里 ocid 最小的子体，筛选（有库存 / 分类 / 搜索）组里有一个符合就显示；卡片带 `variants` 款数、价格区间、库存合计、`in_stock_variants`、`labels`（第一个变体类型的取值）；`total` = 产品数，`sku_total` = SKU 数。分类计数多了 `groups`（产品数），按最近一次导入（settings `homeroots_last_feed`）+ 删除（`homeroots_deleted_v`）缓存。详情页 `Variants` 按变体类型（Size / Color / Frame Color …，常见的有中文名）各一排可选，颜色类带缩略图，下面是全部款式缩略图。
  - BOSS 勾选删除（产品列表卡片上的勾选框，按父子合并时勾一张 = 整组；`POST /api/homeroots/admin/delete-products`，ownerRequired，记审计日志）：标 `homeroots_products.deleted_at / deleted_by`，**导入 feed 不碰这两列**，所以以后重新上传 feed 也不会再出现；`active` 仍然只表示在不在最新 feed 里。**所有产品展示查询都用 `hr.shown()`（= `active = 1 AND deleted_at IS NULL`）**：列表、分类计数、父子组成员、详情（已删除 404）、爆款排名、系统设置里的在售数。一个产品在售的款式全删了时，同组目前不在 feed 里的款式也一起删（不然以后 feed 里又有它们，这个产品又冒出来）。「♻️ 已删除的产品」一直保留（不像 DropLJ 回收站 30 天清掉），可勾选 / 整批恢复（`restore-products`），恢复后在最新 feed 里的马上显示。导入 feed 时删除 / 恢复返回 409。下单不受影响（已删除的 SKU 照样能下单）。
  - Personal Access Token 存 settings `homeroots_token`，**只写不读**（接口只返回末 4 位），只用来推送订单和查订单状态；`homeroots_enabled` = 每 30 分钟自动查订单状态（`HOMEROOTS_ORDER_SYNC_INTERVAL_MS`），也可以手动点「立即查订单状态」。测试连接用一个不存在的 PO 查订单状态。
- DropHR 的 SKU = `HR` + ocid（和 DropLJ 的纯数字 SKU 区分）。进货价 = 当前价（促销期内用促销价）+ 运费，再按美国的增值税 / 国家加价 / 用户加价算。订单 `purchase_orders.supplier = 'drophr'`（NULL = DropLJ）：单个下单、批量导入、手工订单按 SKU 判断，同一订单不能混来源，只能发美国。确认采购时推送 HomeRoots（PO = 订单号，没配 Token 就不推送、照常确认），发票号存 `dropxl_order_id`；之后定时按 PO 查状态 / 跟踪号，供应商取消自动退款。DropLJ 采购模板导出排除 DropHR 订单。售后一键发供应商邮件目前只对 DropLJ。
- **DropHR 暂不接入 AI 工具**（BOSS 要求：对接流程跑通、优化好之后再接）：DropHR 页没有随机选品 / 选品码，`shelf.js` 选品码只认 DropLJ（`buildScope`）和 DropHW（`solidwood`），库存价格表 / 销售总表也不含 DropHR；AI 工具服务端不要读 `homeroots_products`。
- 外观专利检测（`moonPatent.js` + `routes/patent.js` + `components/PatentCheck.jsx`，DropLJ / DropHR 详情页，请求带 `source`；DropHR 只查美国，SKU 统一成 `HR` + ocid）：月亮树以图检索主图（`images[0]`），**每次提交扣月亮树 200 积分**，所以只有管理员能发起（`adminRequired`），每个商品存最近一次结果（`patent_checks`，主键 来源 + 国家 + SKU；结果翻页全部取回，每页 500、最多存 2000 个，按相似度排名一行一个存 `patent_check_hits`，详情页 `PatentResults.jsx` 仿月亮树结果页的卡片、24 个一页，`GET /api/patent/check/hits` 翻页；HTTP 接口给的图片是相对路径，补成 `https://img.moonstatistics.com/` 开头；改了存的格式就加 `HITS_V`，旧结果打开时免费重新取一次），检测过的要带 `force` 才重新检测；分销商只能看已有结果（看不到检测人）。按商品国家检索：美 US、英 GB，德 / 法 / 意 / 西 连欧盟外观设计一起查（`DE,EM` 等），荷兰 / 波兰只查 EM。任务异步：`GET /api/patent/check` 发现分析中就去查一次结果（同一任务至少隔 5 秒），限速 / 网络 / Key 问题只记原因不算失败。API Key 存 settings `moon_api_key`，只写不读。
- 蓝海关键词（`xydc.js` + `keywordResearch.js` + `routes/keywords.js` + `components/KeywordPanel.jsx`，DropLJ / DropHW / DropHR 详情页 + 系统设置 `XydcCard`）：数据来自西柚洞察（xydc）远程 MCP（`https://mcp.xydc.com/mcp`，Streamable HTTP + JSON-RPC，静态 MCP Token 当 Bearer，没有会话；结果在 `result.structuredContent = { status, cost_credits, data }`，出错 `isError` + `data.reason/message`；没有 REST API 的 以词找词 / 商品搜索，所以走 MCP）。**西柚协议规定数据只能公司内部用**：只有 BOSS 和有 `keywords`（关键词研究）权限的管理员能看能跑，分销商没有任何接口，不要加。参考 ASIN 来自亚马逊：面板「去亚马逊搜」用 `amazonSearches(标题)` 自动定的核心词（产品名那一段最多 4 个词，英文站最后 3 个 + twin / queen 这类尺寸，补上标题里的材质）在对应站点搜，`b2bq` 带 2 个使用场景词（同一类场景里标题没写的，garten → balkon / terrasse；标题有 for / für … 就用它）在同一页接着搜，核心词取前 20 个、场景词轮流补到 30 个，每个搜索词的 totalResultCount 也存进 `kw_amazon_counts`。书签和 Chrome 扩展「B2BSXLJ 亚马逊助手」共用 `components/amazonHelper.src.js`（书签 `?raw` 引入、去掉整行注释；扩展由 `amazonHelperExtension.js` 在面板上打包成 zip 下载，ERP 网址写进扩展：`erp.js` 在 ERP 页面转消息（`b2bsxlj-page` / `b2bsxlj-ext`）、`background.js` 在后台开亚马逊标签页（只开 6 个站点的网址）、结果转回同一个 ERP 标签页后关掉；亚马逊错误页先去首页再回一次，还不行或者要验证码就告诉面板；消息一条一条处理，免得新开的标签页比记任务还快）。装了扩展时面板有「一键研究」：后台取 ASIN + 联想词 → 研究 → 数相关词的结果数，全自动；没装就还是「去亚马逊搜」+ 点书签。网址带 `b2bzip`（`AMAZON[site].zips` 里随机一个该国邮编）和 `b2bo`（ERP 地址）；在结果页点书签「B2BSXLJ 抓 ASIN」（`amazonBookmarklet.js`，先拖到书签栏），书签走亚马逊自己的改地址接口改配送邮编、重新取这一页，取前 30 个自然结果（跳过广告），有 opener 就 postMessage，没有就跳到 ERP 的 `public/amazon-asins.html` 写 localStorage；面板只收自己刚打开的站点 + 同一个搜索词、30 分钟内的。服务器不直接抓亚马逊（AWS WAF 人机验证，不要做绕过）。书签同时取亚马逊搜索框联想词（`completion.<站点>/api/2017/suggestions`，按站点的 mid / 语言；主词是网址里的 `b2bkw` = `suggestPrefixes(标题)`，前两个主词的联想词再接着联想，第一个主词再接 a~z，最多 40 次），随 ASIN 一起发回，研究时 `suggest` 参数带上（最多 300 个）；`POST /run` 没带 ASIN / 联想词（框被清空）就沿用这一组上次研究的（`params.reused`），不退回西柚商品库；书签一个 ASIN 都没取到时不发回、面板也不清空原来的。网址带 `b2bkws`（面板「查亚马逊结果数」：相关词按搜索量前 50 个、没数过或超过 7 天的）时书签改成数结果：每个词 `fetch('/s?k=…')` 流式读到页面里 `P.declare('s-metadata', {"totalResultCount":…})` 就停（不下载整页），隔 0.8 秒一个，碰到 validateCaptcha 就停、已数的照样发回（消息类型 `b2bsxlj-counts`，接收页按类型写 localStorage）；面板 `PUT /api/keywords/amazon-counts` 存 `kw_amazon_counts(site, keyword)`（所有产品共用），`GET /product` 给每个词带 `amazon_results` / `amazon_checked_at`；每个词都是去亚马逊前台搜这个词的链接。一次研究 ≈ 345 额度：`get_asin_info` 查这些 ASIN 的品牌 → 全部参考 ASIN（30 个 + 订单里的）20 个一批 `get_multi_asin_keyword_comparison` 一起反查（按返回的词计费，每 20 个词 5 额度，没数据不扣；近 7 天合起来不到 15 个词 = 西柚这个站点数据少，改 `_monthly` 近 12 个月，以词找词也按 12 个月、不带参考 ASIN，趋势查 52 周，最新一周没搜索量的用有数据那几周的平均；子体近 12 个月还是没词就每个 ASIN `get_parent_asin_keywords_monthly` 按父体查）→ 反查词 + 联想词 + 以词找词合在一起补指标、筛选 → 长尾第二轮（严格相关里搜索量最高、没当过种子词的 6 个再以词找词，不带参考 ASIN，`funnel.seeds2` / `longtail`），面板默认只显示 `relevant`（严格相关）的词：品牌 / 信息类 / 别的产品 / 不相关 / 只沾边（`loose`）/ 规格对不上（`mismatch`：`specOf` 从标题和款式值取件数、人数（餐桌椅没写就 件数 - 1）、材质、颜色、室内 / 室外，和词里写的比）都去掉，搜索量少的相关词还在「相关词」里；结果 `params.funnel` 记每一步多少个词→ 种子词（手填；否则竞品流量词里挑 2 个，几个竞品都有的、和标题共同词多的优先，数据少时 4 个；都没有才从标题推，件数 7-tlg. 之类去掉）→ `find_related_keywords` 带参考 ASIN 拿相关度（最高都不到 40 = 西柚算不出，`relevance_by: 'words'` 按词判断：种子词、标题词（德语复合词按包含）、买家点得最多的商品在不在参考 ASIN 里）→ 竞品词补 `get_keyword_info` → 前 100 个 `get_keyword_aba_trends` 12 周 → 前 10 个 `get_keyword_asin_analysis` 看头部评论数；没给 ASIN 时退回 `search_products` 按标题词找（≈ 225）。非英文站关键词主体是配件（abdeckung、kissen、housse…）算别的产品；两个工具的档位写法不一样（normal / medium、ultraHigh / ultra_high），在 `xydc.js` 统一。打分 需求 35% + 竞争空间 35% + 购买意图 30%，档位 blue / promising / red / off（off 带 reason：品牌词、信息类、不相关、别的产品、搜索量太少、西柚没有搜索量…），门槛是 settings `kw_min_volume` / `kw_min_relevance`，品牌屏蔽 `kw_brand_blocklist` + 同类畅销品的品牌。研究按产品组存（`kw_runs.product_key`：`f:` 父子组 / `s:` 单个 SKU，同组共用），提到某几款才有的尺寸 / 颜色的词记 `variants`，别的款打开时算「属于其他款式」；采用 / 忽略存 `kw_library`，重新研究不丢。一次只跑一个研究（`enqueue`，重启后 `resume`），限速 35 次 / 分钟（西柚 40），429 按 Retry-After 重试；每次调用记 `xydc_calls`（每周预算 `kw_weekly_budget` 按它算，西柚周额度每周一 00:00 北京时间重置），成功结果按 工具 + 参数 缓存 6 天（`xydc_cache`）。只有美 / 英 / 德 / 法 / 意 / 西（西柚没有荷兰、波兰）。MCP Token 存 settings `xydc_mcp_token`，只写不读。

### 自动同步（`scheduler.js` + `workers/productSync.js` / `orderSync.js`）
- 供应商接口实测（2026-12）：商品一页最多 500 个（要 1000 也只给 500），美国账号 55.9 万个 ≈ 1120 页，一页 1-3 秒；`updated_at_gteq` / `is_active_eq` 筛选**不生效**（总数不变），`products.csv` 返回的也是同样的 JSON 分页，只能全量翻页。**订单接口不认 `offset` / `limit`**，每次返回日期范围内的全部订单。
- 订单同步：只按「这一页有没有新订单」判断拉完（`seen` 去重，最多 200 页）。原来按「一页不满 500 个才停」，德国 90 天 596 单 → 同一批无限重拉直到接口偶尔报错，整轮自动同步被拖到 7-17 小时。
- 商品同步：**供应商按来源 IP 限速，不是按账号**。实测 6 个国家账号同时各 1 秒/次，十几秒（约 60 次请求）后 6 国一起 503、重试 4 次全挂。所以所有国家共用主进程里一个节奏（`server/supplierPacer.js`）：子进程每次请求前发 `{type:'slot'}`，主进程按顺序每 `SUPPLIER_MIN_INTERVAL_MS`（默认 1000）放行一个（回 `{type:'go'}`）。503 / 429 不算普通重试：子进程发 `{type:'throttled', ms}`，所有国家一起暂停（同一页 10s / 20s / 40s，之后 60s，最多 10 次约 8 分钟），间隔放慢 20%（最多 3 秒），空闲 10 分钟后的下一轮重新从 1 秒开始。调度器同时跑 `PRODUCT_SYNC_CONCURRENCY`（默认 6）个国家，只是让请求不空等（一页 1-3 秒）。6 国各约 1120 页 → 全部约 2 小时（原来逐国跑约 6 小时）。主进程没了（重启 / 部署）子进程收到 `disconnect` 就退出。
- 子进程（入口在 `server/workers/` 下）的库连接在 `db.js` 建表**之前**就设 `busy_timeout = 30000`：几个同步 / 导入子进程同时写库时，默认 5 秒在启动建表那一步就 `database is locked` 退出（部署后补导总表期间实测 4 国这样挂掉）。主进程保持默认 5 秒。
- 拉全一国（拿到 `pagination.total`）后，**这次和上一次成功同步都没返回**的商品库存清 0（供应商下架）。只看这一次不够：按 offset 翻页时供应商中途删商品，后面的前移，被跳过的其实还在。要清的超过本国商品 25%、或没拉全、或该国第一次 API 同步，都不清。
- 「一键同步全部国家」（`/sync-all`）仍逐个国家跑；调度器（每 6 小时 + 系统设置「立即同步」）才是同时跑。

### 用户单独加价（`server/userMarkup.js`）
- 分销商价格 = 原价 × (1+增值税%) × (1+国家加价%) × (1+用户加价%)。`users.user_markup_pct`（NULL = 没设）只有 BOSS 能设（`PUT /api/admin/users/:id/markup`，ownerRequired）；`users.user_markup_enabled` 管理员可开关（`PUT /api/admin/users/:id/markup-enabled`），没设 % 不能开，清除 % 会顺带关掉。旧的 `users.markup_pct`（DEFAULT 30）从没用过，不要复用。
- 生效位置：产品展示价格（catalog）、单个下单（orders）、批量导入预览 + 提交（batchOrders）、分销商下载的库存价格表（inventory → 子进程收 `userPct`）。按**当前登录用户**算（代我选品也按看的人自己）。
- 订单 `markup_pct` 存合成值 `(1+国家)(1+用户)-1`，管理员确认 / 改价按它重算。已下的订单不受之后改动影响。
- 分销商任何接口都不返回用户加价%；`/api/admin/users` 里只有 BOSS 和有 `cost_view` 的管理员拿得到数值，其他管理员只看到 `user_markup_set`（设没设）和开关。
- 不包含：管理员手工新增订单（加价% 手填）、AI 工具服务端自己生成的库存价格表（按国家，不分 ERP 用户）。
