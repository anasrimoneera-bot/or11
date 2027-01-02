import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import api from '../api';
import CopyButton from '../components/CopyButton.jsx';
import PatentCheck from '../components/PatentCheck.jsx';
import KeywordPanel from '../components/KeywordPanel.jsx';

// DropHR 产品详情：图片、价格（含运费和加价的最终价）、库存、卖点、描述、参数、尺寸 / 重量 / 包装
export default function DropHRDetail() {
  const { sku } = useParams();
  const navigate = useNavigate();
  const listBase = `${useLocation().pathname.startsWith('/admin') ? '/admin' : ''}/catalog/drophr`;
  const [item, setItem] = useState(null);
  const [error, setError] = useState('');
  const [active, setActive] = useState(0);

  useEffect(() => {
    setItem(null); setError(''); setActive(0);
    api.get(`/homeroots/products/${encodeURIComponent(sku)}`)
      .then(r => setItem(r.data))
      .catch(e => setError(e.response?.data?.error || '加载失败'));
  }, [sku]);

  const back = <button onClick={() => navigate(-1)} className="text-sm text-gray-500 hover:text-brand">‹ 返回上一页</button>;
  if (error) return <div className="space-y-4 max-w-6xl mx-auto">{back}<div className="bg-white rounded-xl shadow p-6 text-center text-gray-400">{error}</div></div>;
  if (!item) return <div className="p-6 text-center text-gray-400">加载中...</div>;

  const img = item.images[active];
  const specs = specRows(item);
  return (
    <div className="space-y-4 max-w-6xl mx-auto">
      {back}
      <div className="bg-white rounded-xl shadow p-4 md:p-6 grid md:grid-cols-2 gap-6">
        <div className="space-y-3 min-w-0">
          <div className="aspect-square bg-gray-50 rounded-lg flex items-center justify-center overflow-hidden">
            {img ? <img src={img} alt="" className="max-w-full max-h-full object-contain" /> : <span className="text-6xl text-gray-300">🏠</span>}
          </div>
          {item.images.length > 1 && (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {item.images.map((u, i) => (
                <button key={u} onClick={() => setActive(i)} aria-label={`第 ${i + 1} 张图`}
                  className={`w-16 h-16 shrink-0 rounded border-2 overflow-hidden bg-gray-50 ${i === active ? 'border-brand' : 'border-transparent hover:border-gray-300'}`}>
                  <img src={u} alt="" loading="lazy" className="w-full h-full object-contain" />
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-4 min-w-0">
          <div className="flex flex-wrap gap-2 text-xs">
            <span className="px-2 py-1 rounded-full bg-brand-50 text-brand font-mono">SKU: {item.sku}</span>
            <span className="px-2 py-1 rounded-full bg-amber-50 text-amber-700">US 美国 · DropHR</span>
            {item.barcode && <span className="px-2 py-1 rounded-full bg-gray-100 text-gray-600 font-mono">UPC {item.barcode}</span>}
          </div>
          {item.category_path && (
            <div className="text-sm text-gray-500">
              所属类目：
              <Link to={`${listBase}?cat=${item.category_id}`} className="text-brand hover:underline">{item.category_path_zh || item.category_path}</Link>
              {/* 英文类目原文：可选中、一键复制（上架填类目用） */}
              <div className="mt-1 flex items-start gap-1 text-xs text-gray-400">
                <span className="select-text break-words">{item.category_path}</span>
                <CopyButton text={item.category_path} title="复制英文类目" />
              </div>
            </div>
          )}
          <h1 className="text-xl md:text-2xl font-bold break-words">{item.title || item.sku}</h1>
          <div className="grid grid-cols-2 gap-3 border-t pt-4">
            <div className="rounded-lg bg-brand-50 p-3">
              <div className="text-xs text-brand">采购价（含运费）</div>
              <div className="text-xl font-bold text-gray-900">{item.price != null ? `$${item.price.toFixed(2)}` : '暂无价格'}</div>
            </div>
            <div className="rounded-lg bg-green-50 p-3">
              <div className="text-xs text-green-700">库存</div>
              <div className="text-xl font-bold text-gray-900">{item.stock > 0 ? item.stock : '缺货'}</div>
              {item.eta && <div className="text-xs text-gray-500 mt-0.5">预计 {item.eta} 到货</div>}
            </div>
          </div>
          {item.family?.length > 1 && (
            <Variants item={item} onPick={(s) => navigate(`${listBase}/${encodeURIComponent(s)}`, { replace: true })} />
          )}
          {item.leadtime != null && <div className="text-sm text-gray-600">备货时间：{item.leadtime} 天内发货</div>}
          {item.bullets.length > 0 && (
            <ul className="list-disc list-inside text-sm text-gray-700 space-y-1">
              {item.bullets.map((b, i) => <li key={i}>{b}</li>)}
            </ul>
          )}
          {item.inventory_at && <div className="text-xs text-gray-400">价格库存更新于 {new Date(item.inventory_at).toLocaleString()}（HomeRoots Feed）</div>}
        </div>
      </div>

      <PatentCheck source="drophr" country="美国" code={item.sku} />
      <KeywordPanel source="drophr" country="美国" code={item.sku} />

      {specs.length > 0 && (
        <div className="bg-white rounded-xl shadow p-4 md:p-6">
          <h2 className="font-semibold mb-3">产品参数</h2>
          <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
            {specs.map(([k, v]) => (
              <div key={k} className="flex gap-3 border-b border-gray-100 py-1.5">
                <dt className="w-28 shrink-0 text-gray-500">{k}</dt><dd className="text-gray-900 break-words min-w-0">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {item.description && (
        <div className="bg-white rounded-xl shadow p-4 md:p-6">
          <h2 className="font-semibold mb-3">产品描述</h2>
          <div className="text-sm text-gray-700 whitespace-pre-line break-words">{item.description}</div>
        </div>
      )}
    </div>
  );
}

// 常见变体类型的中文名（feed 里共 40 多种，这些占绝大多数）；没有译名的显示英文原文
const TYPE_ZH = {
  size: '尺寸', color: '颜色', 'frame color': '框架颜色', 'seat color': '座面颜色', 'rug shape': '地毯形状', 'top color': '台面颜色',
  'mattress size': '床垫尺寸', 'doormat size': '地垫尺寸', 'base color': '底座颜色', width: '宽度', height: '高度',
  'bar chair type': '吧椅款式', 'upholstery color': '软包颜色', 'scent name': '香味', 'leg color': '腿部颜色', shape: '形状',
  'table shape': '桌面形状', 'number of lights': '灯头数量',
};
const typeLabel = (t) => TYPE_ZH[t.toLowerCase()] || t;

// 子体规格（同 DropLJ）：每种变体类型（Size / Color / Frame Color …，来自 parent_child feed）有不止一种取值才显示一排，
// 颜色类的带缩略图；下面是全部款式缩略图，点哪个就打开那个子体
function Variants({ item, onPick }) {
  const fam = item.family.map(m => ({ ...m, spec: Object.fromEntries(m.variants.map(x => [x.type, x.value])) }));
  const cur = fam.find(v => v.sku === item.sku) || fam[0];
  const valuesOf = (t) => [...new Set(fam.map(v => v.spec[t]).filter(Boolean))];
  const types = [...new Set(fam.flatMap(v => v.variants.map(x => x.type)))].filter(t => valuesOf(t).length > 1);
  // 选某个取值：其它类型尽量保持不变，没有这个组合就换成有这个值的第一款
  const pickBy = (t, val) => {
    const hit = fam.find(v => v.spec[t] === val && types.every(o => o === t || v.spec[o] === cur.spec[o])) || fam.find(v => v.spec[t] === val);
    if (hit && hit.sku !== item.sku) onPick(hit.sku);
  };
  // 和当前其它取值能组合出来的实线显示，组合不出来的虚线（点了会连其它类型一起换）
  const fits = (t, val) => fam.some(v => v.spec[t] === val && types.every(o => o === t || v.spec[o] === cur.spec[o]));
  const chip = (on, ok) => (on ? 'border-brand bg-brand-50 text-brand font-medium'
    : ok ? 'border-gray-200 hover:border-gray-400' : 'border-dashed border-gray-300 text-gray-400');
  const label = (v) => v.variants.map(x => x.value).join(' · ') || v.sku;
  return (
    <div className="space-y-4 border-t pt-4">
      {types.map(t => (
        <div key={t}>
          <div className="text-sm text-gray-600 mb-1.5">{typeLabel(t)}：<b className="text-gray-900">{cur.spec[t] || '—'}</b></div>
          <div className="flex flex-wrap gap-2">
            {valuesOf(t).map(val => {
              if (!/colou?r/i.test(t)) {
                return (
                  <button key={val} type="button" onClick={() => pickBy(t, val)}
                    className={`px-3 py-1.5 rounded-lg border text-sm ${chip(val === cur.spec[t], fits(t, val))}`}>{val}</button>
                );
              }
              const pic = (fam.find(v => v.spec[t] === val && types.every(o => o === t || v.spec[o] === cur.spec[o])) || fam.find(v => v.spec[t] === val))?.image_url;
              return (
                <button key={val} type="button" onClick={() => pickBy(t, val)} title={val}
                  className={`w-16 rounded-lg border-2 overflow-hidden text-[11px] bg-white ${chip(val === cur.spec[t], fits(t, val))}`}>
                  <div className="w-full aspect-square bg-gray-50 flex items-center justify-center">
                    {pic ? <img src={pic} alt="" loading="lazy" className="w-full h-full object-contain" /> : <span className="text-gray-300">🏠</span>}
                  </div>
                  <div className="px-1 py-0.5 truncate">{val}</div>
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <div>
        <div className="text-sm text-gray-600 mb-1.5">全部款式（{fam.length}）</div>
        <div className="grid grid-cols-4 sm:grid-cols-5 gap-2 max-h-80 overflow-y-auto pr-1">
          {fam.map(v => (
            <button key={v.sku} type="button" onClick={() => v.sku !== item.sku && onPick(v.sku)} title={v.title || v.sku}
              className={`relative rounded-lg border-2 overflow-hidden text-left bg-white ${v.sku === item.sku ? 'border-brand' : 'border-gray-100 hover:border-gray-300'}`}>
              <div className="aspect-square bg-gray-50 flex items-center justify-center">
                {v.image_url ? <img src={v.image_url} alt="" loading="lazy" className="w-full h-full object-contain" /> : <span className="text-gray-300">🏠</span>}
              </div>
              <div className="px-1 py-0.5 text-[10px] leading-tight">
                <div className="truncate text-gray-700">{label(v)}</div>
                <div className="flex justify-between gap-1 text-gray-500">
                  <span className="font-mono">{v.sku}</span><span>{v.price != null ? `$${v.price.toFixed(2)}` : '—'}</span>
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

const SCALE = { inches: '英寸', inch: '英寸', cm: '厘米', centimeters: '厘米' };
const WEIGHT = { pounds: '磅', lb: '磅', lbs: '磅', kg: '千克', kilograms: '千克' };
const unitOf = (map, u) => map[String(u || '').toLowerCase()] || u || '';
const dims = (d, scale) => (d && [d.width, d.depth, d.height].every(v => Number(v) > 0)
  ? `${Number(d.width)} × ${Number(d.depth)} × ${Number(d.height)} ${unitOf(SCALE, scale)}（宽 × 深 × 高）` : null);

function specRows(item) {
  const s = item.specs || {};
  const scale = s.dimensions?.scale || 'Inches';
  const rows = [
    ['产品尺寸', dims(s.dimensions, scale)],
    ['产品重量', s.weight?.weight ? `${Number(s.weight.weight)} ${unitOf(WEIGHT, s.weight.unit)}` : null],
    ['配送方式', s.shipping?.method ? `${s.shipping.method}${s.shipping.palletized ? '（托盘）' : ''}` : null],
    ['包装箱数', s.shipping?.number_of_cartons || null],
    ['包装总尺寸', dims(s.shipping?.total, scale)],
    ['包装总重量', s.shipping?.total?.weight ? `${Number(s.shipping.total.weight)} ${unitOf(WEIGHT, s.weight?.unit || 'Pounds')}` : null],
    ...(item.attributes || []).filter(a => a?.name && a.value != null && a.value !== '').map(a => [a.name, String(a.value)]),
  ];
  return rows.filter(([, v]) => v != null && v !== '');
}
