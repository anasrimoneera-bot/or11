// Chrome 扩展「B2BSXLJ 亚马逊助手」：面板上点一下打包成 zip 下载，装一次（chrome://extensions → 开发者模式 → 加载已解压的扩展程序）。
// 装好后蓝海关键词面板在后台打开亚马逊标签页（不抢焦点），扩展自动跑 amazonHelper.src.js（和书签同一份代码），
// 结果经扩展发回 ERP 页面，用完关掉标签页：取 ASIN、数结果都不用再点书签。
// 扩展只认下载它的这个 ERP（网址写在扩展里），只打开亚马逊 6 个站点的网址。
import { HELPER_SOURCE } from './amazonBookmarklet.js';

export const EXTENSION_VERSION = '1.0.0';
const AMAZON = ['com', 'co.uk', 'de', 'fr', 'it', 'es'].map(t => `https://www.amazon.${t}/*`);

const ERP_JS = (version) => `// ERP 页面里：告诉面板扩展装好了；面板要打开亚马逊页面时转给后台；后台把亚马逊那边的结果转回面板
document.documentElement.dataset.b2bsxljHelper = ${JSON.stringify(version)};
window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data || e.data.source !== 'b2bsxlj-page') return;
  if (e.data.type === 'ping') window.postMessage({ source: 'b2bsxlj-ext', type: 'ready', version: ${JSON.stringify(version)} }, location.origin);
  if (e.data.type === 'open' && /^https:\\/\\/www\\.amazon\\.(com|co\\.uk|de|fr|it|es)\\//.test(String(e.data.url || ''))) {
    chrome.runtime.sendMessage({ type: 'b2bsxlj-open', url: e.data.url, job: e.data.job || null });
  }
  if (e.data.type === 'show') chrome.runtime.sendMessage({ type: 'b2bsxlj-show', job: e.data.job || null });
});
chrome.runtime.onMessage.addListener((m) => {
  if (m && m.type === 'b2bsxlj-result') window.postMessage({ source: 'b2bsxlj-ext', type: 'result', job: m.job, msg: m.msg }, location.origin);
  if (m && m.type === 'b2bsxlj-status') window.postMessage({ source: 'b2bsxlj-ext', type: 'status', job: m.job, status: m.status }, location.origin);
});
`;

const BACKGROUND_JS = `// 后台：按 ERP 页面的要求在后台打开亚马逊标签页，记住是哪个 ERP 标签页要的；亚马逊那边跑完把结果转回去、关掉标签页
const get = async () => (await chrome.storage.session.get('jobs')).jobs || {};
const put = (jobs) => chrome.storage.session.set({ jobs });
// 一条一条处理：新开的亚马逊标签页很快就发消息回来（错误页），要等「开标签页」那条把任务记好
let chain = Promise.resolve();
chrome.runtime.onMessage.addListener((m, sender) => {
  chain = chain.then(async () => {
    if (!m || !sender.tab) return;
    const jobs = await get();
    if (m.type === 'b2bsxlj-open') {
      const tab = await chrome.tabs.create({ url: m.url, active: false });
      jobs[tab.id] = { erp: sender.tab.id, job: m.job, at: Date.now() };
      await put(jobs);
    } else if (m.type === 'b2bsxlj-show') {
      const id = Object.keys(jobs).reverse().find(k => jobs[k].erp === sender.tab.id && (!m.job || jobs[k].job === m.job));
      if (id) chrome.tabs.update(Number(id), { active: true }).catch(() => {});
    } else if (m.type === 'b2bsxlj-status' && jobs[sender.tab.id]) {
      const j = jobs[sender.tab.id];
      // 错误页（浏览器第一次直接打开亚马逊搜索页时常见）：先去首页、打开完再回到原来的网址，还不行才告诉 ERP
      const back = (m.status && m.status.url) || sender.tab.url;
      if (m.status && m.status.state === 'error' && !j.retried && back) {
        jobs[sender.tab.id] = { ...j, retried: true, back, step: 'home' };
        await put(jobs);
        await chrome.tabs.update(sender.tab.id, { url: new URL(back).origin + '/' });
        return;
      }
      chrome.tabs.sendMessage(j.erp, { type: 'b2bsxlj-status', job: j.job, status: m.status }).catch(() => {});
    } else if (m.type === 'b2bsxlj-result' && jobs[sender.tab.id]) {
      const j = jobs[sender.tab.id];
      delete jobs[sender.tab.id];
      await put(jobs);
      chrome.tabs.sendMessage(j.erp, { type: 'b2bsxlj-result', job: j.job, msg: m.msg }).catch(() => {});
      chrome.tabs.remove(sender.tab.id).catch(() => {});
    }
  }).catch(() => {});
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== 'complete') return;
  chain = chain.then(async () => {
    const jobs = await get();
    const j = jobs[tabId];
    if (!j || j.step !== 'home') return;
    jobs[tabId] = { ...j, step: 'back' };
    await put(jobs);
    // 首页打开后等几秒（亚马逊的会话 cookie 有的是页面脚本后写的），再回原来的网址
    await new Promise(r => setTimeout(r, 3000));
    await chrome.tabs.update(tabId, { url: j.back }).catch(() => {});
  }).catch(() => {});
});
chrome.tabs.onRemoved.addListener((id) => {
  chain = chain.then(async () => {
    const jobs = await get();
    if (jobs[id]) { delete jobs[id]; await put(jobs); }
  }).catch(() => {});
});
`;

const README = (origin) => `B2BSXLJ 亚马逊助手（Chrome / Edge 扩展）

给 ${origin} 的蓝海关键词面板用：点「一键研究」后自动在后台打开亚马逊，
改配送邮编、取核心词和场景词的前 30 个自然结果、搜索结果数、搜索框联想词，研究完再自动数每个关键词的搜索结果数。

安装（只要一次）：
1. 把这个 zip 解压到一个固定的文件夹（以后别删、别移动）。
2. Chrome 打开 chrome://extensions（Edge 打开 edge://extensions），打开右上角「开发者模式」。
3. 点「加载已解压的扩展程序」，选解压出来的 b2bsxlj-amazon-helper 文件夹。
4. 回到 ERP，刷新产品详情页，蓝海关键词面板上出现「🚀 一键研究」就装好了。

ERP 换了网址要重新下载安装。扩展只在亚马逊 6 个站点和上面这个 ERP 网址上运行。
`;

function files(origin) {
  const u = new URL(origin);
  const erpMatch = `${u.protocol}//${u.hostname}/*`;
  const manifest = {
    manifest_version: 3,
    name: 'B2BSXLJ 亚马逊助手',
    version: EXTENSION_VERSION,
    description: `给 ${origin} 的蓝海关键词面板自动取亚马逊搜索结果`,
    background: { service_worker: 'background.js' },
    permissions: ['storage'],
    host_permissions: [...AMAZON, erpMatch],
    content_scripts: [
      { matches: [erpMatch], js: ['erp.js'], run_at: 'document_start' },
      { matches: AMAZON, js: ['amazon.js'], run_at: 'document_idle' },
    ],
  };
  const amazon = `// 亚马逊页面里：只处理 ${origin} 打开的自动页面，结果交给后台转回 ERP
const B2B_ORIGIN = ${JSON.stringify(origin)};
const B2B_SEND = (msg) => chrome.runtime.sendMessage({ type: 'b2bsxlj-result', msg });
const B2B_STATUS = (status) => chrome.runtime.sendMessage({ type: 'b2bsxlj-status', status });
${HELPER_SOURCE}`;
  return {
    'manifest.json': JSON.stringify(manifest, null, 2),
    'background.js': BACKGROUND_JS,
    'erp.js': ERP_JS(EXTENSION_VERSION),
    'amazon.js': amazon,
    '安装说明.txt': README(origin),
  };
}
export const extensionFiles = files;

// 最简单的 zip（不压缩、文件名 UTF-8）：扩展只有几个小文件
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (b) => {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
};
export function zipFiles(entries) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const [name, text] of entries) {
    const nb = enc.encode(name);
    const data = enc.encode(text);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, 0, 2], [10, time, 2], [12, date, 2], [14, crc, 4], [18, data.length, 4], [22, data.length, 4],
      [26, nb.length, 2], [28, 0, 2]].forEach(([at, v, n]) => (n === 4 ? local.setUint32(at, v, true) : local.setUint16(at, v, true)));
    parts.push(new Uint8Array(local.buffer), nb, data);
    const cen = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, 0, 2], [12, time, 2], [14, date, 2], [16, crc, 4], [20, data.length, 4], [24, data.length, 4],
      [28, nb.length, 2], [30, 0, 2], [32, 0, 2], [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, offset, 4]]
      .forEach(([at, v, n]) => (n === 4 ? cen.setUint32(at, v, true) : cen.setUint16(at, v, true)));
    central.push(new Uint8Array(cen.buffer), nb);
    offset += 30 + nb.length + data.length;
  }
  const size = central.reduce((s, c) => s + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}

// 下载扩展（ERP 网址写进扩展里）
export function downloadHelperExtension(origin = window.location.origin) {
  const blob = zipFiles(Object.entries(files(origin)).map(([n, t]) => [`b2bsxlj-amazon-helper/${n}`, t]));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'b2bsxlj-amazon-helper.zip';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
