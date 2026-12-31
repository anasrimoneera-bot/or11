import { useEffect, useRef, useState } from 'react';
import api from '../api';
import CopyButton from './CopyButton.jsx';

// 外观专利检测（月亮树以图检索主图）：管理员点检测（扣 200 积分），结果按商品保存；分销商只看已有结果
const SITE = { US: '美国', GB: '英国', DE: '德国', FR: '法国', IT: '意大利', ES: '西班牙', EM: '欧盟' };
const siteLabel = (codes) => String(codes || '').split(',').filter(Boolean).map(c => SITE[c] || c).join(' + ');
const pct = (s) => (s == null ? '—' : `${Math.round(s * 100)}%`);
const tone = (s) => (s >= 0.85 ? 'bg-red-50 text-red-700' : s >= 0.7 ? 'bg-amber-50 text-amber-700' : 'bg-gray-100 text-gray-600');
const STALE_MS = 10 * 60 * 1000; // 与 server/routes/patent.js 一致：分析超过 10 分钟可以重新提交
const PAGE_SIZE = 20;            // 与 server/routes/patent.js 的 HITS_PAGE 一致（第一页随检测结果返回）

// source：droplj / drophr（DropHR 只有美国，country 传 美国）
export default function PatentCheck({ source = 'droplj', country, code }) {
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const cur = useRef('');
  cur.current = `${source}|${country}|${code}`;
  const load = () => {
    const k = cur.current;
    api.get('/patent/check', { params: { source, country, code } })
      .then(r => { if (cur.current === k) setInfo(r.data); })
      .catch(() => { if (cur.current === k) setInfo(null); });
  };
  useEffect(() => { setInfo(null); setErr(''); load(); /* eslint-disable-next-line */ }, [source, country, code]);
  // 月亮树分析中：每 5 秒查一次
  useEffect(() => {
    if (info?.check?.status !== 'pending') return;
    const t = setTimeout(load, 5000);
    return () => clearTimeout(t);
    // eslint-disable-next-line
  }, [info]);

  if (!info) return null;
  const c = info.check;
  if (!c && !info.can_run) return null;

  const run = async () => {
    const msg = c
      ? '重新检测会再扣月亮树 200 积分，确定吗？'
      : `用这个商品的主图检索${siteLabel(info.countries)}的外观专利，会扣月亮树 200 积分，确定吗？`;
    if (!window.confirm(msg)) return;
    setBusy(true); setErr('');
    try {
      const { data } = await api.post('/patent/check', { source, country, code, ...(c?.status === 'done' ? { force: true } : {}) });
      setInfo(i => ({ ...i, check: data.check }));
    } catch (e) {
      setErr(e.response?.data?.error || '检测失败');
    } finally {
      setBusy(false);
    }
  };
  const canRerun = info.can_run && info.configured && c && (c.status !== 'pending' || Date.now() - Date.parse(c.created_at) > STALE_MS);

  return (
    <div className="bg-white rounded-xl shadow p-4 md:p-6 space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h2 className="font-semibold">🛡️ 外观专利检测</h2>
        {canRerun && (
          <button className="btn btn-secondary text-xs py-1 px-2" disabled={busy} onClick={run}>{busy ? '提交中…' : '重新检测'}</button>
        )}
      </div>
      {!c && (info.configured ? (
        <div className="flex items-center gap-3 flex-wrap text-sm text-gray-600">
          <span>用主图在月亮树检索{siteLabel(info.countries)}的外观专利，看有没有相近的设计。每次检测扣 200 积分，结果会保存，分销商也能看到。</span>
          <button className="btn btn-primary text-sm" disabled={busy} onClick={run}>{busy ? '提交中…' : '🔍 检测外观专利'}</button>
        </div>
      ) : <div className="text-sm text-gray-500">还没配置月亮树 API Key（系统设置 → 外观专利检测）</div>)}
      {c?.status === 'pending' && (
        <div className="text-sm text-brand">
          ⏳ 月亮树分析中…可以先离开，结果会自动保存{c.error && <span className="text-amber-600">（暂时查不到结果：{c.error}）</span>}
        </div>
      )}
      {c?.status === 'failed' && <div className="text-sm text-red-600">检测失败：{c.error}</div>}
      {c?.status === 'done' && <Results key={c.created_at} c={c} source={source} country={country} code={code} />}
      {err && <div className="text-sm text-red-600">{err}</div>}
      {c && (
        <div className="text-xs text-gray-400 flex items-center gap-2 flex-wrap border-t pt-2">
          {c.image_url && <img src={c.image_url} alt="" className="w-8 h-8 object-contain rounded bg-gray-50" />}
          <span>检测的是主图 · 检索{siteLabel(c.countries)} · {new Date(c.created_at).toLocaleString()}{c.created_by_name ? ` · ${c.created_by_name}` : ''}</span>
          <span>相似度仅供参考，是否侵权需要人工比对外观</span>
        </div>
      )}
    </div>
  );
}

// 全部结果按相似度从高到低分页（第一页随检测结果一起返回，后面的页向服务端取）
function Results({ c, source, country, code }) {
  const [page, setPage] = useState(0);
  const [rows, setRows] = useState(c.results);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (page === 0) { setRows(c.results); setErr(''); return; }
    let alive = true;
    setLoading(true);
    api.get('/patent/check/hits', { params: { source, country, code, offset: page * PAGE_SIZE, limit: PAGE_SIZE } })
      .then(r => { if (alive) { setRows(r.data.rows); setErr(''); } })
      .catch(e => { if (alive) setErr(e.response?.data?.error || '加载失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [page, c, source, country, code]);

  if (!c.results.length) return <div className="text-sm text-green-700">✓ 没有找到相近的外观专利</div>;
  const pages = Math.max(1, Math.ceil(c.saved / PAGE_SIZE));
  return (
    <div className="space-y-2">
      <div className="text-sm text-gray-700">
        找到 <b>{c.total}</b> 个相近的外观专利，最高相似度 <span className={`px-1.5 py-0.5 rounded font-semibold ${tone(c.top_score)}`}>{pct(c.top_score)}</span>
        {c.total > c.saved && <span className="text-gray-400">（保存了最相近的 {c.saved} 个）</span>}
      </div>
      {err && <div className="text-sm text-red-600">{err}</div>}
      <div className={`divide-y border rounded-lg ${loading ? 'opacity-50' : ''}`}>
        {rows.map((p, i) => (
          <div key={`${p.doc_id}-${i}`} className="flex items-center gap-3 p-2">
            <span className="w-8 shrink-0 text-center text-xs text-gray-400 tabular-nums">{page * PAGE_SIZE + i + 1}</span>
            <div className="w-14 h-14 shrink-0 rounded bg-gray-50 overflow-hidden flex items-center justify-center text-gray-300">
              {p.image ? <img src={p.image} alt="" loading="lazy" className="w-full h-full object-contain" onError={e => { e.currentTarget.style.display = 'none'; }} /> : '—'}
            </div>
            <div className="flex-1 min-w-0 text-sm">
              <div className="flex items-center gap-1 font-mono text-gray-900">
                <span className="select-all">{p.doc_id || '—'}</span>
                {p.doc_id && <CopyButton text={p.doc_id} title="复制专利号" />}
              </div>
              <div className="text-gray-700 truncate" title={p.title || ''}>{p.title || '—'}</div>
              <div className="text-xs text-gray-500">
                {[p.owner, p.status, p.publication_date && `公开 ${p.publication_date}`, p.expiration_date && `到期 ${p.expiration_date}`].filter(Boolean).join(' · ')}
              </div>
            </div>
            <span className={`shrink-0 text-xs font-semibold px-2 py-1 rounded ${tone(p.score)}`} title="相似度">{pct(p.score)}</span>
          </div>
        ))}
      </div>
      {pages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
          <button type="button" className="btn btn-ghost py-1" disabled={page === 0 || loading} onClick={() => setPage(p => p - 1)}>上一页</button>
          <span className="tabular-nums">{page + 1} / {pages}</span>
          <button type="button" className="btn btn-ghost py-1" disabled={page + 1 >= pages || loading} onClick={() => setPage(p => p + 1)}>下一页</button>
        </div>
      )}
    </div>
  );
}
