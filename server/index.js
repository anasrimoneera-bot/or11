require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
// 所有接口返回的报错类字段去掉供应商品牌字样 vidaXL（含库里已存的历史推送错误）
const { scrubErrors } = require('./sanitize');
app.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => json(scrubErrors(body));
  next();
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/orders/batch', require('./routes/batchOrders'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/aftersales', require('./routes/aftersales'));
app.use('/api/balance', require('./routes/balance'));
app.use('/api/products', require('./routes/products'));
app.use('/api/catalog', require('./routes/catalog'));
app.use('/api/shelf', require('./routes/shelf'));
app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/accounts', require('./routes/accounts'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/admin/products', require('./routes/adminProducts'));
app.use('/api/inventory', require('./routes/inventory'));
app.use('/api/tools', require('./routes/tools'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/solidwood', require('./routes/solidwood'));
app.use('/api/homeroots', require('./routes/homeroots'));
app.use('/api/patent', require('./routes/patent'));
app.use('/api/keywords', require('./routes/keywords'));

app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

// 供应商产品图片（高端实木家具的 ZIP 解压后放这），公开给亚马逊抓图；不存在直接 404，不落到前端页面
app.use('/product-images', express.static(require('./solidwood').IMAGE_ROOT, { maxAge: '1d', dotfiles: 'ignore' }));
app.use('/product-images', (req, res) => res.status(404).end());

const clientDist = path.join(__dirname, '..', 'client', 'dist');
if (fs.existsSync(clientDist)) {
  // index.html 不缓存，让浏览器每次都拿最新 hash；带 hash 的 assets 永久缓存
  app.use(express.static(clientDist, {
    setHeaders: (res, filePath) => {
      const base = path.basename(filePath);
      if (base === 'index.html' || base === 'sw.js') {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (/\.(js|css)$/.test(base)) {
        // Vite 在文件名里加 content hash，可以放心 long cache
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }));
  app.get(/^\/(?!api).*/, (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(clientDist, 'index.html'));
  });
} else {
  app.get('/', (req, res) => res.send('Client not built. Run: cd client && npm install && npm run build'));
}

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message || '服务器错误' });
});

const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, '0.0.0.0', () => {
  // 旧总表自动补导商品资料（启动后稍等再跑，避开启动高峰）
  // 之后若分类计数格式升级（每一级分类都要计数），在子进程里把各国计数快照重算一次
  setTimeout(() => {
    require('./routes/adminProducts').reimportStoredMasters()
      .catch(e => console.error('[master-reimport] failed:', e))
      .finally(() => {
        // 3：修复分类乱码（?）后重算；4：跨国家自动对齐分类译名 + 修双字节乱码；5：加产品数（同一 F-SKU 算一个）
        const CATEGORY_STATS_VERSION = 5;
        const cur = require('./db').prepare("SELECT value FROM settings WHERE key = 'category_stats_version'").get();
        if (Number(cur?.value) === CATEGORY_STATS_VERSION) return;
        require('child_process').fork(path.join(__dirname, 'workers', 'categoryStatsRefresh.js'))
          .send({ type: 'start', version: CATEGORY_STATS_VERSION });
      });
  }, 10_000);
  const heapMB = Math.round(require('v8').getHeapStatistics().heap_size_limit / 1048576);
  console.log(`DropXL ERP server listening on 0.0.0.0:${PORT} (堆上限 ${heapMB} MB)`);
  // 充值申请待审核时每 30 分钟推送提醒 BOSS
  try { require('./notify').startReminder(); } catch (e) { console.error('[push] reminder failed to start:', e); }
  // 每 3 分钟收一次供应商售后回信（没配置售后邮箱时什么都不做）
  try { require('./aftersalesMail').startPoller(); } catch (e) { console.error('[as-mail] poller failed to start:', e); }
  // 重启前没跑完的蓝海关键词研究接着跑
  try { require('./keywordResearch').resume(); } catch (e) { console.error('[keywords] resume failed:', e); }
  // 启动自动同步调度器（6 小时一次，跑商品+订单双同步）
  // 可通过 DISABLE_AUTO_SYNC=1 关闭
  if (process.env.DISABLE_AUTO_SYNC !== '1') {
    try { require('./scheduler').start(); }
    catch (e) { console.error('[scheduler] failed to start:', e); }
  } else {
    console.log('[scheduler] disabled by env DISABLE_AUTO_SYNC=1');
  }
  // DropHR（HomeRoots）产品 + 订单状态同步：单独调度，系统设置里开了自动同步才跑
  if (process.env.DISABLE_AUTO_SYNC !== '1') {
    try { require('./homerootsJobs').startScheduler(); } catch (e) { console.error('[homeroots] scheduler failed to start:', e); }
  }
});

// 总表/库存大文件(可达 170MB+)在慢上行下可能要传好几分钟。
// Node 18 默认 requestTimeout=5min 会把还没传完的上传连接掐断
// （表现为"上传中"转一会儿消失、且无报错）。这里放开整请求超时。
server.requestTimeout = 0;        // 不限制整个请求耗时（含大文件 body 上传）
server.headersTimeout = 120000;   // 仅头部 2 分钟，防慢速头攻击
server.keepAliveTimeout = 120000;
