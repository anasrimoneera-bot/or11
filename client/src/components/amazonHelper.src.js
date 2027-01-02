// B2BSXLJ 亚马逊助手：在亚马逊搜索结果页上运行。书签「B2BSXLJ 抓 ASIN」点一下运行；装了 Chrome 扩展「B2BSXLJ 亚马逊助手」时自动运行。
// 书签（amazonBookmarklet.js，?raw 引入）和扩展（服务器 amazonHelperExtension.js 打包）用的都是这一份代码。
// 网址参数（ERP 蓝海关键词面板打开亚马逊时带上）：
//   b2bo = ERP 网址（结果发回这里）；b2bzip = 配送邮编（先把配送地址改到这里）；
//   这一页的搜索词 k = 产品核心词，b2bq = 使用场景词（| 分隔）：核心词取前 20 个自然结果，场景词轮流补到 30 个，每个词都记下搜索结果数；
//   b2bkw = 取搜索框联想词用的主词；b2bkws = 只数这些关键词的搜索结果数；b2bauto = 1 自动模式（扩展），不弹提示框。
// 扩展里运行时先定义 B2B_ORIGIN（下载扩展的 ERP 网址，只处理这个 ERP 打开的自动页面）和 B2B_SEND（把结果交给扩展转给 ERP）。
// 服务器上直接抓亚马逊会被当成机器人拦下来（要过验证码），所以放在你自己的浏览器里做。
(async () => {
  const P = new URLSearchParams(location.search);
  const AUTO = P.get('b2bauto') === '1';
  const from = P.get('b2bo');
  if (typeof B2B_ORIGIN !== 'undefined' && (!AUTO || from !== B2B_ORIGIN)) return;
  if (window.__b2bsxljRunning) return;
  window.__b2bsxljRunning = true;
  const say = (t) => { if (AUTO) document.title = t; else alert(t); };
  const cards = (d) => d.querySelectorAll('div[data-component-type="s-search-result"][data-asin]');
  if (!/^www\.amazon\./.test(location.host) || !cards(document).length) {
    if (!AUTO) alert('请在亚马逊的搜索结果页上点这个书签');
    // 自动模式：亚马逊给了验证码 / 错误页，告诉扩展（错误页扩展会先去首页再回来一次；验证码输完页面会重新加载，接着跑）
    else if (typeof B2B_STATUS === 'function') {
      B2B_STATUS({ state: document.querySelector('form[action*="validateCaptcha"]') ? 'captcha' : 'error', title: document.title.slice(0, 80), url: location.href });
    }
    window.__b2bsxljRunning = false;
    return;
  }
  const zip = P.get('b2bzip');
  const kw = (P.get('b2bkw') || '').split('|').map(s => s.trim().toLowerCase()).filter(Boolean).slice(0, 4);
  const kws = (P.get('b2bkws') || '').split('|').map(s => s.trim()).filter(Boolean).slice(0, 60);
  const here = P.get('k') || '';
  const qs = [here, ...(P.get('b2bq') || '').split('|').map(s => s.trim())]
    .filter((s, i, a) => s && a.findIndex(x => x.toLowerCase() === s.toLowerCase()) === i).slice(0, 4);
  ['b2bzip', 'b2bo', 'b2bkw', 'b2bkws', 'b2bq', 'b2bauto'].forEach(k => P.delete(k));
  const clean = location.pathname + '?' + P.toString();
  const sleep = (ms) => new Promise(res => setTimeout(res, ms));
  const totalOf = (html) => { const m = String(html).match(/"totalResultCount":(\d+)/); return m ? Number(m[1]) : null; };
  const load = async (u) => {
    const html = await (await fetch(u, { credentials: 'include' })).text();
    return { doc: new DOMParser().parseFromString(html, 'text/html'), html };
  };
  // 发回 ERP：扩展里交给扩展；能直接发给打开它的 ERP 页面就发；否则跳到 ERP 的接收页（写进 ERP 自己的 localStorage）
  const back = (msg) => {
    msg.auto = AUTO;
    if (typeof B2B_SEND === 'function') { B2B_SEND(msg); return 'ext'; }
    if (from && window.opener) { try { window.opener.postMessage(msg, from); return 'opener'; } catch (e) {} }
    if (from) { location.href = from + '/amazon-asins.html#' + encodeURIComponent(JSON.stringify(msg)); return 'page'; }
    return 'none';
  };

  // 数结果模式：每个词搜一次，流式读到页面里的 totalResultCount 就停（不下载整页），隔 0.8 秒一个；碰到验证码就停，已数到的照样发回
  if (kws.length && from) {
    const counts = [];
    let blocked = false;
    for (const k of kws) {
      document.title = 'B2BSXLJ 数结果 ' + (counts.length + 1) + '/' + kws.length;
      try {
        const r = await fetch('/s?k=' + encodeURIComponent(k), { credentials: 'include' });
        const rd = r.body.getReader();
        const dec = new TextDecoder();
        let t = '';
        let n = null;
        while (t.length < 4e6) {
          const c = await rd.read();
          if (c.done) break;
          t += dec.decode(c.value, { stream: true });
          n = totalOf(t);
          if (n != null) break;
        }
        rd.cancel().catch(() => {});
        if (n == null && /validateCaptcha/.test(t)) { blocked = true; break; }
        counts.push({ keyword: k, results: n });
      } catch (e) { counts.push({ keyword: k, results: null }); }
      await sleep(800);
    }
    if (!AUTO) alert('B2BSXLJ：数好 ' + counts.length + ' 个词的亚马逊搜索结果数' + (blocked ? '（亚马逊要验证码，停在这里；过一会再点一次书签接着数）' : '') + '，马上填回 ERP');
    back({ type: 'b2bsxlj-counts', host: location.host, counts, blocked });
    return;
  }

  // 1. 配送地址改到 b2bzip（和页面上手动改地址一样），再重新取这一页
  let doc = document;
  let html = document.documentElement.innerHTML;
  let used = '';
  if (zip) {
    document.title = 'B2BSXLJ 改配送地址…';
    try {
      const m = JSON.parse(document.getElementById('nav-global-location-data-modal-action').getAttribute('data-a-modal'));
      const t1 = m.ajaxHeaders['anti-csrftoken-a2z'];
      const mh = await (await fetch(m.url, { headers: { 'anti-csrftoken-a2z': t1 }, credentials: 'include' })).text();
      const t2 = (mh.match(/CSRF_TOKEN\s*:\s*"([^"]+)"/) || [])[1] || t1;
      const r = await (await fetch('/portal-migration/hz/glow/address-change?actionSource=glow', {
        method: 'POST', credentials: 'include', headers: { 'anti-csrftoken-a2z': t2, 'content-type': 'application/json' },
        body: JSON.stringify({ locationType: 'LOCATION_INPUT', zipCode: zip, deviceType: 'web', storeContext: 'generic', pageType: 'Search', actionSource: 'glow' }),
      })).json();
      if (r && (r.isValidAddress === 1 || r.isValidAddress === true)) { ({ doc, html } = await load(clean)); used = zip; }
    } catch (e) {}
  }
  // 2. 每个搜索词的前几十个自然结果（跳过广告）和搜索结果数。核心词（这一页）取前 20 个，再轮流从场景词的结果里补到 30 个
  const grab = (d) => [...cards(d)]
    .filter(el => !el.classList.contains('AdHolder') && !el.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text'))
    .map(el => {
      const h = el.querySelector('h2');
      const img = el.querySelector('img.s-image');
      return { asin: el.getAttribute('data-asin'), title: ((h && (h.getAttribute('aria-label') || h.textContent)) || '').replace(/\s+/g, ' ').trim().slice(0, 200), image: img ? img.src : null };
    })
    .filter(x => /^[A-Z0-9]{10}$/.test(x.asin));
  let first = grab(doc);
  // 改了配送地址后重新取的这一页里没有结果（亚马逊偶尔返回空页）→ 用当前页面上的
  if (!first.length && doc !== document) { first = grab(document); html = document.documentElement.innerHTML; }
  if (first.length && first.length < 30) {
    try { const p2 = new URLSearchParams(P); p2.set('page', '2'); first = first.concat(grab((await load(location.pathname + '?' + p2.toString())).doc)); } catch (e) {}
  }
  const searches = [{ query: here, results: totalOf(html), list: first }];
  for (const q of qs.slice(1)) {
    document.title = 'B2BSXLJ 搜「' + q + '」…';
    await sleep(800);
    try { const r = await load('/s?k=' + encodeURIComponent(q)); searches.push({ query: q, results: totalOf(r.html), list: grab(r.doc) }); } catch (e) { searches.push({ query: q, results: null, list: [] }); }
  }
  const out = [];
  const seen = new Set();
  const take = (x, q) => { if (out.length < 30 && !seen.has(x.asin)) { seen.add(x.asin); out.push({ ...x, query: q }); } };
  first.slice(0, searches.length > 1 ? 20 : 30).forEach(x => take(x, here));
  for (let i = 0; out.length < 30 && i < 48; i++) searches.slice(1).forEach(s => { if (s.list[i]) take(s.list[i], s.query); });
  first.forEach(x => take(x, here));
  if (!out.length) {
    if (!AUTO) alert('B2BSXLJ：这一页没取到自然结果，刷新页面后再点一次书签（ERP 里原来的参考 ASIN 不会被清空）');
    window.__b2bsxljRunning = false;
    return;
  }
  const loc = ((doc.getElementById('glow-ingress-line2') || {}).textContent || '').replace(/[\s\u200c]+/g, ' ').trim();
  // 3. 亚马逊搜索框的联想词（买家真实在搜的）：主词、前两个主词的联想词再联想、第一个主词接 a~z，一共最多 40 次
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
      await sleep(150);
      return list;
    } catch (e) { return []; }
  };
  document.title = 'B2BSXLJ 取搜索框联想词…';
  for (let i = 0; i < kw.length; i++) {
    const list = await ask(kw[i]);
    if (i < 2) for (const s of list.filter(s => s !== kw[i]).slice(0, i ? 4 : 6)) await ask(s);
  }
  if (kw[0]) for (const ch of 'abcdefghijklmnopqrstuvwxyz') await ask(kw[0] + ' ' + ch);
  const msg = {
    type: 'b2bsxlj-asins', host: location.host, query: here, zip: used, location: loc, asins: out, suggest: suggest.slice(0, 300),
    searches: searches.map(s => ({ query: s.query, results: s.results, found: s.list.length })),
  };
  // 4. 发回 ERP；不是从 ERP 打开的就复制到剪贴板
  if (!from) {
    const t = out.map(x => x.asin).join(', ');
    try { await navigator.clipboard.writeText(t); } catch (e) { prompt('复制这些 ASIN，粘贴到 ERP 的参考 ASIN 框：', t); }
  }
  if (!AUTO) {
    alert('B2BSXLJ：取到 ' + out.length + ' 个 ASIN' + (used ? '（配送到 ' + (loc || used) + '）' : (zip ? '（配送邮编没改成功，用的是当前地址）' : ''))
      + (kw.length ? '、' + suggest.length + ' 个搜索框联想词' : '') + (from ? '，马上填回 ERP' : '，已复制，粘贴到 ERP 的参考 ASIN 框'));
  }
  const how = from ? back(msg) : 'copy';
  window.__b2bsxljRunning = false;
  if (!AUTO && how !== 'page' && used) location.replace(clean);
})();

