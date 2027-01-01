import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api from '../api';
import { StorePicker, ListedChips, PickBar, PickResults, PICK_COUNTRIES } from './BestsellerShelf.jsx';

// 爆款分析：按最近 N 天供应商库存减少量排名（库存减少 ≈ 卖出），没有库存减少的商品不参与。
// 嵌在各供货来源的产品页里（网址带 view=best）；国家沿用产品页的 country 参数，页码用 bpage 不和列表的 page 冲突。
const WINDOWS = [3, 7, 10, 15];
const PAGE_SIZE = 50;

// 产品页标题旁的「产品列表 / 爆款分析」切换
export function ViewTabs({ best, onChange }) {
  return (
    <div className="flex gap-1 bg-gray-100 rounded-lg p-1" role="group" aria-label="切换视图">
      {[[false, '产品列表'], [true, '🔥 爆款分析']].map(([v, label]) => (
        <button key={label} type="button" onClick={() => onChange(v)} aria-pressed={best === v}
          className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${best === v ? 'bg-white text-brand shadow-secondary' : 'text-gray-600 hover:text-gray-900'}`}>
          {label}
        </button>
      ))}
    </div>
  );
}

// source：droplj / drophw / drophr；countries：[{ name, code }]；currency：国家 → 币种符号；detailHref(sku, 国家码) → 详情页地址
// shelf：显示店铺上架情况、可生成选品码（DropHR 暂不接入 AI 工具，不传）
export default function BestsellerPanel({ source, countries, currency, detailHref, shelf = false }) {
  const [sp, setSp] = useSearchParams();
  const country = countries.some(c => c.name === sp.get('country')) ? sp.get('country') : countries[0].name;
  const days = WINDOWS.includes(Number(sp.get('days'))) ? Number(sp.get('days')) : 7;
  const page = Number(sp.get('bpage')) || 0;
  // 所选店铺 / 只看未上架放在网址里（bshops 逗号分隔）
  const shops = shelf ? (sp.get('bshops') || '').split(',').filter(Boolean) : [];
  const unlisted = shops.length > 0 && sp.get('bunl') === '1';
  // 筛选：bstock=1 排除当前库存为 0 的；bmin = 所选天数里至少减少几件（默认 1 = 有减少就算）
  const inStock = sp.get('bstock') === '1';
  const minDrop = Math.max(1, Math.floor(Number(sp.get('bmin')) || 1));
  const [minInput, setMinInput] = useState(String(minDrop));
  useEffect(() => { setMinInput(String(minDrop)); }, [minDrop]);
  const filterParams = { ...(inStock ? { in_stock: '1' } : {}), ...(minDrop > 1 ? { min_drop: minDrop } : {}) };
  const update = (patch) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === 0) next.delete(k); else next.set(k, String(v)); }
    setSp(next, { replace: true });
  };
  const applyMin = (raw) => {
    const n = Math.max(1, Math.floor(Number(raw) || 1));
    setMinInput(String(n));
    if (n !== minDrop) update({ bmin: n === 1 ? null : n, bpage: 0 });
  };
  const code = countries.find(c => c.name === country)?.code;
  const sym = currency[country] || '$';

  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const shopsKey = shops.join(',');
  useEffect(() => {
    setLoading(true);
    setError('');
    const params = {
      source, country, days, limit: PAGE_SIZE, offset: page * PAGE_SIZE, ...filterParams,
      ...(shopsKey ? { stores: shopsKey } : {}), ...(unlisted ? { unlisted: '1' } : {}),
    };
    api.get('/catalog/bestsellers', { params })
      .then(r => setData(r.data))
      .catch(e => { setData(null); setError(e.response?.data?.error || '加载失败，请稍后重试'); })
      .finally(() => setLoading(false));
    // eslint-disable-next-line
  }, [source, country, days, page, shopsKey, unlisted, inStock, minDrop]);

  // 店铺列表（该国家的上架数据）；勾选的爆款（换国家 / 天数就清空，换店铺不清：每个店铺生成时由服务端去掉已上架的）
  const [stores, setStores] = useState([]);
  useEffect(() => {
    if (!shelf) return;
    api.get('/catalog/stores', { params: { country } }).then(r => setStores(r.data.stores || [])).catch(() => setStores([]));
  }, [shelf, country]);
  const [selected, setSelected] = useState(() => new Set());
  const [allMode, setAllMode] = useState(false);
  const clearSel = () => { setSelected(new Set()); setAllMode(false); };
  useEffect(clearSel, [country, days, inStock, minDrop]);
  const toggle = (code) => { setAllMode(false); setSelected(prev => { const n = new Set(prev); n.has(code) ? n.delete(code) : n.add(code); return n; }); };
  const [picking, setPicking] = useState(false);
  const [pickResults, setPickResults] = useState(null); // { results, familyAdded }
  const [withFamily, setWithFamily] = useState(true);   // 只有 DropLJ 有父子数据
  const generate = async () => {
    const name = prompt('给这批选品起个名字（可留空；每个店铺一个选品码，名字后面会加店铺名）：', `爆款 近${days}天`);
    if (name === null) return;
    setPicking(true);
    try {
      const { data: r } = await api.post('/shelf/bestseller-selections', {
        source, country, days, stores: shops, name, with_family: withFamily, ...filterParams, ...(allMode ? { all: true } : { skus: [...selected] }),
      });
      setPickResults({ results: r.results, familyAdded: r.family_added || 0 });
      clearSel();
    } catch (e) {
      alert(e.response?.data?.error || '生成选品码失败');
    } finally {
      setPicking(false);
    }
  };

  const pages = Math.max(1, Math.ceil((data?.total || 0) / PAGE_SIZE));
  const rows = data?.rows || [];
  // 已累计几天的数据（UTC 日期，含今天）。不满所选天数时就按已有的天数累计，每天滚动补满
  const trackedDays = data?.tracked_since
    ? Math.floor((Date.parse(new Date().toISOString().slice(0, 10)) - Date.parse(data.tracked_since)) / 86400000) + 1
    : 0;

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-500">按供应商库存减少量排名：库存减少越多，说明卖得越快。期间库存没有减少的商品不参与排名。</p>

      <div className="bg-white rounded-xl shadow p-3 flex flex-col sm:flex-row sm:items-center gap-3">
        <select className="field sm:w-40" value={country} onChange={e => update({ country: e.target.value, bpage: 0 })} aria-label="国家">
          {countries.map(c => <option key={c.code} value={c.name}>{c.code} {c.name}</option>)}
        </select>
        <div className="flex gap-1 bg-gray-100 rounded-lg p-1" role="group" aria-label="统计天数">
          {WINDOWS.map(n => (
            <button key={n} type="button" onClick={() => update({ days: n === 7 ? null : n, bpage: 0 })} aria-pressed={days === n}
              className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${days === n ? 'bg-white text-brand shadow-secondary' : 'text-gray-600 hover:text-gray-900'}`}>
              近 {n} 天
            </button>
          ))}
        </div>
        <div className="text-xs text-gray-500 sm:ml-auto">
          {trackedDays > 0 ? `已累计 ${trackedDays} 天数据（${data.tracked_since} 起）` : ''}
          {data?.last_sync ? ` · 库存最近更新 ${new Date(data.last_sync).toLocaleString()}` : ''}
        </div>
      </div>
      <div className="bg-white rounded-xl shadow px-3 py-2 flex items-center gap-4 flex-wrap text-sm text-gray-600">
        <label className="inline-flex items-center gap-1.5">
          近 {days} 天至少减少
          <input type="number" min="1" step="1" className="field w-20 py-1 text-sm" value={minInput} aria-label="至少减少几件"
            onChange={e => setMinInput(e.target.value)}
            onBlur={e => applyMin(e.currentTarget.value)}
            onKeyDown={e => e.key === 'Enter' && applyMin(e.currentTarget.value)} />
          件
        </label>
        <label className="inline-flex items-center gap-1 cursor-pointer">
          <input type="checkbox" checked={inStock} onChange={e => update({ bstock: e.target.checked ? 1 : null, bpage: 0 })} />
          排除当前库存为 0 的
        </label>
        {data && <span className="text-xs text-gray-500">符合条件 <b>{data.total}</b> 个</span>}
      </div>
      {trackedDays > 0 && days > trackedDays && (
        <div className="text-xs text-gray-500 -mt-2">
          目前只有 {trackedDays} 天的数据，「近 {days} 天」先按这 {trackedDays} 天累计排名，之后每天滚动累计，满 {days} 天后按最近 {days} 天计算。
        </div>
      )}

      {shelf && (
        <div className="bg-white rounded-xl shadow p-3">
          <StorePicker stores={stores} selected={shops}
            onChange={(list) => update({ bshops: list.join(',') || null, bunl: list.length ? sp.get('bunl') : null, bpage: 0 })}
            unlisted={unlisted} onUnlisted={(v) => update({ bunl: v ? 1 : null, bpage: 0 })} />
        </div>
      )}
      {shelf && rows.length > 0 && (
        <PickBar country={country} count={selected.size} allMode={allMode} total={data?.total || 0} shopsCount={shops.length}
          picking={picking} onSelectAll={() => setAllMode(true)} onClear={clearSel} onGenerate={generate}
          withFamily={source === 'droplj' ? withFamily : null} onWithFamily={setWithFamily} />
      )}
      {pickResults && <PickResults results={pickResults.results} familyAdded={pickResults.familyAdded} onClose={() => setPickResults(null)} />}

      {error && <div className="bg-red-50 border border-red-200 text-red-600 text-sm rounded-lg p-3">{error}</div>}
      {loading && !data && <div className="p-6 text-center text-gray-400">加载中...</div>}
      {data && rows.length === 0 && (
        <div className="bg-white rounded-xl shadow p-10 text-center text-gray-400">
          {unlisted
            ? `近 ${days} 天的爆款在所选店铺都已上架`
            : data.tracked_since
              ? `近 ${days} 天 ${country} 没有库存减少的商品`
              : '还没有库存变化记录：每次更新供应商库存时记录减少量，下次更新后就开始显示排名，之后按天滚动累计'}
        </div>
      )}

      {rows.length > 0 && (
        <RankTable rows={rows} days={days} sym={sym} link={(r) => detailHref(r.code, code)} shops={shops}
          pick={shelf && PICK_COUNTRIES.includes(country) ? { isOn: (c) => allMode || selected.has(c), toggle, all: allMode } : null} />
      )}

      {pages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
          <button className="btn btn-ghost py-1" disabled={page === 0} onClick={() => update({ bpage: page - 1 })}>上一页</button>
          <span>{page + 1} / {pages}</span>
          <button className="btn btn-ghost py-1" disabled={page + 1 >= pages} onClick={() => update({ bpage: page + 1 })}>下一页</button>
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

// pick：可勾选（{ isOn(code), toggle(code), all }）；shops：所选店铺，每行显示在这些店铺的上架情况
function RankTable({ rows, days, sym, link, shops = [], pick = null }) {
  const pageOn = pick && rows.every(r => pick.isOn(r.code));
  const togglePage = () => rows.forEach(r => { if (pick.isOn(r.code) === pageOn) pick.toggle(r.code); });
  const box = (r) => pick && (
    <input type="checkbox" checked={pick.isOn(r.code)} disabled={pick.all} onChange={() => pick.toggle(r.code)}
      onClick={e => e.stopPropagation()} aria-label={`选中 ${r.code}`} />
  );
  return (
    <>
      {/* 手机端：卡片 */}
      <div className="md:hidden space-y-2">
        {rows.map(r => (
          <div key={r.code} className="bg-white rounded-xl shadow p-3 flex items-center gap-3">
            {box(r)}
            <Link to={link(r)} className="flex-1 min-w-0 flex items-center gap-3">
              <span className="w-7 text-center font-bold text-gray-400 tabular-nums">{r.rank}</span>
              <Thumb url={r.image_url} />
              <div className="flex-1 min-w-0">
                <div className="text-sm text-gray-900 line-clamp-2">{r.name || '—'}</div>
                <div className="text-xs text-gray-500 mt-0.5">SKU {r.code} · 库存 {r.stock ?? '—'}</div>
                <div className="mt-1"><ListedChips listed={r.listed} shops={shops} /></div>
              </div>
            </Link>
            <div className="text-right shrink-0">
              <div className="text-lg font-bold text-gray-900 tabular-nums">−{r[`d${days}`]}</div>
              <div className="text-[11px] text-gray-400">近 {days} 天</div>
            </div>
          </div>
        ))}
      </div>

      {/* 电脑端：表格 */}
      <div className="hidden md:block bg-white rounded-xl shadow overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr>
              {pick && (
                <th className="px-3 py-2 w-10">
                  <input type="checkbox" checked={pageOn} disabled={pick.all} onChange={togglePage} aria-label="全选本页" title="全选本页" />
                </th>
              )}
              <th className="px-3 py-2 text-center w-14">排名</th>
              <th className="px-3 py-2 text-left">商品</th>
              {shops.length > 0 && <th className="px-3 py-2 text-left">店铺上架</th>}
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
                {pick && <td className="px-3 py-2">{box(r)}</td>}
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
                {shops.length > 0 && <td className="px-3 py-2"><ListedChips listed={r.listed} shops={shops} /></td>}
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
