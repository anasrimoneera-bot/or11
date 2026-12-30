import { useEffect, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import api from '../api';
import BestsellerPanel, { ViewTabs } from '../components/BestsellerPanel.jsx';

// DropHR（HomeRoots，只有美国）：产品由系统设置里配置的 API 自动同步；价格为算好的最终价（含运费和加价）
const PAGE_SIZE = 24;
const BEST_COUNTRIES = [{ name: '美国', code: 'US' }];

export default function DropHR() {
  const [sp, setSp] = useSearchParams();
  const query = sp.get('q') || '';
  const inStock = sp.get('stock') === '1';
  const page = Number(sp.get('page')) || 0;
  const bestView = sp.get('view') === 'best';
  const update = (patch) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) {
      if (v === '' || v === false || v === 0 || v == null) next.delete(k); else next.set(k, String(v === true ? 1 : v));
    }
    setSp(next, { replace: true });
  };
  const base = `${useLocation().pathname.startsWith('/admin') ? '/admin' : ''}/catalog/drophr`;
  const [q, setQ] = useState(query);
  const [data, setData] = useState({ rows: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (bestView) return;
    setLoading(true);
    setError('');
    const params = { limit: PAGE_SIZE, offset: page * PAGE_SIZE, ...(query ? { q: query } : {}), ...(inStock ? { in_stock: '1' } : {}) };
    api.get('/homeroots/products', { params })
      .then(r => setData(r.data))
      .catch(e => { setData({ rows: [], total: 0 }); setError(e.response?.data?.error || '加载失败，请稍后重试'); })
      .finally(() => setLoading(false));
  }, [query, inStock, page, bestView]);

  const header = (
    <div className="flex items-center gap-3 flex-wrap">
      <h1 className="text-2xl font-bold">🏠 DropHR</h1>
      <ViewTabs best={bestView} onChange={(v) => update({ view: v ? 'best' : null })} />
    </div>
  );
  if (bestView) {
    return (
      <div className="space-y-4">
        {header}
        <BestsellerPanel source="drophr" countries={BEST_COUNTRIES} currency={{ 美国: '$' }}
          detailHref={(sku) => `${base}/${encodeURIComponent(sku)}`} />
      </div>
    );
  }

  const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const goPage = (p) => { update({ page: p }); window.scrollTo({ top: 0 }); };
  return (
    <div className="space-y-4">
      {header}
      <div className="bg-white rounded-xl shadow p-3 flex flex-col sm:flex-row sm:items-center gap-2">
        <input className="field flex-1" value={q} onChange={e => setQ(e.target.value)} placeholder="搜索 SKU（HR 开头）或产品名称…"
          onKeyDown={e => e.key === 'Enter' && update({ q: q.trim(), page: 0 })} />
        <button className="btn btn-primary" onClick={() => update({ q: q.trim(), page: 0 })}>搜索</button>
        <label className="text-sm text-gray-600 flex items-center gap-1 whitespace-nowrap cursor-pointer">
          <input type="checkbox" checked={inStock} onChange={e => update({ stock: e.target.checked, page: 0 })} /> 只看有库存
        </label>
      </div>
      <div className="text-xs text-gray-500">美国站 · 共 {data.total} 个产品 · 下单时 SKU 填 HR 开头的编号（如 HR477934），只能发美国订单</div>

      {error && <div className="bg-red-50 border border-red-200 text-red-600 text-sm rounded-lg p-3">{error}</div>}
      {loading ? (
        <div className="text-center text-gray-400 py-10">加载中…</div>
      ) : data.rows.length === 0 ? (
        <div className="bg-white rounded-xl shadow p-10 text-center text-gray-400">
          {query || inStock ? '没有符合条件的产品' : '还没有 DropHR 产品：请管理员在「系统设置 → DropHR（HomeRoots）API」填好 Token 后同步'}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
          {data.rows.map(p => (
            <Link key={p.sku} to={`${base}/${encodeURIComponent(p.sku)}`} className="card-hover bg-white rounded-xl shadow overflow-hidden flex flex-col">
              <div className="aspect-square bg-gray-50 relative">
                {p.image_url
                  ? <img src={p.image_url} alt="" loading="lazy" className="w-full h-full object-contain" onError={e => { e.currentTarget.style.display = 'none'; }} />
                  : <div className="w-full h-full flex items-center justify-center text-4xl text-gray-300">🏠</div>}
                <span className="absolute top-2 left-2 text-xs font-medium bg-white/90 rounded px-1.5">US</span>
                <span className={`absolute top-2 right-2 text-xs rounded px-1.5 text-white ${p.stock > 0 ? 'bg-red-500' : 'bg-gray-400'}`}>
                  {p.stock > 0 ? `库存 ${p.stock}` : '缺货'}
                </span>
              </div>
              <div className="p-3 flex-1 flex flex-col gap-1">
                <div className="text-xs text-blue-600 font-mono">SKU: {p.sku}</div>
                <div className="text-sm text-gray-800 line-clamp-2 min-h-[2.5rem]" title={p.title || ''}>{p.title || '—'}</div>
                <div className="mt-auto text-lg font-semibold text-gray-900">{p.price != null ? `$${p.price.toFixed(2)}` : '价格待同步'}</div>
              </div>
            </Link>
          ))}
        </div>
      )}
      {!loading && pages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
          <button className="btn btn-ghost border py-1" disabled={page === 0} onClick={() => goPage(page - 1)}>上一页</button>
          <span>{page + 1} / {pages}</span>
          <button className="btn btn-ghost border py-1" disabled={page + 1 >= pages} onClick={() => goPage(page + 1)}>下一页</button>
        </div>
      )}
    </div>
  );
}
