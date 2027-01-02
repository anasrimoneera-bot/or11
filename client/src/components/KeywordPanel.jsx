import { useEffect, useMemo, useRef, useState } from 'react';
import api from '../api';
import { copyText } from './CopyButton.jsx';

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
  brand: '品牌词', info: '信息类', asin: '含 ASIN', irrelevant: '不相关', other_product: '别的产品', low_volume: '搜索量太少',
  weak: '分数低', sibling: '属于其他款式',
};
const STEPS = [['asins', '找参考商品'], ['competitors', '看竞品流量词'], ['related', '以词找词'], ['metrics', '补指标'], ['trends', '查趋势'],
  ['competition', '查头部竞争'], ['saving', '保存']];
const DIFF = { easy: '容易', normal: '一般', difficult: '难', very_difficult: '很难' };
const CUR = { US: '$', UK: '£', DE: '€', FR: '€', IT: '€', ES: '€' };
const STOP = new Set('a an the for with and or of in on to by at from'.split(' '));
const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
const fmt = (v) => (v == null ? '—' : Number(v).toLocaleString());

// 当前 SKU 看：关键词只属于别的款式（如 queen）就算不适用
const tierFor = (c, code) => (c.variants?.length && !c.variants.includes(code) ? { tier: 'off', reason: 'sibling' } : { tier: c.tier, reason: c.reason });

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
  const [tab, setTab] = useState('blue');
  const [shown, setShown] = useState(50);
  const [manual, setManual] = useState('');
  const cur = useRef('');
  cur.current = `${source}|${country}|${code}`;
  const load = () => {
    const k = cur.current;
    return api.get('/keywords/product', { params: { source, country, code } })
      .then(r => { if (cur.current === k) setInfo(r.data); })
      .catch(e => { if (cur.current === k) setInfo(e.response?.status === 403 ? { hidden: true } : { error: e.response?.data?.error || '加载失败' }); });
  };
  useEffect(() => { setInfo(null); setErr(''); setTab('blue'); setShown(50); load(); /* eslint-disable-next-line */ }, [source, country, code]);
  useEffect(() => {
    if (!info?.suggestion) return;
    setSeeds(s => s || info.result?.params?.seeds?.join(', ') || info.suggestion.seeds.join(', '));
    setAsins(a => a || info.suggestion.own_asins.join(', '));
  }, [info]);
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
  const counts = useMemo(() => Object.fromEntries(TIERS.map(t => [t.key, cands.filter(c => c.tier === t.key).length])), [cands]);
  const rows = useMemo(() => cands.filter(c => (tab === 'adopted' ? lib.get(c.keyword)?.status === 'adopted' : c.tier === tab)), [cands, lib, tab]);

  if (!info || info.hidden) return null;
  if (info.error) return <div className="bg-white rounded-xl shadow p-4 text-sm text-red-600">蓝海关键词：{info.error}</div>;

  const r = info.run;
  const sym = CUR[info.site] || '$';
  const adopted = (info.library || []).filter(l => l.status === 'adopted');
  const brands = info.result?.params?.brands || [];
  const scoreOf = (k) => cands.find(c => c.keyword === k)?.score || 0;

  const run = async () => {
    const left = info.week.budget - info.week.used;
    if (!window.confirm(`用西柚洞察研究这个产品的关键词，大约花 ${info.estimate} 额度（本周预算还剩 ${left}）。确定吗？`)) return;
    setBusy(true);
    setErr('');
    try {
      await api.post('/keywords/run', { source, country, code, seeds: seeds.split(/[,，\n]/).map(s => s.trim()).filter(Boolean), asins });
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
    const head = ['关键词', '中文', '档位', '原因', '蓝海分', '周搜索量', '相关度', '竞争难度', '头部3个ASIN点击份额', '点击转化率', 'CPC', '来源', '关键词库'];
    const libLabel = (k) => ({ adopted: '已采用', ignored: '已忽略' }[lib.get(k)?.status] || '');
    const lines = cands.map(c => [c.keyword, c.zh, TIER[c.tier]?.label, REASON[c.reason] || '', c.score, c.volume, c.relevance,
      DIFF[c.difficulty_tier] || c.difficulty, pct(c.top3_click), pct(c.cvr), c.cpc, c.origin === 'competitor' ? '竞品流量词' : '以词找词', libLabel(c.keyword)]);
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
          <div className="grid md:grid-cols-2 gap-2">
            <label className="block">
              <span className="text-xs text-gray-600">种子词（逗号分隔，最多 3 个；不填就从标题里取）</span>
              <input className="field mt-1" value={seeds} onChange={e => setSeeds(e.target.value)} placeholder="例：memory foam mattress" />
            </label>
            <label className="block">
              <span className="text-xs text-gray-600">参考 ASIN（选填；会自动加上同类畅销品）</span>
              <input className="field mt-1 font-mono" value={asins} onChange={e => setAsins(e.target.value)} placeholder="B0XXXXXXXX, …" />
            </label>
          </div>
          <div className="flex items-center gap-3 flex-wrap">
            <button className="btn btn-primary text-sm" disabled={busy || running} onClick={run}>
              {running ? '研究中…' : busy ? '提交中…' : info.result ? '🔄 重新研究' : '🔍 开始研究'}
            </button>
            <span className="text-xs text-gray-500">大约 {info.estimate} 额度 · 本周已用 {info.week.used} / 预算 {info.week.budget}</span>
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
            {[...TIERS, { key: 'adopted', label: '已采用' }].map(t => (
              <button key={t.key} type="button" onClick={() => { setTab(t.key); setShown(50); }}
                className={`px-3 py-1 rounded-full border ${tab === t.key ? 'border-brand bg-brand-50 text-brand font-medium' : 'border-gray-200 text-gray-600 hover:border-gray-400'}`}>
                {t.label} {t.key === 'adopted' ? adopted.length : counts[t.key]}
              </button>
            ))}
            <span className="text-xs text-gray-400">
              种子词：{(info.result.params?.seeds || []).join(' / ')} · 参考 ASIN {(info.result.params?.refs || []).length} 个
            </span>
          </div>
          <div className="overflow-x-auto border rounded-lg">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 text-xs text-gray-500">
                <tr>
                  <th className="px-2 py-2 text-left">关键词</th>
                  <th className="px-2 py-2 text-right">周搜索量 · 12 周</th>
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
                        <div className="font-medium text-gray-900">{c.keyword}</div>
                        <div className="text-xs text-gray-400">
                          {c.zh || ''}{c.origin === 'competitor' ? ` · 竞品流量词${c.competitor_refs > 1 ? ` ×${c.competitor_refs}` : ''}` : ''}
                          {c.competition?.weak_share != null ? ` · 前 10 名里评论少于 300 的 ${pct(c.competition.weak_share)}` : ''}
                        </div>
                      </td>
                      <td className="px-2 py-1.5 text-right whitespace-nowrap">{fmt(c.volume)}<Sparkline values={c.trend} /></td>
                      <td className="px-2 py-1.5 text-right">{c.relevance ?? '—'}</td>
                      <td className="px-2 py-1.5 whitespace-nowrap">{DIFF[c.difficulty_tier] || '—'}{c.difficulty != null ? ` ${c.difficulty}` : ''}</td>
                      <td className="px-2 py-1.5 text-right">{pct(c.top3_click)}</td>
                      <td className="px-2 py-1.5 text-right">{pct(c.cvr)}</td>
                      <td className="px-2 py-1.5 text-right whitespace-nowrap">{c.cpc != null ? `${sym}${c.cpc.toFixed(2)}` : '—'}</td>
                      <td className="px-2 py-1.5 text-right font-semibold">{c.score}</td>
                      <td className="px-2 py-1.5 whitespace-nowrap">
                        <span className={`text-xs rounded px-1.5 py-0.5 ${TIER[c.tier]?.cls || ''}`}>{TIER[c.tier]?.label}</span>
                        {c.reason && (
                          <span className="text-xs text-gray-400 ml-1" title={c.reason === 'sibling' ? `适合：${c.variants.join('、')}` : ''}>
                            {REASON[c.reason]}{c.reason === 'sibling' ? ` ${c.variants[0]}${c.variants.length > 1 ? ' 等' : ''}` : ''}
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
                {!rows.length && <tr><td colSpan={10} className="px-2 py-6 text-center text-gray-400">这一档没有关键词</td></tr>}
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
