import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import api from '../api';
import BestsellerPanel, { ViewTabs } from '../components/BestsellerPanel.jsx';

// DropHW（高端实木家具）：管理员 / BOSS 上传各国供应商 CSV 和图片 ZIP，所有人在这里看产品、随机选品生成选品码
const COUNTRIES = ['美国', '英国'];
const BEST_COUNTRIES = [{ name: '美国', code: 'US' }, { name: '英国', code: 'UK' }];
const PAGE_SIZE = 50;

export default function SolidWoodFurniture() {
  // 国家 / 搜索 / 筛选 / 页码放在网址参数里：从产品详情页返回时还在原来的位置
  const [sp, setSp] = useSearchParams();
  const country = COUNTRIES.includes(sp.get('country')) ? sp.get('country') : COUNTRIES[0];
  const q = sp.get('q') || '';
  const inStock = sp.get('stock') === '1';
  const onlyMissing = sp.get('missing') === '1';
  const page = Number(sp.get('page')) || 0;
  const bestView = sp.get('view') === 'best';
  const update = (patch) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) {
      if (v === '' || v === false || v === 0 || v == null) next.delete(k); else next.set(k, String(v === true ? 1 : v));
    }
    setSp(next, { replace: true });
  };
  const setFilter = (patch) => update({ ...patch, page: 0 });
  const detailBase = `${useLocation().pathname.startsWith('/admin') ? '/admin' : ''}/catalog/solid-wood-furniture`;
  const [isAdmin, setIsAdmin] = useState(false);
  const [data, setData] = useState({ rows: [], countries: [], image_skus: 0 });
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  // 随机选品：{ n, q, in_stock, label }，生成选品码时由服务端从这个范围里抽（只抽有图片的）
  const [random, setRandom] = useState(null);
  const [picking, setPicking] = useState(false);
  const [pickResult, setPickResult] = useState(null);

  useEffect(() => { api.get('/auth/me').then(r => setIsAdmin(!!r.data?.is_admin)).catch(() => {}); }, []);
  useEffect(() => {
    setLoading(true);
    api.get('/solidwood/products', { params: { country } })
      .then(r => setData(r.data)).catch(() => setData({ rows: [], countries: [], image_skus: 0 }))
      .finally(() => setLoading(false));
  }, [country, reload]);

  useEffect(() => { setRandom(null); }, [country]);

  const rows = useMemo(() => {
    const k = q.trim().toLowerCase();
    return data.rows.filter(p => (!onlyMissing || !p.images.length) && (!inStock || p.stock > 0)
      && (!k || p.sku.toLowerCase().includes(k) || (p.title || '').toLowerCase().includes(k)));
  }, [data.rows, q, onlyMissing, inStock]);
  const missing = data.rows.filter(p => !p.images.length).length;
  const inStockCount = data.rows.filter(p => p.stock > 0).length;
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const cur = Math.min(page, pages - 1);
  const pageRows = rows.slice(cur * PAGE_SIZE, (cur + 1) * PAGE_SIZE);
  const goPage = (p) => { update({ page: p }); window.scrollTo({ top: 0 }); };

  // 当前范围（搜索 / 只看有库存）里有图片的产品才能随机选：没主图上不了架
  const scopeLabel = [inStock && '有库存', q.trim() && `搜索「${q.trim()}」`].filter(Boolean).join(' · ') || '全部产品';
  const pool = rows.filter(p => p.images.length).length;
  const addRandom = () => {
    if (!pool) return alert('当前范围里没有有图片的产品（没主图不能上架）');
    const v = prompt(`从当前范围（${scopeLabel}，有图片的 ${pool} 个）随机选几个？`, String(Math.min(100, pool)));
    if (v === null) return;
    const n = Math.floor(Number(v));
    if (!(n > 0)) return alert('请输入大于 0 的整数');
    setRandom({ n: Math.min(n, pool), q: q.trim(), in_stock: inStock, label: scopeLabel });
  };
  const makePick = async () => {
    const name = prompt('给这批选品起个名字（可留空）：', `DropHW ${random.label}`);
    if (name === null) return;
    setPicking(true);
    try {
      const { data: r } = await api.post('/shelf/selections', {
        country, name, source: 'solidwood',
        filters: [{ q: random.q, in_stock: random.in_stock, random: random.n }],
      });
      setPickResult(r);
      setRandom(null);
    } catch (e) {
      alert(e.response?.data?.error || '生成选品码失败');
    } finally {
      setPicking(false);
    }
  };

  const header = (
    <div className="flex items-center gap-3 flex-wrap">
      <h1 className="text-2xl font-bold">🪵 DropHW</h1>
      <ViewTabs best={bestView} onChange={(v) => update({ view: v ? 'best' : null })} />
    </div>
  );
  if (bestView) {
    return (
      <div className="space-y-4">
        {header}
        <BestsellerPanel source="drophw" countries={BEST_COUNTRIES} currency={{ 美国: '$', 英国: '£' }} shelf
          detailHref={(sku, cc) => `${detailBase}/${cc}/${encodeURIComponent(sku)}`} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {header}
      {isAdmin && <UploadPanel country={country} onDone={() => setReload(n => n + 1)} />}

      <div className="bg-white rounded-xl shadow p-3 flex flex-col sm:flex-row sm:items-center gap-2">
        <input className="field flex-1" value={q} onChange={e => setFilter({ q: e.target.value })} placeholder="搜索 SKU 或产品名称…" />
        <select className="field sm:w-36" value={country} onChange={e => setFilter({ country: e.target.value })}>
          {COUNTRIES.map(c => {
            const n = data.countries.find(x => x.country === c)?.count;
            return <option key={c} value={c}>{c}{n != null ? `（${n}）` : ''}</option>;
          })}
        </select>
        <label className="text-sm text-gray-600 flex items-center gap-1 whitespace-nowrap cursor-pointer">
          <input type="checkbox" checked={inStock} onChange={e => setFilter({ stock: e.target.checked })} /> 只看有库存（{inStockCount}）
        </label>
        {isAdmin && (
          <label className="text-sm text-gray-600 flex items-center gap-1 whitespace-nowrap">
            <input type="checkbox" checked={onlyMissing} onChange={e => setFilter({ missing: e.target.checked })} />
            只看缺图（{missing}）
          </label>
        )}
      </div>

      {/* 随机选品 → 选品码，交给 AI 工具「ERP选品上架」 */}
      <div className="bg-white rounded-xl border px-3 py-2 flex items-center gap-3 flex-wrap text-sm">
        <button onClick={addRandom} disabled={!pool} className="btn btn-ghost border text-xs py-1 px-2 disabled:opacity-50"
          title="从当前筛选下有图片的产品里随机选指定数量（生成选品码时抽取）">
          🎲 随机选 N 个
        </button>
        {random && (
          <>
            <span className="text-xs bg-blue-50 text-blue-700 rounded px-2 py-0.5">
              {random.label} · 随机 {random.n} 个
              <button className="ml-1 text-gray-400 hover:text-red-600" onClick={() => setRandom(null)}>×</button>
            </span>
            <button onClick={makePick} disabled={picking} className="btn btn-primary text-xs py-1 px-2 disabled:opacity-50">
              🎯 {picking ? '生成中…' : '生成选品码'}
            </button>
          </>
        )}
        <span className="ml-auto text-xs text-gray-500">共 {rows.length} 个，每页 {PAGE_SIZE} 个</span>
      </div>

      {loading ? (
        <div className="text-center text-gray-400 py-10">加载中…</div>
      ) : rows.length === 0 ? (
        <div className="bg-white rounded-xl shadow p-10 text-center text-gray-400">
          <div className="text-5xl mb-3">🪑</div>
          <div>{data.rows.length ? '没有符合条件的产品' : `${country}还没有 DropHW 产品`}</div>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
          {pageRows.map(p => (
            <div key={p.sku} className="card-hover bg-white rounded-xl shadow overflow-hidden flex flex-col">
              <Link to={`${detailBase}/${data.code}/${encodeURIComponent(p.sku)}`} className="aspect-square bg-gray-50 relative block"
                title="查看产品详情">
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
              </Link>
              <div className="p-3 flex-1 flex flex-col gap-1">
                <div className="text-xs text-blue-600 font-mono">SKU: {p.sku}</div>
                <Link to={`${detailBase}/${data.code}/${encodeURIComponent(p.sku)}`} title={p.title || ''}
                  className="text-sm text-gray-800 line-clamp-2 min-h-[2.5rem] hover:text-brand">{p.title || '—'}</Link>
                <div className="mt-auto text-lg font-semibold text-gray-900">
                  {p.price != null ? `${data.currency}${p.price.toFixed(2)}` : '—'}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {!loading && pages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
          <button className="btn btn-ghost border py-1" disabled={cur === 0} onClick={() => goPage(cur - 1)}>上一页</button>
          <span>{cur + 1} / {pages}</span>
          <button className="btn btn-ghost border py-1" disabled={cur + 1 >= pages} onClick={() => goPage(cur + 1)}>下一页</button>
        </div>
      )}
      {pickResult && <PickResult r={pickResult} onClose={() => setPickResult(null)} />}
    </div>
  );
}

function PickResult({ r, onClose }) {
  const copy = () => navigator.clipboard?.writeText(r.pick_code)
    .then(() => alert('已复制'), () => prompt('复制下面的选品码：', r.pick_code));
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-xl p-5 w-full max-w-sm space-y-3" onClick={e => e.stopPropagation()}>
        <div className="font-bold">🎯 选品码已生成</div>
        <div className="text-3xl font-mono tracking-widest text-center text-blue-700 select-all">{r.pick_code}</div>
        <div className="text-sm text-gray-600">
          {r.country} · {r.sku_count} 个 SKU。在 AI 工具「AI 指令 → ERP选品上架」的「选品码」里填这个码；
          店铺里已上架的会自动跳过。最后一次使用后 7 天内有效。
        </div>
        <div className="flex gap-2 justify-end">
          <button className="btn btn-primary" onClick={copy}>复制</button>
          <button className="btn btn-ghost border" onClick={onClose}>关闭</button>
        </div>
      </div>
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
        const { data } = await api.post('/solidwood/admin/images', fd, {
          onUploadProgress: e => e.total && setMsg({ ok: true, text: `上传中 ${Math.round(e.loaded / e.total * 100)}%…` }),
        });
        const imgs = data.skus.reduce((s, x) => s + x.count, 0);
        const errs = data.errors.map(e => `${e.zip}：${e.error}`);
        setMsg({ ok: !errs.length, text: `已保存 ${data.skus.length} 个 SKU 的图片（${imgs} 张）${errs.length ? `；失败 ${errs.length} 个：${errs.join('；')}` : ''}` });
      } else {
        const { data } = await api.post(`/solidwood/admin/products/${encodeURIComponent(country)}`, fd);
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
        导入产品表会替换{country}的全部 DropHW 产品，不影响 DropLJ 商品。和上一份表相比库存减少的数量会记入爆款分析。
      </div>
      {msg && <div className={`text-sm ${msg.ok ? 'text-green-700' : 'text-red-600'}`}>{msg.text}</div>}
    </div>
  );
}
