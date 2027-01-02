import { useEffect, useMemo, useRef, useState } from 'react';
import api from '../api';
import { copyText } from './CopyButton.jsx';
import { BOOKMARKLET } from './amazonBookmarklet.js';

// 蓝海关键词（西柚洞察）：只有 BOSS 和有「关键词研究」权限的管理员看得到（西柚数据只能公司内部用，分销商没有入口）。
// 研究按产品父子组保存，同一组的子体共用；关键词提到某几款才有的尺寸 / 颜色时，只算那几款的词
const TIERS = [
  { key: 'blue', label: '蓝海', cls: 'bg-blue-600 text-white' },
  { key: 'promising', label: '潜力', cls: 'bg-green-600 text-white' },
  { key: 'red', label: '红海', cls: 'bg-red-500 text-white' },
  { key: 'off', label: '不适用', cls: 'bg-gray-200 text-gray-600' },
];
const TIER = Object.fromEntries(TIERS.map(t => [t.key, t]));
const REASON = {
  brand: '品牌词', info: '信息类', asin: '含 ASIN', irrelevant: '不相关', other_product: '别的产品', low_volume: '搜索量太少', no_data: '西柚没有搜索量',
  weak: '分数低', sibling: '属于其他款式', mismatch: '规格对不上', loose: '不够相关',
};
const MISMATCH = { pieces: '件数', seats: '人数', material: '材质', colour: '颜色', place: '室内 / 室外' };
const STEPS = [['asins', '找参考商品'], ['competitors', '反查参考 ASIN 的关键词'], ['related', '以词找词'], ['metrics', '补指标'], ['trends', '查趋势'],
  ['competition', '查头部竞争'], ['saving', '保存']];
const DIFF = { easy: '容易', normal: '一般', difficult: '难', very_difficult: '很难' };
const SEED_FROM = { manual: '手填', competitors: '反查词', amazon: '亚马逊联想词', mixed: '反查词 + 亚马逊联想词', title: '从标题推的' };
const OK_REASONS = ['low_volume', 'no_data', 'weak'];
const CUR = { US: '$', UK: '£', DE: '€', FR: '€', IT: '€', ES: '€' };
const STOP = new Set('a an the for with and or of in on to by at from'.split(' '));
const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
const fmt = (v) => (v == null ? '—' : Number(v).toLocaleString());

// 当前 SKU 看：关键词只属于别的款式（如 queen）就算不适用；relevant = 严格相关（以前的研究没有这个字段，按档位推）
const tierFor = (c, code) => {
  if (c.variants?.length && !c.variants.includes(code)) return { tier: 'off', reason: 'sibling', relevant: false };
  return { tier: c.tier, reason: c.reason, relevant: c.relevant ?? (c.tier !== 'off' || OK_REASONS.includes(c.reason)) };
};

const reasonText = (c) => `${REASON[c.reason] || ''}${c.reason === 'mismatch' && MISMATCH[c.mismatch] ? `（${MISMATCH[c.mismatch]}）` : ''}`;
// 这个词从哪来：反查（几个参考 ASIN 靠它拿流量）/ 亚马逊搜索框联想 / 以词找词
const sourcesOf = (c) => [c.competitor_refs ? `反查 ×${c.competitor_refs}` : '', c.amazon || c.origin === 'amazon' ? '亚马逊联想' : '',
  c.origin === 'related' ? '以词找词' : ''].filter(Boolean).join(' + ');

// 后台搜索词：已采用的词按分数拆成不重复的单词，去掉品牌和介词，最多 249 字节
function searchTerms(keywords, brands) {
  const seen = new Set();
  const out = [];
  const enc = new TextEncoder();
  for (const kw of keywords) {
    for (const w of kw.toLowerCase().split(/\s+/)) {
      if (!w || seen.has(w) || STOP.has(w) || brands.some(b => b.split(' ').includes(w))) continue;
      const next = [...out, w].join(' ');
      if (enc.encode(next).length > 249) return out.join(' ');
      seen.add(w);
      out.push(w);
    }
  }
  return out.join(' ');
}

function Sparkline({ values }) {
  const v = (values || []).filter(x => x != null);
  if (v.length < 2) return null;
  const max = Math.max(...v), min = Math.min(...v);
  const pts = v.map((x, i) => `${(i / (v.length - 1)) * 56 + 2},${16 - ((x - min) / (max - min || 1)) * 13}`).join(' ');
  return (
    <svg width="60" height="18" className="inline-block align-middle ml-1 text-brand" aria-label="近 12 周搜索量">
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

export default function KeywordPanel({ source, country, code }) {
  const [info, setInfo] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [seeds, setSeeds] = useState('');
  const [asins, setAsins] = useState('');
  const [tab, setTab] = useState('relevant');
  const [shown, setShown] = useState(50);
  const [manual, setManual] = useState('');
  const [found, setFound] = useState([]);   // 亚马逊搜到的前 30 个（带标题、主图）
  const [suggest, setSuggest] = useState([]); // 亚马逊搜索框联想词（书签取回来的）
  const [amz, setAmz] = useState(null);     // { zip, location, waiting, oldBookmark }
  const amazonWin = useRef(null);
  const openedAt = useRef(0);               // 点「去亚马逊搜」的时间：只收之后从亚马逊填回来的
  const countWin = useRef(null);
  const countingAt = useRef(0);             // 点「查亚马逊结果数」的时间
  const [counting, setCounting] = useState(null); // { waiting: n } / { saving: n } / { done, missing } / { error }
  const cur = useRef('');
  cur.current = `${source}|${country}|${code}`;
  const load = () => {
    const k = cur.current;
    return api.get('/keywords/product', { params: { source, country, code } })
      .then(r => { if (cur.current === k) setInfo(r.data); })
      .catch(e => { if (cur.current === k) setInfo(e.response?.status === 403 ? { hidden: true } : { error: e.response?.data?.error || '加载失败' }); });
  };
  useEffect(() => {
    setInfo(null); setErr(''); setTab('relevant'); setShown(50); setSeeds(''); setAsins(''); setFound([]); setSuggest([]); setAmz(null); setCounting(null);
    openedAt.current = 0;
    amazonWin.current = null;
    countingAt.current = 0;
    countWin.current = null;
    load();
    // eslint-disable-next-line
  }, [source, country, code]);
  // 参考 ASIN、亚马逊联想词默认用上次研究时从亚马逊取到的；种子词不填就用反查词 / 联想词
  useEffect(() => {
    if (info?.result?.params?.asins?.length) setAsins(a => a || info.result.params.asins.join(', '));
    if (info?.result?.params?.suggest?.length) setSuggest(s => (s.length ? s : info.result.params.suggest));
  }, [info]);
  // 亚马逊页面上点书签后发回来的前 30 个 ASIN：只认我们打开的那个亚马逊页面
  // 两条路：打开的亚马逊页面直接发消息过来；或者书签跳到 ERP 接收页（public/amazon-asins.html）写 localStorage。
  // 只认这个面板刚点「去亚马逊搜」打开的那个站点、30 分钟内的
  const host = info?.amazon?.host;
  const query = info?.amazon?.query;
  useEffect(() => {
    if (!host) return undefined;
    const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    // 必须是这个产品的标题在这个站点搜出来的（不会把别的产品的搜索结果填进来）
    const apply = (d) => {
      if (d?.type !== 'b2bsxlj-asins' || d.host !== host || norm(d.query) !== norm(query)) return false;
      const list = (Array.isArray(d.asins) ? d.asins : []).filter(x => /^[A-Z0-9]{10}$/.test(x?.asin || '')).slice(0, 30).map(x => ({
        asin: x.asin, title: String(x.title || '').slice(0, 200), image: /^https:\/\/m\.media-amazon\.com\//.test(x.image || '') ? x.image : null,
      }));
      // 一个 ASIN 都没取到就不动原来的参考 ASIN（不然框被清空，研究就只能退回西柚商品库）
      if (!list.length) { setAmz(a => ({ ...(a || {}), waiting: false, empty: true })); return true; }
      setFound(list);
      setAsins(list.map(x => x.asin).join(', '));
      // 旧版书签不取联想词（没有 suggest 字段）：提示重新拖一次
      setSuggest((Array.isArray(d.suggest) ? d.suggest : []).map(x => String(x || '').toLowerCase().trim().slice(0, 80)).filter(Boolean).slice(0, 300));
      setAmz({ zip: String(d.zip || '').slice(0, 12), location: String(d.location || '').slice(0, 80), oldBookmark: !Array.isArray(d.suggest) });
      return true;
    };
    // 书签数回来的各关键词亚马逊搜索结果数：存到服务器（按站点 + 关键词，所有产品共用），再刷新面板
    const applyCounts = (d) => {
      if (d?.type !== 'b2bsxlj-counts' || d.host !== host || !countingAt.current) return false;
      const counts = (Array.isArray(d.counts) ? d.counts : []).slice(0, 100)
        .map(c => ({ keyword: String(c?.keyword || '').slice(0, 120), results: Number.isInteger(c?.results) && c.results >= 0 ? c.results : null }))
        .filter(c => c.keyword);
      countingAt.current = 0;
      setCounting({ saving: counts.length });
      api.put('/keywords/amazon-counts', { source, country, code, counts })
        .then(() => load())
        .then(() => setCounting({ done: counts.length, missing: counts.filter(c => c.results == null).length }))
        .catch(e => setCounting({ error: e.response?.data?.error || '保存失败' }));
      return true;
    };
    const onMsg = (e) => {
      if (e.origin !== `https://${host}`) return;
      if (e.data?.type === 'b2bsxlj-counts') { if (!countWin.current || e.source === countWin.current) applyCounts(e.data); return; }
      if (!amazonWin.current || e.source === amazonWin.current) apply(e.data);
    };
    const fromStorage = () => {
      for (const [key, at, fn] of [['b2bsxlj-asins', openedAt.current, apply], ['b2bsxlj-counts', countingAt.current, applyCounts]]) {
        let d = null;
        try { d = JSON.parse(localStorage.getItem(key) || 'null'); } catch { d = null; }
        if (d && d.at >= at && Date.now() - d.at < 30 * 60000 && fn(d)) localStorage.removeItem(key);
      }
    };
    const onStorage = (e) => { if (['b2bsxlj-asins', 'b2bsxlj-counts'].includes(e.key) && e.newValue) fromStorage(); };
    window.addEventListener('message', onMsg);
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', fromStorage);
    return () => {
      window.removeEventListener('message', onMsg);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', fromStorage);
    };
    // eslint-disable-next-line
  }, [host, query, source, country, code]);
  // 研究中每 3 秒刷新一次
  const running = ['queued', 'running'].includes(info?.run?.status);
  useEffect(() => {
    if (!running) return;
    const t = setTimeout(load, 3000);
    return () => clearTimeout(t);
    // eslint-disable-next-line
  }, [info]);
  const cands = useMemo(() => (info?.result?.candidates || []).map(c => ({ ...c, ...tierFor(c, code) })), [info, code]);
  const lib = useMemo(() => new Map((info?.library || []).map(l => [l.keyword, l])), [info]);
  // 蓝海 / 潜力 / 红海只算严格相关的；「相关词」= 全部严格相关的（搜索量少的也在），「不相关」= 其余的（默认不显示）
  const counts = useMemo(() => ({
    ...Object.fromEntries(TIERS.map(t => [t.key, cands.filter(c => c.relevant && c.tier === t.key).length])),
    relevant: cands.filter(c => c.relevant).length, off: cands.filter(c => !c.relevant).length,
  }), [cands]);
  const rows = useMemo(() => {
    if (tab === 'adopted') return cands.filter(c => lib.get(c.keyword)?.status === 'adopted');
    if (tab === 'off') return cands.filter(c => !c.relevant);
    if (tab === 'relevant') return cands.filter(c => c.relevant).sort((a, b) => (b.volume ?? -1) - (a.volume ?? -1) || b.score - a.score);
    return cands.filter(c => c.relevant && c.tier === tab);
  }, [cands, lib, tab]);

  if (!info || info.hidden) return null;
  if (info.error) return <div className="bg-white rounded-xl shadow p-4 text-sm text-red-600">蓝海关键词：{info.error}</div>;

  const r = info.run;
  const sym = CUR[info.site] || '$';
  const adopted = (info.library || []).filter(l => l.status === 'adopted');
  const brands = info.result?.params?.brands || [];
  const funnel = info.result?.params?.funnel;
  const scoreOf = (k) => cands.find(c => c.keyword === k)?.score || 0;

  const asinCount = asins.split(/[,，\s]+/).filter(a => /^[A-Z0-9]{10}$/i.test(a)).length;
  // 框里没有时服务器沿用这一组上次研究的参考 ASIN
  const lastAsins = info.result?.params?.asins?.length || 0;
  const est = asinCount || lastAsins ? info.estimate : info.estimate_without_asins;
  // 用产品页上的完整标题去亚马逊搜，每次随机挑一个这个国家的配送邮编；在打开的页面上点书签取前 30 个
  const openAmazon = () => {
    const a = info.amazon;
    const zip = a.zips[Math.floor(Math.random() * a.zips.length)];
    const url = `https://${a.host}/s?k=${encodeURIComponent(a.query)}&b2bzip=${encodeURIComponent(zip)}&b2bo=${encodeURIComponent(window.location.origin)}`
      + `&b2bkw=${encodeURIComponent((a.prefixes || []).join('|'))}`;
    openedAt.current = Date.now();
    amazonWin.current = window.open(url, '_blank');
    setAmz({ zip, waiting: true });
  };
  // 数亚马逊搜索结果数：相关词按搜索量排，还没数过或数过超过 7 天的前 50 个；在打开的亚马逊页面上点书签，逐个搜、读结果数
  const toCount = cands.filter(c => c.relevant && (!c.amazon_checked_at || Date.now() - new Date(c.amazon_checked_at).getTime() > 7 * 86400000))
    .sort((a, b) => (b.volume ?? -1) - (a.volume ?? -1)).slice(0, 50).map(c => c.keyword);
  const openCount = () => {
    const url = `https://${info.amazon.host}/s?k=${encodeURIComponent(toCount[0])}&b2bkws=${encodeURIComponent(toCount.join('|'))}`
      + `&b2bo=${encodeURIComponent(window.location.origin)}`;
    countingAt.current = Date.now();
    countWin.current = window.open(url, '_blank');
    setCounting({ waiting: toCount.length });
  };
  const amazonUrl = (k) => (info.amazon ? `https://${info.amazon.host}/s?k=${encodeURIComponent(k)}` : null);
  const removeFound = (asin) => {
    const next = found.filter(x => x.asin !== asin);
    setFound(next);
    setAsins(asins.split(/[,，\s]+/).filter(a => a && a.toUpperCase() !== asin).join(', '));
  };

  const run = async () => {
    const left = info.week.budget - info.week.used;
    const noAsins = asinCount || lastAsins ? '' : '\n\n还没有参考 ASIN：会改用西柚商品库按标题里的词找，常常找不到。建议先「去亚马逊搜」。';
    const using = `\n\n这次用：参考 ASIN ${asinCount || `${lastAsins}（沿用上次研究的）`} 个、亚马逊搜索框联想词 ${suggest.length} 个`
      + `${suggest.length ? '' : '（没有：点「去亚马逊搜」后在亚马逊页面点新版书签会一起取）'}。`;
    if (!window.confirm(`用西柚洞察研究这个产品的关键词，大约花 ${est} 额度（本周预算还剩 ${left}）。确定吗？${using}${noAsins}`)) return;
    setBusy(true);
    setErr('');
    try {
      await api.post('/keywords/run', { source, country, code, seeds: seeds.split(/[,，\n]/).map(s => s.trim()).filter(Boolean), asins, suggest });
      setTab('relevant');
      await load();
    } catch (e) {
      setErr(e.response?.data?.error || '开始研究失败');
    } finally {
      setBusy(false);
    }
  };
  const setLib = async (keyword, status, isManual = false) => {
    try {
      const { data } = await api.put('/keywords/library', { source, country, code, keyword, status, manual: isManual });
      setInfo(i => ({ ...i, library: data.library }));
    } catch (e) {
      alert(e.response?.data?.error || '保存失败');
    }
  };
  const addManual = async () => {
    if (!manual.trim()) return;
    await setLib(manual.trim(), 'adopted', true);
    setManual('');
  };
  const copyTerms = async () => {
    const text = searchTerms([...adopted].sort((a, b) => scoreOf(b.keyword) - scoreOf(a.keyword)).map(a => a.keyword), brands);
    if (await copyText(text)) alert(`已复制后台搜索词（${new TextEncoder().encode(text).length} / 249 字节）：\n\n${text}`);
  };
  const exportCsv = () => {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['关键词', '中文', '档位', '原因', '蓝海分', '周搜索量', '亚马逊结果数', '相关度', '竞争难度', '头部3个ASIN点击份额', '点击转化率', 'CPC', '来源', '关键词库', '亚马逊搜索链接'];
    const libLabel = (k) => ({ adopted: '已采用', ignored: '已忽略' }[lib.get(k)?.status] || '');
    const lines = cands.map(c => [c.keyword, c.zh, c.relevant ? (c.tier === 'off' ? '相关' : TIER[c.tier]?.label) : '不相关', reasonText(c), c.score, c.volume,
      c.amazon_results, c.relevance, DIFF[c.difficulty_tier] || c.difficulty, pct(c.top3_click), pct(c.cvr), c.cpc, sourcesOf(c), libLabel(c.keyword),
      amazonUrl(c.keyword) || '']);
    const blob = new Blob([`\uFEFF${[head, ...lines].map(l => l.map(esc).join(',')).join('\n')}`], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `蓝海关键词-${code}-${info.site}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="bg-white rounded-xl shadow p-4 md:p-6 space-y-3">
      <div className="flex items-center gap-3 flex-wrap">
        <h2 className="font-semibold">🔑 蓝海关键词</h2>
        <span className="text-xs text-gray-500">
          西柚洞察 · {info.site || '不支持的站点'}{info.product.variants > 1 ? ` · 同组 ${info.product.variants} 款共用` : ''} · 只有 BOSS 和有权限的管理员看得到
        </span>
        {info.result && (
          <span className="text-xs text-gray-400 ml-auto">
            研究于 {new Date(info.result.finished_at).toLocaleString()} · 花了 {info.result.credits_used} 额度
          </span>
        )}
      </div>
      {!info.site && <div className="text-sm text-gray-500">西柚洞察没有这个站点的数据（只有美国、英国、德国、法国、意大利、西班牙）</div>}
      {info.site && !info.configured && <div className="text-sm text-gray-500">还没配置西柚洞察 MCP Token（系统设置 → 西柚洞察）</div>}
      {info.site && info.configured && (
        <div className="bg-gray-50 rounded-lg p-3 space-y-2 text-sm">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs text-gray-600">参考 ASIN（{asinCount} 个；亚马逊上用完整标题搜到的前 30 个自然结果）</span>
              {info.amazon && (
                <button type="button" className="btn btn-secondary text-xs py-1 px-2" onClick={openAmazon}
                  title={`用完整标题在 ${info.amazon.host} 搜索，随机挑一个${info.country}的配送邮编`}>🔎 去亚马逊搜</button>
              )}
              {info.amazon && (
                <a ref={el => { if (el) el.setAttribute('href', BOOKMARKLET); }} draggable
                  onClick={e => { e.preventDefault(); alert('第一次用：把这个按钮拖到浏览器的书签栏，然后在亚马逊搜索结果页上点书签'); }}
                  className="text-xs rounded border border-dashed border-brand text-brand px-2 py-0.5 cursor-move"
                  title="拖到浏览器书签栏（只要一次）">📌 B2BSXLJ 抓 ASIN</a>
              )}
              {info.amazon && <span className="text-[11px] text-gray-400">第一次用先把 📌 拖到书签栏</span>}
            </div>
            {amz?.empty && (
              <div className="text-xs text-amber-700">书签这次没取到 ASIN（亚马逊页面可能没加载完），原来的参考 ASIN 没动；刷新亚马逊页面后再点一次书签</div>
            )}
            {amz?.waiting && !found.length && (
              <div className="text-xs text-brand">
                已打开 {info.amazon.host}（配送邮编 {amz.zip}）：在那个页面上点书签「B2BSXLJ 抓 ASIN」，会自动改配送地址、取前 30 个填回这里
              </div>
            )}
            {found.length > 0 && (
              <div className="space-y-1">
                <div className="text-xs text-gray-500">
                  亚马逊{amz?.location ? ` · 配送到 ${amz.location}` : amz?.zip ? ` · 邮编 ${amz.zip}` : ''} · 取到 {found.length} 个（不像的可以点 × 去掉）
                </div>
                <div className="flex gap-1.5 overflow-x-auto pb-1">
                  {found.map((x, i) => (
                    <div key={x.asin} className="relative w-16 shrink-0" title={`${i + 1}. ${x.title}`}>
                      <div className="w-16 h-16 bg-white rounded border overflow-hidden flex items-center justify-center">
                        {x.image ? <img src={x.image} alt="" loading="lazy" className="w-full h-full object-contain" /> : <span className="text-gray-300 text-xs">{i + 1}</span>}
                      </div>
                      <div className="text-[10px] font-mono text-gray-500 truncate">{x.asin}</div>
                      <button type="button" onClick={() => removeFound(x.asin)} aria-label="去掉"
                        className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-gray-700/70 text-white text-[10px] leading-4">×</button>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {(suggest.length > 0 || amz?.oldBookmark) && (
              <div className="text-xs text-gray-500" title={suggest.join('\n')}>
                {suggest.length > 0 && `亚马逊搜索框联想词 ${suggest.length} 个（${suggest.slice(0, 3).join('、')}…），研究时和反查词一起筛`}
                {amz?.oldBookmark && (
                  <span className="text-amber-700">书签是旧版的，没取搜索框联想词：把上面的 📌 重新拖到书签栏（替换旧的），在亚马逊页面再点一次</span>
                )}
              </div>
            )}
            <input className="field font-mono text-xs" value={asins} onChange={e => { setAsins(e.target.value); setFound([]); }}
              placeholder="点「去亚马逊搜」后在亚马逊页面点书签自动填；也可以手动粘贴 B0XXXXXXXX, …" />
          </div>
          <label className="block">
            <span className="text-xs text-gray-600">种子词（选填，逗号分隔，最多 3 个；不填就用参考 ASIN 流量最大的词）</span>
            <input className="field mt-1" value={seeds} onChange={e => setSeeds(e.target.value)} placeholder="不填自动选" />
          </label>
          <div className="flex items-center gap-3 flex-wrap">
            <button className="btn btn-primary text-sm" disabled={busy || running} onClick={run}>
              {running ? '研究中…' : busy ? '提交中…' : info.result ? '🔄 重新研究' : '🔍 开始研究'}
            </button>
            <span className="text-xs text-gray-500">大约 {est} 额度 · 本周已用 {info.week.used} / 预算 {info.week.budget}</span>
          </div>
          {running && (
            <div className="text-xs text-brand">
              ⏳ {r.status === 'queued' ? '排队中…' : `正在${STEPS.find(s => s[0] === r.step)?.[1] || '研究'}…`}已花 {r.credits_used} 额度，可以先离开，结果会自动保存
            </div>
          )}
          {r?.status === 'failed' && <div className="text-xs text-red-600">上次研究失败：{r.error}</div>}
          {err && <div className="text-xs text-red-600">{err}</div>}
        </div>
      )}
      {info.result && (
        <>
          <div className="flex items-center gap-2 flex-wrap text-sm">
            {[{ key: 'relevant', label: '相关词' }, ...TIERS.filter(t => t.key !== 'off'), { key: 'adopted', label: '已采用' }].map(t => (
              <button key={t.key} type="button" onClick={() => { setTab(t.key); setShown(50); }}
                className={`px-3 py-1 rounded-full border ${tab === t.key ? 'border-brand bg-brand-50 text-brand font-medium' : 'border-gray-200 text-gray-600 hover:border-gray-400'}`}>
                {t.label} {t.key === 'adopted' ? adopted.length : counts[t.key]}
              </button>
            ))}
            {counts.off > 0 && (
              <button type="button" onClick={() => { setTab(tab === 'off' ? 'relevant' : 'off'); setShown(50); }}
                className={`text-xs underline ${tab === 'off' ? 'text-brand font-medium' : 'text-gray-400 hover:text-gray-600'}`}>
                {tab === 'off' ? '收起不相关的' : `不相关的 ${counts.off} 个（看为什么去掉）`}
              </button>
            )}
            {info.amazon && toCount.length > 0 && (
              <button type="button" className="btn btn-secondary text-xs py-1 px-2 ml-auto" onClick={openCount}
                title="在亚马逊逐个搜这些相关词、读搜索结果数（在打开的亚马逊页面上点书签）">🔢 查亚马逊结果数（{toCount.length} 个）</button>
            )}
          </div>
          {counting && (
            <div className={`text-xs ${counting.error ? 'text-red-600' : 'text-brand'}`}>
              {counting.waiting && `已打开 ${info.amazon.host}：在那个页面上点书签「B2BSXLJ 抓 ASIN」，会逐个搜这 ${counting.waiting} 个词、数结果（大约 ${Math.ceil(counting.waiting * 2.2)} 秒）；点了没反应就是书签旧了，把 📌 重新拖到书签栏`}
              {counting.saving && `正在保存 ${counting.saving} 个词的亚马逊结果数…`}
              {counting.done != null && `已更新 ${counting.done} 个词的亚马逊结果数${counting.missing ? `（${counting.missing} 个没读到）` : ''}`}
              {counting.error && `保存亚马逊结果数失败：${counting.error}`}
            </div>
          )}
          {funnel && (
            <div className="text-xs text-gray-600 bg-gray-50 rounded px-2 py-1">
              反查 {funnel.asins} 个参考 ASIN
              {info.result.params?.ref_source === 'xydc' && (
                <span className="text-amber-700">（这次没带亚马逊搜到的参考 ASIN，只用了西柚商品库按标题找到的；先点「去亚马逊搜」、在亚马逊页面点书签，再重新研究）</span>
              )}
              ：{funnel.asins_with_data} 个在西柚有词，共 {funnel.reverse} 个词
              {funnel.parent_checked ? `（子体没词，又按父体查了 ${funnel.parent_checked} 个，找到 ${funnel.parent} 个）` : ''}
              {' · '}亚马逊联想词 {funnel.amazon} 个 · 以词找词 {funnel.related} 个
              {funnel.seeds2?.length ? ` · 长尾第二轮（用 ${funnel.seeds2.join(' / ')} 再找）${funnel.longtail} 个` : ''}
              {' '}→ 合并 {funnel.total} 个，去掉不相关的，严格相关 {funnel.relevant} 个
            </div>
          )}
          <div>
            <span className="text-xs text-gray-400">
              种子词：{(info.result.params?.seeds || []).join(' / ')}
              {SEED_FROM[info.result.params?.seed_from] ? `（${SEED_FROM[info.result.params.seed_from]}）` : ''}
              {' · '}参考 ASIN {(info.result.params?.refs || []).length} 个{info.result.params?.ref_source === 'amazon' ? '（亚马逊搜索）' : info.result.params?.ref_source ? '（西柚商品库）' : ''}
              {info.result.params?.reused?.asins && '（沿用上次研究的）'}
              {info.result.params?.period === 'months12' && ' · 西柚近 7 天数据太少，按近 12 个月（搜索量是这段时间的周平均）'}
              {info.result.params?.relevance_by === 'words' && ' · 相关度按词判断（西柚给不出）'}
            </span>
          </div>
          {!counts.relevant && (
            <div className="text-sm text-amber-700 bg-amber-50 rounded-lg p-3">
              这次没有严格相关的关键词。
              {funnel && !funnel.asins_with_data ? `西柚对这 ${funnel.asins} 个参考 ASIN 都没有反查数据（新上架的商品常见）。` : ''}
              {!funnel?.amazon
                ? '先点「🔎 去亚马逊搜」，在亚马逊页面点书签（新版书签会同时取搜索框联想词），再重新研究。'
                : '可以手填一个种子词再重新研究。'}
            </div>
          )}
          <div className="overflow-x-auto border rounded-lg">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 text-xs text-gray-500">
                <tr>
                  <th className="px-2 py-2 text-left">关键词</th>
                  <th className="px-2 py-2 text-right">周搜索量 · 12 周</th>
                  <th className="px-2 py-2 text-right" title="亚马逊前台搜这个词的结果数（点「查亚马逊结果数」用书签数），越少竞争越小">亚马逊结果数</th>
                  <th className="px-2 py-2 text-right" title="西柚按参考 ASIN 算的相关度，0–100">相关度</th>
                  <th className="px-2 py-2 text-left">竞争难度</th>
                  <th className="px-2 py-2 text-right" title="点击量前 3 的 ASIN 拿走的点击份额，越低越分散">头部 3 份额</th>
                  <th className="px-2 py-2 text-right">转化率</th>
                  <th className="px-2 py-2 text-right">CPC</th>
                  <th className="px-2 py-2 text-right">蓝海分</th>
                  <th className="px-2 py-2 text-left">档位</th>
                  <th className="px-2 py-2 text-left">关键词库</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.slice(0, shown).map(c => {
                  const st = lib.get(c.keyword)?.status;
                  return (
                    <tr key={c.keyword} className={st === 'ignored' ? 'opacity-50' : ''}>
                      <td className="px-2 py-1.5">
                        <div className="font-medium text-gray-900">
                          {amazonUrl(c.keyword) ? (
                            <a href={amazonUrl(c.keyword)} target="_blank" rel="noopener noreferrer" className="hover:text-brand hover:underline"
                              title={`在 ${info.amazon.host} 搜「${c.keyword}」`}>{c.keyword}<span className="text-gray-300 ml-1">↗</span></a>
                          ) : c.keyword}
                        </div>
                        <div className="text-xs text-gray-400">
                          {[c.zh, sourcesOf(c)].filter(Boolean).join(' · ')}
                          {c.competition?.weak_share != null ? ` · 前 10 名里评论少于 300 的 ${pct(c.competition.weak_share)}` : ''}
                        </div>
                      </td>
                      <td className="px-2 py-1.5 text-right whitespace-nowrap">{fmt(c.volume)}<Sparkline values={c.trend} /></td>
                      <td className="px-2 py-1.5 text-right whitespace-nowrap"
                        title={c.amazon_checked_at ? `${new Date(c.amazon_checked_at).toLocaleDateString()} 数的` : '还没数过'}>
                        {c.amazon_checked_at ? (c.amazon_results == null ? '?' : fmt(c.amazon_results)) : '—'}
                      </td>
                      <td className="px-2 py-1.5 text-right">{c.relevance ?? '—'}</td>
                      <td className="px-2 py-1.5 whitespace-nowrap">{DIFF[c.difficulty_tier] || '—'}{c.difficulty != null ? ` ${c.difficulty}` : ''}</td>
                      <td className="px-2 py-1.5 text-right">{pct(c.top3_click)}</td>
                      <td className="px-2 py-1.5 text-right">{pct(c.cvr)}</td>
                      <td className="px-2 py-1.5 text-right whitespace-nowrap">{c.cpc != null ? `${sym}${c.cpc.toFixed(2)}` : '—'}</td>
                      <td className="px-2 py-1.5 text-right font-semibold">{c.score}</td>
                      <td className="px-2 py-1.5 whitespace-nowrap">
                        {!(c.relevant && c.tier === 'off') && <span className={`text-xs rounded px-1.5 py-0.5 ${TIER[c.tier]?.cls || ''}`}>{TIER[c.tier]?.label}</span>}
                        {c.reason && (
                          <span className="text-xs text-gray-400 ml-1" title={c.reason === 'sibling' ? `适合：${c.variants.join('、')}` : ''}>
                            {reasonText(c)}{c.reason === 'sibling' ? ` ${c.variants[0]}${c.variants.length > 1 ? ' 等' : ''}` : ''}
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-1.5 whitespace-nowrap text-xs">
                        <button className={`mr-2 ${st === 'adopted' ? 'text-green-700 font-semibold' : 'text-brand hover:underline'}`}
                          onClick={() => setLib(c.keyword, st === 'adopted' ? null : 'adopted')}>{st === 'adopted' ? '✓ 已采用' : '采用'}</button>
                        <button className="text-gray-400 hover:text-gray-700" onClick={() => setLib(c.keyword, st === 'ignored' ? null : 'ignored')}>
                          {st === 'ignored' ? '取消忽略' : '忽略'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {!rows.length && <tr><td colSpan={11} className="px-2 py-6 text-center text-gray-400">这一档没有关键词</td></tr>}
              </tbody>
            </table>
          </div>
          {rows.length > shown && (
            <button className="text-sm text-brand hover:underline" onClick={() => setShown(n => n + 100)}>再显示 {Math.min(100, rows.length - shown)} 个（共 {rows.length}）</button>
          )}
        </>
      )}

      {(info.result || adopted.length > 0) && (
        <div className="border-t pt-3 space-y-2">
          <div className="flex items-center gap-2 flex-wrap text-sm">
            <span className="font-medium">已采用 {adopted.length} 个</span>
            <span className="text-xs text-gray-400">同组所有款式共用，重新研究也保留</span>
            <span className="ml-auto flex gap-2">
              <button className="btn btn-ghost border text-xs py-1 px-2" disabled={!adopted.length} onClick={copyTerms}
                title="已采用的词拆成不重复的单词，去掉品牌和介词，按亚马逊后台搜索词 249 字节截断">📋 复制为后台搜索词</button>
              <button className="btn btn-ghost border text-xs py-1 px-2" disabled={!cands.length} onClick={exportCsv}>⬇ 导出 CSV</button>
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {adopted.map(a => (
              <span key={a.keyword} className="text-xs bg-green-50 text-green-800 rounded-full pl-2 pr-1 py-0.5">
                {a.keyword}{a.manual ? <span className="text-green-600/70">（手动）</span> : ''}
                <button className="ml-1 text-green-700/60 hover:text-red-600" title="取消采用" onClick={() => setLib(a.keyword, null)}>×</button>
              </span>
            ))}
          </div>
          <div className="flex gap-2">
            <input className="field text-sm flex-1" value={manual} onChange={e => setManual(e.target.value)} placeholder="手动加一个关键词…"
              onKeyDown={e => e.key === 'Enter' && addManual()} />
            <button className="btn btn-ghost border text-sm" onClick={addManual}>加入</button>
          </div>
        </div>
      )}
    </div>
  );
}
