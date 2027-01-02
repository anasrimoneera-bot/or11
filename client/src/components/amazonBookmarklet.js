// 浏览器书签「B2BSXLJ 抓 ASIN」，在亚马逊搜索结果页上点：
// 1. 网址里带 b2bzip（ERP「去亚马逊搜」随机挑的邮编）就先把配送地址改到这个邮编（和页面上手动改地址一样），再重新取这一页；
// 2. 按页面顺序取前 30 个自然结果（跳过广告），不够 30 个再取第 2 页；
// 3. 网址里带 b2bkw（ERP 给的产品主词，| 分隔）就取亚马逊搜索框对这些词的联想词（买家真实在搜的），
//    第一个主词的前 6 个联想词、第二个的前 4 个再接着联想，一共最多 14 次；
// 4. 网址里带 b2bo（打开它的 ERP 网址来源）就发回那个 ERP 页面，否则复制到剪贴板。
// 服务器上直接抓亚马逊会被当成机器人拦下来（要过验证码），所以放在你自己的浏览器里做。
const SRC = `(async () => {
  const P = new URLSearchParams(location.search);
  const cards = (d) => d.querySelectorAll('div[data-component-type="s-search-result"][data-asin]');
  if (!/^www\\.amazon\\./.test(location.host) || !cards(document).length) { alert('请在亚马逊的搜索结果页上点这个书签'); return; }
  const zip = P.get('b2bzip');
  const from = P.get('b2bo');
  const kw = (P.get('b2bkw') || '').split('|').map(s => s.trim().toLowerCase()).filter(Boolean).slice(0, 4);
  P.delete('b2bzip'); P.delete('b2bo'); P.delete('b2bkw');
  const clean = location.pathname + '?' + P.toString();
  const load = async (u) => new DOMParser().parseFromString(await (await fetch(u, { credentials: 'include' })).text(), 'text/html');
  let doc = document;
  let used = '';
  if (zip) {
    try {
      const m = JSON.parse(document.getElementById('nav-global-location-data-modal-action').getAttribute('data-a-modal'));
      const t1 = m.ajaxHeaders['anti-csrftoken-a2z'];
      const mh = await (await fetch(m.url, { headers: { 'anti-csrftoken-a2z': t1 }, credentials: 'include' })).text();
      const t2 = (mh.match(/CSRF_TOKEN\\s*:\\s*"([^"]+)"/) || [])[1] || t1;
      const r = await (await fetch('/portal-migration/hz/glow/address-change?actionSource=glow', {
        method: 'POST', credentials: 'include', headers: { 'anti-csrftoken-a2z': t2, 'content-type': 'application/json' },
        body: JSON.stringify({ locationType: 'LOCATION_INPUT', zipCode: zip, deviceType: 'web', storeContext: 'generic', pageType: 'Search', actionSource: 'glow' }),
      })).json();
      if (r && (r.isValidAddress === 1 || r.isValidAddress === true)) { doc = await load(clean); used = zip; }
    } catch (e) {}
  }
  const out = [];
  const seen = new Set();
  const grab = (d) => {
    for (const el of cards(d)) {
      const a = el.getAttribute('data-asin');
      if (out.length >= 30 || !/^[A-Z0-9]{10}$/.test(a) || seen.has(a)) continue;
      if (el.classList.contains('AdHolder') || el.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text')) continue;
      seen.add(a);
      const h = el.querySelector('h2');
      const img = el.querySelector('img.s-image');
      out.push({ asin: a, title: ((h && (h.getAttribute('aria-label') || h.textContent)) || '').replace(/\\s+/g, ' ').trim().slice(0, 200), image: img ? img.src : null });
    }
  };
  grab(doc);
  if (out.length < 30) {
    try { const p2 = new URLSearchParams(P); p2.set('page', '2'); grab(await load(location.pathname + '?' + p2.toString())); } catch (e) {}
  }
  const loc = ((doc.getElementById('glow-ingress-line2') || {}).textContent || '').replace(/[\\s\\u200c]+/g, ' ').trim();
  const MK = { 'www.amazon.com': 'ATVPDKIKX0DER en_US', 'www.amazon.co.uk': 'A1F83G8C2ARO7P en_GB', 'www.amazon.de': 'A1PA6795UKMFR9 de_DE',
    'www.amazon.fr': 'A13V1IB3VIYZZH fr_FR', 'www.amazon.it': 'APJ6JRA9NG5V4 it_IT', 'www.amazon.es': 'A1RKKUPIHCS9HS es_ES' }[location.host];
  const suggest = [];
  const ask = async (prefix) => {
    if (!MK) return [];
    try {
      const [mid, lop] = MK.split(' ');
      const r = await fetch('https://completion.' + location.host.slice(4) + '/api/2017/suggestions?limit=11&suggestion-type=KEYWORD&page-type=Search&alias=aps'
        + '&site-variant=desktop&version=3&mid=' + mid + '&lop=' + lop + '&prefix=' + encodeURIComponent(prefix), { credentials: 'include' });
      const list = ((await r.json()).suggestions || []).map(s => String(s.value || '').toLowerCase().trim()).filter(Boolean);
      list.forEach(s => { if (!suggest.includes(s)) suggest.push(s); });
      await new Promise(res => setTimeout(res, 150));
      return list;
    } catch (e) { return []; }
  };
  for (let i = 0; i < kw.length; i++) {
    const list = await ask(kw[i]);
    if (i < 2) for (const s of list.filter(s => s !== kw[i]).slice(0, i ? 4 : 6)) await ask(s);
  }
  const msg = { type: 'b2bsxlj-asins', host: location.host, query: P.get('k') || '', zip: used, location: loc, asins: out, suggest: suggest.slice(0, 200) };
  // 发回 ERP：能直接发给打开它的 ERP 页面就发；浏览器切断了两页之间的联系时跳到 ERP 的接收页（写进 ERP 自己的 localStorage，
  // ERP 页面会自动填上）；不是从 ERP 打开的就复制到剪贴板
  let how = 'copy';
  if (from && window.opener) { try { window.opener.postMessage(msg, from); how = 'opener'; } catch (e) {} }
  if (how === 'copy' && from) how = 'page';
  if (how === 'copy') {
    const t = out.map(x => x.asin).join(', ');
    try { await navigator.clipboard.writeText(t); } catch (e) { prompt('复制这些 ASIN，粘贴到 ERP 的参考 ASIN 框：', t); }
  }
  alert('B2BSXLJ：取到 ' + out.length + ' 个 ASIN' + (used ? '（配送到 ' + (loc || used) + '）' : (zip ? '（配送邮编没改成功，用的是当前地址）' : ''))
    + (kw.length ? '、' + suggest.length + ' 个搜索框联想词' : '')
    + ({ opener: '，已填回 ERP，可以关掉这一页', page: '，马上跳回 ERP 填进去', copy: '，已复制，粘贴到 ERP 的参考 ASIN 框' })[how]);
  if (how === 'page') location.href = from + '/amazon-asins.html#' + encodeURIComponent(JSON.stringify(msg));
  else if (used) location.replace(clean);
})();`;

export const BOOKMARKLET = `javascript:${encodeURIComponent(SRC)}`;
export const BOOKMARKLET_SOURCE = SRC;
