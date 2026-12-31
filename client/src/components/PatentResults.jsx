import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../api';
import CopyButton, { copyText } from './CopyButton.jsx';

// 专利检测结果：卡片网格（同月亮树的结果页）——排名 + 相似度、专利图（点开看全部视图）、名称、保护状态、
// 专利号 / 权利人 / 日期、国家，WIPO 详情链接和复制专利号。第一页随检测结果返回，后面的页向服务端取
export const PAGE_SIZE = 24; // 与 server/routes/patent.js 的 HITS_PAGE 一致
const REGION = {
  US: '美国', GB: '英国', DE: '德国', FR: '法国', IT: '意大利', ES: '西班牙', EM: '欧盟', EU: '欧盟',
  WO: '国际（海牙）', CN: '中国', JP: '日本', KR: '韩国', CA: '加拿大', AU: '澳大利亚', IN: '印度', BR: '巴西', MX: '墨西哥',
};
export const pct = (s, digits = 2) => (s == null ? '—' : `${(s * 100).toFixed(digits)}%`);
const wipoUrl = (id) => `https://designdb.wipo.int/designdb/en/showData.jsp?ID=${encodeURIComponent(id)}`;
const today = () => new Date().toISOString().slice(0, 10);
// 国家：月亮树给的 active_sites，没有就看专利号开头（USID.xxx → US）
const regionOf = (p) => {
  const code = String(p.sites || p.doc_id || '').trim().slice(0, 2).toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
};

export default function PatentResults({ c, source, country, code }) {
  const [page, setPage] = useState(0);
  const [rows, setRows] = useState(c.results);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [viewer, setViewer] = useState(null); // { hit, index }
  const top = useRef(null);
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
  const go = (p) => { setPage(p); top.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }); };

  if (!c.results.length) return <div className="text-sm text-green-700">✓ 没有找到相近的外观专利</div>;
  const pages = Math.max(1, Math.ceil(c.saved / PAGE_SIZE));
  const from = page * PAGE_SIZE;
  const pager = pages > 1 && (
    <div className="flex items-center justify-center gap-2 text-sm">
      <button type="button" className="btn btn-ghost py-1" disabled={page === 0 || loading} onClick={() => go(page - 1)}>上一页</button>
      <span className="tabular-nums text-gray-600">{page + 1} / {pages}</span>
      <button type="button" className="btn btn-ghost py-1" disabled={page + 1 >= pages || loading} onClick={() => go(page + 1)}>下一页</button>
    </div>
  );
  return (
    <div className="space-y-3" ref={top}>
      <div className="flex items-center justify-between gap-2 flex-wrap text-sm">
        <div className="text-gray-700">
          共 <b className="text-brand text-base">{c.total}</b> 条
          <span className="text-gray-400"> · 当前 {from + 1} - {from + rows.length}</span>
          <span className="text-gray-400"> · 最高相似 </span><b className="text-rose-500">{pct(c.top_score)}</b>
          {c.total > c.saved && <span className="text-gray-400">（保存了最相近的 {c.saved} 条）</span>}
        </div>
        <div className="text-xs text-gray-400">点击图片可放大查看 · 点「WIPO」看专利详情</div>
      </div>
      {err && <div className="text-sm text-red-600">{err}</div>}
      <div className={`grid gap-4 sm:grid-cols-2 xl:grid-cols-3 ${loading ? 'opacity-50' : ''}`}>
        {rows.map((p, i) => (
          <HitCard key={`${p.doc_id}-${from + i}`} p={p} rank={from + i + 1} onZoom={(index) => setViewer({ hit: p, index })} />
        ))}
      </div>
      {pager}
      {viewer && <ImageViewer hit={viewer.hit} index={viewer.index} onIndex={(index) => setViewer(v => ({ ...v, index }))} onClose={() => setViewer(null)} />}
    </div>
  );
}

function HitCard({ p, rank, onZoom }) {
  const [broken, setBroken] = useState(false);
  const [copied, setCopied] = useState(false);
  const images = p.images?.length ? p.images : [p.image].filter(Boolean);
  const expired = p.expiration_date ? p.expiration_date < today() : null;
  const region = regionOf(p);
  const copyId = async () => { if (await copyText(p.doc_id)) { setCopied(true); setTimeout(() => setCopied(false), 1500); } };
  const row = (label, value, extra) => value && (
    <div className="flex items-start gap-2">
      <span className="w-12 shrink-0 text-gray-400">{label}</span>
      <span className="flex-1 min-w-0 break-words">{value}</span>
      {extra}
    </div>
  );
  return (
    <div className="bg-white border border-gray-100 rounded-xl shadow-sm hover:shadow-md transition-shadow p-3 flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm font-semibold text-rose-500 tabular-nums">#{rank}<span className="mx-1.5 text-gray-300 font-normal">|</span>相似 {pct(p.score)}</div>
        {p.doc_id && (
          <a href={wipoUrl(p.doc_id)} target="_blank" rel="noreferrer" className="text-xs font-semibold text-white bg-green-500 hover:bg-green-600 rounded-full px-2.5 py-0.5">WIPO ↗</a>
        )}
      </div>
      <button type="button" disabled={!images.length || broken} onClick={() => onZoom(0)} title="点击放大查看"
        className="relative aspect-[4/3] w-full rounded-lg bg-gray-50 overflow-hidden flex items-center justify-center cursor-zoom-in disabled:cursor-default">
        {images.length && !broken
          ? <img src={images[0]} alt={p.title || p.doc_id || ''} loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} className="w-full h-full object-contain p-2" />
          : <span className="text-sm text-gray-300">暂无图片</span>}
        {images.length > 0 && !broken && (
          <span className="absolute top-2 right-2 w-7 h-7 rounded-full bg-white/90 shadow-sm flex items-center justify-center text-sm">🔍</span>
        )}
        {images.length > 1 && !broken && (
          <span className="absolute bottom-2 right-2 text-[11px] text-gray-500 bg-white/90 rounded px-1.5">{images.length} 个视图</span>
        )}
      </button>
      <div className="flex items-start gap-1">
        <div className="flex-1 min-w-0 font-semibold text-gray-900 leading-snug line-clamp-2" title={p.title || ''}>{p.title || '—'}</div>
        {p.title && <CopyButton text={p.title} title="复制名称" />}
      </div>
      {expired != null
        ? <span className={`self-start text-xs rounded-full px-2 py-0.5 ${expired ? 'bg-red-50 text-red-600' : 'bg-green-50 text-green-700'}`}>● {expired ? '已失效' : '仍在保护期'}</span>
        : p.status && <span className="self-start text-xs rounded-full px-2 py-0.5 bg-gray-100 text-gray-600">{p.status}</span>}
      <div className="rounded-lg bg-gray-50 p-2.5 text-xs text-gray-700 space-y-1.5">
        {row('专利号', p.doc_id && <span className="font-mono">{p.doc_id}</span>, p.doc_id && <CopyButton text={p.doc_id} title="复制专利号" />)}
        {row('权利人', p.owner, p.owner && <CopyButton text={p.owner} title="复制权利人" />)}
        {row('公开', p.publication_date)}
        {row('注册', p.registration_date)}
        {row('到期', p.expiration_date && <span className={expired ? 'text-red-600' : ''}>{p.expiration_date}</span>)}
        {row('分类号', p.locarno)}
      </div>
      {region && (
        <div className="text-xs text-gray-500 flex items-center gap-1.5">
          国家<span className="font-mono text-[10px] px-1 rounded bg-gray-100 text-gray-600">{region}</span>{REGION[region] || ''}
        </div>
      )}
      <div className="mt-auto grid grid-cols-2 gap-2 pt-1">
        {p.doc_id
          ? <a href={wipoUrl(p.doc_id)} target="_blank" rel="noreferrer" className="text-center text-xs rounded-full border border-brand/40 text-brand bg-brand-50 hover:bg-brand-50/60 py-1.5">查看 WIPO</a>
          : <span />}
        <button type="button" disabled={!p.doc_id} onClick={copyId}
          className={`text-xs rounded-full border py-1.5 ${copied ? 'border-green-300 text-green-700' : 'border-gray-200 text-gray-600 hover:border-gray-300'} disabled:opacity-40`}>
          {copied ? '已复制' : '复制专利号'}
        </button>
      </div>
    </div>
  );
}

// 放大看专利图：多视图左右切换（← → 键），Esc 或点背景关闭
function ImageViewer({ hit, index, onIndex, onClose }) {
  const images = hit.images?.length ? hit.images : [hit.image].filter(Boolean);
  const n = images.length;
  const go = (d) => onIndex((index + d + n) % n);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && n > 1) go(-1);
      else if (e.key === 'ArrowRight' && n > 1) go(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return createPortal(
    <div className="fixed inset-0 z-[100] bg-black/80 flex items-center justify-center p-4 cursor-zoom-out" onClick={onClose}>
      <div className="relative max-w-[92vw]">
        <img src={images[index]} alt="" referrerPolicy="no-referrer" className="max-w-[92vw] max-h-[80vh] object-contain bg-white rounded shadow-2xl" />
        <div className="text-center text-white text-sm mt-2">
          <span className="font-mono">{hit.doc_id}</span>{hit.title ? ` · ${hit.title}` : ''}{n > 1 ? `（${index + 1}/${n}）` : ''}
        </div>
        <button type="button" onClick={onClose} title="关闭 (Esc)" className="absolute -top-3 -right-3 w-8 h-8 rounded-full bg-white text-gray-700 shadow text-lg leading-none">×</button>
        {n > 1 && <>
          <button type="button" onClick={e => { e.stopPropagation(); go(-1); }} className="absolute left-2 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white/80 hover:bg-white text-xl">‹</button>
          <button type="button" onClick={e => { e.stopPropagation(); go(1); }} className="absolute right-2 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white/80 hover:bg-white text-xl">›</button>
        </>}
      </div>
    </div>,
    document.body,
  );
}
