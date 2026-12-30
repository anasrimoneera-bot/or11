import { useEffect, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import api from '../api';
import { currencySymbol } from './Catalog.jsx';

// 爆款分析：按最近 N 天供应商库存减少量排名（库存减少 ≈ 卖出），没有库存减少的商品不参与。
const countries = [
  { name: '美国', code: 'US' }, { name: '英国', code: 'GB' }, { name: '德国', code: 'DE' }, { name: '法国', code: 'FR' },
  { name: '意大利', code: 'IT' }, { name: '荷兰', code: 'NL' }, { name: '西班牙', code: 'ES' }, { name: '波兰', code: 'PL' },
];
const WINDOWS = [3, 7, 10, 15];
const PAGE_SIZE = 50;

export default function Bestsellers() {
  const [sp, setSp] = useSearchParams();
  const country = sp.get('country') || '美国';
  const days = WINDOWS.includes(Number(sp.get('days'))) ? Number(sp.get('days')) : 7;
  const page = Number(sp.get('page')) || 0;
  const update = (patch) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === 0) next.delete(k); else next.set(k, String(v)); }
    setSp(next, { replace: true });
  };
  const base = useLocation().pathname.startsWith('/admin') ? '/admin/catalog' : '/catalog';
  const code = countries.find(c => c.name === country)?.code;
  const sym = currencySymbol[country] || '$';

  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    setLoading(true);
    setError('');
    api.get('/catalog/bestsellers', { params: { country, days, limit: PAGE_SIZE, offset: page * PAGE_SIZE } })
      .then(r => setData(r.data))
      .catch(e => { setData(null); setError(e.response?.data?.error || '加载失败，请稍后重试'); })
      .finally(() => setLoading(false));
  }, [country, days, page]);

  const pages = Math.max(1, Math.ceil((data?.total || 0) / PAGE_SIZE));
  const rows = data?.rows || [];

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold">🔥 爆款分析</h1>
        <p className="text-sm text-gray-500 mt-1">按供应商库存减少量排名：库存减少越多，说明卖得越快。期间库存没有减少的商品不参与排名。</p>
      </div>

      <div className="bg-white rounded-xl shadow p-3 flex flex-col sm:flex-row sm:items-center gap-3">
        <select className="field sm:w-40" value={country} onChange={e => update({ country: e.target.value, page: 0 })} aria-label="国家">
          {countries.map(c => <option key={c.code} value={c.name}>{c.code} {c.name}</option>)}
        </select>
        <div className="flex gap-1 bg-gray-100 rounded-lg p-1" role="group" aria-label="统计天数">
          {WINDOWS.map(n => (
            <button key={n} type="button" onClick={() => update({ days: n === 7 ? null : n, page: 0 })} aria-pressed={days === n}
              className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${days === n ? 'bg-white text-brand shadow-secondary' : 'text-gray-600 hover:text-gray-900'}`}>
              近 {n} 天
            </button>
          ))}
        </div>
        <div className="text-xs text-gray-500 sm:ml-auto">
          {data?.tracked_since ? `库存变化从 ${data.tracked_since} 开始记录` : ''}
          {data?.last_sync ? ` · 最近同步 ${new Date(data.last_sync).toLocaleString()}` : ''}
        </div>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-600 text-sm rounded-lg p-3">{error}</div>}
      {loading && !data && <div className="p-6 text-center text-gray-400">加载中...</div>}
      {data && rows.length === 0 && (
        <div className="bg-white rounded-xl shadow p-10 text-center text-gray-400">
          {data.tracked_since
            ? `近 ${days} 天 ${country} 没有库存减少的商品`
            : '还没有库存变化记录：系统每次自动同步供应商库存时记录减少量，下次同步后开始有数据，满 15 天后各时间段排名才完整'}
        </div>
      )}

      {rows.length > 0 && <RankTable rows={rows} days={days} sym={sym} detailBase={`${base}/${code}`} />}

      {pages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
          <button className="btn btn-ghost py-1" disabled={page === 0} onClick={() => update({ page: page - 1 })}>上一页</button>
          <span>{page + 1} / {pages}</span>
          <button className="btn btn-ghost py-1" disabled={page + 1 >= pages} onClick={() => update({ page: page + 1 })}>下一页</button>
        </div>
      )}
    </div>
  );
}

function Thumb({ url }) {
  return (
    <div className="w-12 h-12 shrink-0 rounded-lg bg-gray-50 overflow-hidden flex items-center justify-center text-xl text-gray-300">
      {url ? <img src={url} alt="" loading="lazy" className="w-full h-full object-contain" onError={e => { e.currentTarget.style.display = 'none'; }} /> : '📦'}
    </div>
  );
}

const fmtDrop = (v) => (v > 0 ? `−${v}` : <span className="text-gray-300">0</span>);

function RankTable({ rows, days, sym, detailBase }) {
  const link = (r) => `${detailBase}/${encodeURIComponent(r.code)}`;
  return (
    <>
      {/* 手机端：卡片 */}
      <div className="md:hidden space-y-2">
        {rows.map(r => (
          <Link key={r.code} to={link(r)} className="bg-white rounded-xl shadow p-3 flex items-center gap-3">
            <span className="w-7 text-center font-bold text-gray-400 tabular-nums">{r.rank}</span>
            <Thumb url={r.image_url} />
            <div className="flex-1 min-w-0">
              <div className="text-sm text-gray-900 line-clamp-2">{r.name || '—'}</div>
              <div className="text-xs text-gray-500 mt-0.5">SKU {r.code} · 库存 {r.stock ?? '—'}</div>
            </div>
            <div className="text-right shrink-0">
              <div className="text-lg font-bold text-gray-900 tabular-nums">−{r[`d${days}`]}</div>
              <div className="text-[11px] text-gray-400">近 {days} 天</div>
            </div>
          </Link>
        ))}
      </div>

      {/* 电脑端：表格 */}
      <div className="hidden md:block bg-white rounded-xl shadow overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th className="px-3 py-2 text-center w-14">排名</th>
              <th className="px-3 py-2 text-left">商品</th>
              <th className="px-3 py-2 text-right">当前库存</th>
              <th className="px-3 py-2 text-right">采购价</th>
              {WINDOWS.map(n => (
                <th key={n} className={`px-3 py-2 text-right ${n === days ? 'text-brand' : ''}`}>近{n}天减少</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.code} className="border-t">
                <td className="px-3 py-2 text-center font-bold text-gray-400 tabular-nums">{r.rank}</td>
                <td className="px-3 py-2">
                  <Link to={link(r)} className="flex items-center gap-3 group">
                    <Thumb url={r.image_url} />
                    <div className="min-w-0">
                      <div className="text-gray-900 line-clamp-2 group-hover:text-brand">{r.name || '—'}</div>
                      <div className="text-xs text-gray-500 font-mono">SKU {r.code}</div>
                    </div>
                  </Link>
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{r.stock ?? '—'}</td>
                <td className="px-3 py-2 text-right tabular-nums">{r.price != null ? `${sym}${r.price.toFixed(2)}` : '—'}</td>
                {WINDOWS.map(n => (
                  <td key={n} className={`px-3 py-2 text-right tabular-nums ${n === days ? 'font-semibold text-gray-900 bg-brand-50/60' : 'text-gray-600'}`}>
                    {fmtDrop(r[`d${n}`])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
