import { useEffect, useRef, useState } from 'react';
import api from '../api';
import PatentResults from './PatentResults.jsx';

// 外观专利检测（月亮树以图检索主图）：管理员点检测（扣 200 积分），结果按商品保存；分销商只看已有结果
const SITE = { US: '美国', GB: '英国', DE: '德国', FR: '法国', IT: '意大利', ES: '西班牙', EM: '欧盟' };
const siteLabel = (codes) => String(codes || '').split(',').filter(Boolean).map(c => SITE[c] || c).join(' + ');
const STALE_MS = 10 * 60 * 1000; // 与 server/routes/patent.js 一致：分析超过 10 分钟可以重新提交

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
      {c?.status === 'done' && <PatentResults key={`${c.created_at}|${c.updated_at}`} c={c} source={source} country={country} code={code} />}
      {err && <div className="text-sm text-red-600">{err}</div>}
      {c && (
        <div className="text-xs text-gray-400 flex items-center gap-2 flex-wrap border-t pt-2">
          {c.image_url && <img src={c.image_url} alt="" className="w-12 h-12 object-contain rounded bg-gray-50 border" />}
          <span>检测的是主图 · 检索{siteLabel(c.countries)} · {new Date(c.created_at).toLocaleString()}{c.created_by_name ? ` · ${c.created_by_name}` : ''}</span>
          <span>相似度仅供参考，是否侵权需要人工比对外观</span>
        </div>
      )}
    </div>
  );
}
