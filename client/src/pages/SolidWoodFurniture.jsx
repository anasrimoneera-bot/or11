import { useEffect, useMemo, useState } from 'react';
import api from '../api';

// 实木家具（供应商 Artisan Furniture）：管理员 / BOSS 上传各国供应商 CSV 和图片 ZIP，所有人在这里看产品
const COUNTRIES = ['美国', '英国'];

export default function SolidWoodFurniture() {
  const [isAdmin, setIsAdmin] = useState(false);
  const [country, setCountry] = useState(COUNTRIES[0]);
  const [data, setData] = useState({ rows: [], countries: [], image_skus: 0 });
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [onlyMissing, setOnlyMissing] = useState(false);
  const [inStock, setInStock] = useState(false);
  const [gallery, setGallery] = useState(null);
  const [reload, setReload] = useState(0);

  useEffect(() => { api.get('/auth/me').then(r => setIsAdmin(!!r.data?.is_admin)).catch(() => {}); }, []);
  useEffect(() => {
    setLoading(true);
    api.get('/artisan/products', { params: { country } })
      .then(r => setData(r.data)).catch(() => setData({ rows: [], countries: [], image_skus: 0 }))
      .finally(() => setLoading(false));
  }, [country, reload]);

  const rows = useMemo(() => {
    const k = q.trim().toLowerCase();
    return data.rows.filter(p => (!onlyMissing || !p.images.length) && (!inStock || p.stock > 0)
      && (!k || p.sku.toLowerCase().includes(k) || (p.title || '').toLowerCase().includes(k)));
  }, [data.rows, q, onlyMissing, inStock]);
  const missing = data.rows.filter(p => !p.images.length).length;

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">🪵 高端实木家具</h1>
      {isAdmin && <UploadPanel country={country} onDone={() => setReload(n => n + 1)} />}

      <div className="bg-white rounded-xl shadow p-3 flex flex-col sm:flex-row sm:items-center gap-2">
        <input className="field flex-1" value={q} onChange={e => setQ(e.target.value)} placeholder="搜索 SKU 或产品名称…" />
        <select className="field sm:w-36" value={country} onChange={e => setCountry(e.target.value)}>
          {COUNTRIES.map(c => {
            const n = data.countries.find(x => x.country === c)?.count;
            return <option key={c} value={c}>{c}{n != null ? `（${n}）` : ''}</option>;
          })}
        </select>
        <label className="text-sm text-gray-600 flex items-center gap-1 whitespace-nowrap cursor-pointer">
          <input type="checkbox" checked={inStock} onChange={e => setInStock(e.target.checked)} /> 只看有库存
        </label>
        {isAdmin && (
          <label className="text-sm text-gray-600 flex items-center gap-1 whitespace-nowrap">
            <input type="checkbox" checked={onlyMissing} onChange={e => setOnlyMissing(e.target.checked)} />
            只看缺图（{missing}）
          </label>
        )}
      </div>

      {loading ? (
        <div className="text-center text-gray-400 py-10">加载中…</div>
      ) : rows.length === 0 ? (
        <div className="bg-white rounded-xl shadow p-10 text-center text-gray-400">
          <div className="text-5xl mb-3">🪑</div>
          <div>{data.rows.length ? '没有符合条件的产品' : `${country}还没有高端实木家具产品`}</div>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
          {rows.map(p => (
            <div key={p.sku} className="card-hover bg-white rounded-xl shadow overflow-hidden flex flex-col">
              <button type="button" className="aspect-square bg-gray-50 relative" disabled={!p.images.length}
                onClick={() => setGallery(p)}>
                {p.images.length
                  ? <img src={p.images[0]} alt="" loading="lazy" className="w-full h-full object-contain" />
                  : <div className="w-full h-full flex items-center justify-center text-4xl text-gray-300">🪑</div>}
                <span className="absolute top-2 left-2 text-xs font-medium bg-white/90 rounded px-1.5">{data.code}</span>
                <span className={`absolute top-2 right-2 text-xs rounded px-1.5 text-white ${p.stock > 0 ? 'bg-red-500' : 'bg-gray-400'}`}>
                  {p.stock > 0 ? `库存 ${p.stock}` : '缺货'}
                </span>
                {p.images.length > 1 && (
                  <span className="absolute bottom-2 right-2 text-xs bg-black/50 text-white rounded px-1.5">{p.images.length} 张</span>
                )}
              </button>
              <div className="p-3 flex-1 flex flex-col gap-1">
                <div className="text-xs text-blue-600 font-mono">SKU: {p.sku}</div>
                <div className="text-sm text-gray-800 line-clamp-2 min-h-[2.5rem]" title={p.title || ''}>{p.title || '—'}</div>
                <div className="mt-auto text-lg font-semibold text-gray-900">
                  {p.price != null ? `${data.currency}${p.price.toFixed(2)}` : '—'}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {gallery && <Gallery p={gallery} onClose={() => setGallery(null)} />}
    </div>
  );
}

function UploadPanel({ country, onDone }) {
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);

  const send = async (kind, files) => {
    if (!files.length) return;
    const fd = new FormData();
    for (const f of files) fd.append(kind === 'zip' ? 'files' : 'file', f);
    setBusy(kind); setMsg(null);
    try {
      if (kind === 'zip') {
        const { data } = await api.post('/artisan/admin/images', fd, {
          onUploadProgress: e => e.total && setMsg({ ok: true, text: `上传中 ${Math.round(e.loaded / e.total * 100)}%…` }),
        });
        const imgs = data.skus.reduce((s, x) => s + x.count, 0);
        const errs = data.errors.map(e => `${e.zip}：${e.error}`);
        setMsg({ ok: !errs.length, text: `已保存 ${data.skus.length} 个 SKU 的图片（${imgs} 张）${errs.length ? `；失败 ${errs.length} 个：${errs.join('；')}` : ''}` });
      } else {
        const { data } = await api.post(`/artisan/admin/products/${encodeURIComponent(country)}`, fd);
        setMsg({ ok: true, text: `${data.country}：已导入 ${data.count} 个产品（${data.with_images} 个已有图片）` });
      }
      onDone();
    } catch (e) {
      setMsg({ ok: false, text: e.response?.data?.error || '上传失败' });
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="bg-white rounded-xl shadow p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className={`btn btn-primary text-sm ${busy ? 'opacity-50 pointer-events-none' : ''}`}>
          {busy === 'zip' ? '处理中…' : '📦 上传图片 ZIP'}
          <input type="file" accept=".zip" multiple hidden
            onChange={e => { send('zip', [...e.target.files]); e.target.value = ''; }} />
        </label>
        <label className={`btn btn-ghost border text-sm ${busy ? 'opacity-50 pointer-events-none' : ''}`}>
          {busy === 'csv' ? '导入中…' : `📄 导入${country}产品表 CSV`}
          <input type="file" accept=".csv" hidden
            onChange={e => { send('csv', [...e.target.files]); e.target.value = ''; }} />
        </label>
      </div>
      <div className="text-xs text-gray-500">
        每个 SKU 一个 ZIP，ZIP 文件名就是 SKU（IN1830.zip），可一次选多个；同一 SKU 再传会整组替换。
        导入产品表会替换{country}的全部高端实木家具产品，不影响 DropXL 商品。
      </div>
      {msg && <div className={`text-sm ${msg.ok ? 'text-green-700' : 'text-red-600'}`}>{msg.text}</div>}
    </div>
  );
}

function Gallery({ p, onClose }) {
  const [i, setI] = useState(0);
  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl max-w-3xl w-full p-4 space-y-3" onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-2">
          <div className="text-sm font-medium">{p.sku} · {p.title}</div>
          <button className="text-gray-500 hover:text-gray-800" onClick={onClose}>✕</button>
        </div>
        <img src={p.images[i]} alt="" className="w-full max-h-[60vh] object-contain bg-gray-50 rounded" />
        <div className="flex gap-2 overflow-x-auto">
          {p.images.map((u, k) => (
            <button key={u} onClick={() => setI(k)}
              className={`w-16 h-16 flex-none rounded border-2 ${k === i ? 'border-brand' : 'border-transparent'}`}>
              <img src={u} alt="" loading="lazy" className="w-full h-full object-contain" />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
