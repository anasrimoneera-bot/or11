import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import api from '../api';
import { currencySymbol } from './Catalog.jsx';
import CopyButton from '../components/CopyButton.jsx';
import PatentCheck from '../components/PatentCheck.jsx';
import KeywordPanel from '../components/KeywordPanel.jsx';

// 商品详情：图片（总表 Image 1-9）、标题、分类、采购价、库存、详情描述、属性。
// 有父子变体（同一 F-SKU）时显示颜色 / 尺寸 / 全部款式，点哪个子体就换成它的图片和资料
export default function CatalogDetail() {
  const { country, code } = useParams();
  const navigate = useNavigate();
  const base = useLocation().pathname.startsWith('/admin') ? '/admin/catalog' : '/catalog';
  const [item, setItem] = useState(null);
  const [error, setError] = useState('');
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    // 切换子体时先留着上一款，加载完再换，页面不闪
    setError(''); setLoading(true);
    api.get('/catalog/item', { params: { country, code } })
      .then(r => { setItem(r.data); setActive(0); })
      .catch(e => setError(e.response?.data?.error || '加载失败'))
      .finally(() => setLoading(false));
  }, [country, code]);
  // 换子体不新增历史记录：「返回上一页」直接回到列表
  const pickVariant = (c) => navigate(`${base}/${country}/${encodeURIComponent(c)}`, { replace: true });

  const back = <button onClick={() => navigate(-1)} className="text-sm text-gray-500 hover:text-brand">‹ 返回上一页</button>;
  if (error) return <div className="space-y-4 max-w-6xl mx-auto">{back}<div className="bg-white rounded-xl border p-6 text-center text-gray-400">{error}</div></div>;
  if (!item) return <div className="p-6 text-center text-gray-400">加载中...</div>;

  const sym = currencySymbol[item.country] || '$';
  const img = item.images[active];
  return (
    <div className={`space-y-4 max-w-6xl mx-auto ${loading ? 'opacity-60 pointer-events-none' : ''}`}>
      {back}
      <div className="bg-white rounded-xl shadow p-4 md:p-6 grid md:grid-cols-2 gap-6">
        <div className="space-y-3 min-w-0">
          <div className="aspect-square bg-gray-50 rounded-lg flex items-center justify-center overflow-hidden">
            {img
              ? <img src={img} alt="" className="max-w-full max-h-full object-contain" />
              : <span className="text-6xl text-gray-300">📦</span>}
          </div>
          {item.images.length > 1 && (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {item.images.map((u, i) => (
                <button key={u + i} onClick={() => setActive(i)}
                  className={`w-16 h-16 shrink-0 rounded border-2 overflow-hidden bg-gray-50 ${i === active ? 'border-blue-500' : 'border-transparent hover:border-gray-300'}`}>
                  <img src={u} alt="" loading="lazy" className="w-full h-full object-contain" />
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-4 min-w-0">
          <div className="flex flex-wrap gap-2 text-xs">
            <span className="px-2 py-1 rounded-full bg-blue-50 text-blue-700 font-mono">SKU: {item.code}</span>
            <span className="px-2 py-1 rounded-full bg-amber-50 text-amber-700">{country} {item.country}</span>
            {item.family?.length > 1 && <span className="px-2 py-1 rounded-full bg-blue-600 text-white">共 {item.family.length} 款</span>}
          </div>
          <h1 className="text-xl md:text-2xl font-bold break-words">{item.name || item.code}</h1>
          {item.category_path && (
            <div className="text-sm text-gray-500">
              所属类目：
              {/* 每一级都可点击，回到产品列表并按该级分类筛选 */}
              {item.category_path.split(' > ').map((seg, i, all) => (
                <span key={i}>
                  {i > 0 && <span className="mx-1 text-gray-400">›</span>}
                  <Link className="text-brand hover:underline"
                    to={`${base}?${new URLSearchParams({ country: item.country, cat: all.slice(0, i + 1).join(' > ') })}`}
                    title={item.category_label?.split(' > ')[i] || seg}>{item.category_zh?.[i] || item.category_label?.split(' > ')[i] || seg}</Link>
                </span>
              ))}
              {/* 英文类目原文：可选中、一键复制（上架填类目用） */}
              <div className="mt-1 flex items-start gap-1 text-xs text-gray-400">
                <span className="select-text break-words">{item.category_label || item.category_path}</span>
                <CopyButton text={item.category_label || item.category_path} title="复制英文类目" />
              </div>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3 border-t pt-4">
            <div className="rounded-lg bg-blue-50 p-3">
              <div className="text-xs text-blue-600">采购价</div>
              <div className="text-xl font-bold text-blue-700">{sym}{item.price.toFixed(2)}</div>
            </div>
            <div className="rounded-lg bg-green-50 p-3">
              <div className="text-xs text-green-600">库存</div>
              <div className={`text-xl font-bold ${item.stock > 0 ? 'text-red-600' : 'text-gray-400'}`}>{item.stock > 0 ? item.stock : '缺货'}</div>
            </div>
          </div>
          {item.family?.length > 1 && <Variants item={item} sym={sym} onPick={pickVariant} />}
        </div>
      </div>

      <PatentCheck country={item.country} code={item.code} />
      <KeywordPanel source="droplj" country={item.country} code={item.code} />
      {item.description && <Section title="🔍 产品详情" text={item.description} />}
      {item.properties && <Section title="产品属性" text={item.properties} />}
    </div>
  );
}

// 子体规格：颜色 / 尺寸（有不止一种才显示）+ 全部款式缩略图。
// 颜色、尺寸相同但还有别的区别（如 2 区 / 3 区）的子体，在「全部款式」里都能点到
function Variants({ item, sym, onPick }) {
  const fam = item.family;
  const cur = fam.find(v => v.code === item.code) || { color: item.color, size: item.size };
  const uniq = (k) => [...new Set(fam.map(v => v[k]).filter(Boolean))];
  const colors = uniq('color');
  const sizes = uniq('size');
  const showColor = colors.length > 1;
  const showSize = sizes.length > 1;
  // 选某个颜色 / 尺寸：另一项尽量保持不变，没有这个组合就换成有这个值的第一款
  const pickBy = (k, val) => {
    const other = k === 'color' ? 'size' : 'color';
    const hit = fam.find(v => v[k] === val && v[other] === cur[other]) || fam.find(v => v[k] === val);
    if (hit && hit.code !== item.code) onPick(hit.code);
  };
  // 和当前另一项能组合出来的值实线显示，组合不出来的虚线（点了会连另一项一起换）
  const fits = (k, val) => {
    const other = k === 'color' ? 'size' : 'color';
    const showOther = k === 'color' ? showSize : showColor;
    return fam.some(v => v[k] === val && (!showOther || v[other] === cur[other]));
  };
  const chip = (on, ok) => (on ? 'border-brand bg-brand-50 text-brand font-medium'
    : ok ? 'border-gray-200 hover:border-gray-400' : 'border-dashed border-gray-300 text-gray-400');
  return (
    <div className="space-y-4 border-t pt-4">
      {showColor && (
        <div>
          <div className="text-sm text-gray-600 mb-1.5">颜色：<b className="text-gray-900">{cur.color || '—'}</b></div>
          <div className="flex flex-wrap gap-2">
            {colors.map(c => {
              const pic = (fam.find(v => v.color === c && v.size === cur.size) || fam.find(v => v.color === c))?.image_url;
              return (
                <button key={c} type="button" onClick={() => pickBy('color', c)} title={c}
                  className={`w-16 rounded-lg border-2 overflow-hidden text-[11px] bg-white ${chip(c === cur.color, fits('color', c))}`}>
                  <div className="w-full aspect-square bg-gray-50 flex items-center justify-center">
                    {pic ? <img src={pic} alt="" loading="lazy" className="w-full h-full object-contain" /> : <span className="text-gray-300">📦</span>}
                  </div>
                  <div className="px-1 py-0.5 truncate">{c}</div>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {showSize && (
        <div>
          <div className="text-sm text-gray-600 mb-1.5">尺寸：<b className="text-gray-900">{cur.size || '—'}</b></div>
          <div className="flex flex-wrap gap-2">
            {sizes.map(s => (
              <button key={s} type="button" onClick={() => pickBy('size', s)}
                className={`px-3 py-1.5 rounded-lg border text-sm ${chip(s === cur.size, fits('size', s))}`}>{s}</button>
            ))}
          </div>
        </div>
      )}
      <div>
        <div className="text-sm text-gray-600 mb-1.5">全部款式（{fam.length}）</div>
        <div className="grid grid-cols-4 sm:grid-cols-5 gap-2 max-h-80 overflow-y-auto pr-1">
          {fam.map(v => (
            <button key={v.code} type="button" onClick={() => v.code !== item.code && onPick(v.code)} title={v.title || v.code}
              className={`relative rounded-lg border-2 overflow-hidden text-left bg-white ${v.code === item.code ? 'border-brand' : 'border-gray-100 hover:border-gray-300'}`}>
              <div className="aspect-square bg-gray-50 flex items-center justify-center">
                {v.image_url ? <img src={v.image_url} alt="" loading="lazy" className="w-full h-full object-contain" /> : <span className="text-gray-300">📦</span>}
              </div>
              <div className="px-1 py-0.5 text-[10px] leading-tight">
                <div className="truncate text-gray-700">{[v.color, v.size].filter(Boolean).join(' · ') || v.code}</div>
                <div className="flex justify-between gap-1 text-gray-500">
                  <span className="font-mono">{v.code}</span><span>{sym}{v.price.toFixed(2)}</span>
                </div>
              </div>
              {!(v.stock > 0) && <span className="absolute top-1 right-1 text-[10px] bg-gray-400 text-white rounded px-1">缺货</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function Section({ title, text }) {
  return (
    <div className="bg-white rounded-xl shadow p-4 md:p-6">
      <h2 className="font-semibold mb-3">{title}</h2>
      <div className="bg-gray-50 rounded-lg p-4 text-sm text-gray-700 leading-relaxed whitespace-pre-line break-words">{text}</div>
    </div>
  );
}
