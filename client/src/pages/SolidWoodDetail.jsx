import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import api from '../api';
import KeywordPanel from '../components/KeywordPanel.jsx';

// 高端实木家具产品详情：图片、价格、库存、产品参数（尺寸 / 包装 / 重量 / 组装 / 配送 / 材质 / 颜色）、描述
export default function SolidWoodDetail() {
  const { country, sku } = useParams();
  const navigate = useNavigate();
  const [item, setItem] = useState(null);
  const [error, setError] = useState('');
  const [active, setActive] = useState(0);

  useEffect(() => {
    setItem(null); setError(''); setActive(0);
    api.get(`/solidwood/products/${encodeURIComponent(country)}/${encodeURIComponent(sku)}`)
      .then(r => setItem(r.data))
      .catch(e => setError(e.response?.data?.error || '加载失败'));
  }, [country, sku]);

  const back = <button onClick={() => navigate(-1)} className="text-sm text-gray-500 hover:text-brand">‹ 返回上一页</button>;
  if (error) return <div className="space-y-4 max-w-6xl mx-auto">{back}<div className="bg-white rounded-xl border p-6 text-center text-gray-400">{error}</div></div>;
  if (!item) return <div className="p-6 text-center text-gray-400">加载中...</div>;

  const img = item.images[active];
  const specs = specRows(item.specs);
  return (
    <div className="space-y-4 max-w-6xl mx-auto">
      {back}
      <div className="bg-white rounded-xl shadow p-4 md:p-6 grid md:grid-cols-2 gap-6">
        <div className="space-y-3 min-w-0">
          <div className="aspect-square bg-gray-50 rounded-lg flex items-center justify-center overflow-hidden">
            {img
              ? <img src={img} alt="" className="max-w-full max-h-full object-contain" />
              : <span className="text-6xl text-gray-300">🪑</span>}
          </div>
          {item.images.length > 1 && (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {item.images.map((u, i) => (
                <button key={u} onClick={() => setActive(i)}
                  className={`w-16 h-16 shrink-0 rounded border-2 overflow-hidden bg-gray-50 ${i === active ? 'border-blue-500' : 'border-transparent hover:border-gray-300'}`}>
                  <img src={u} alt="" loading="lazy" className="w-full h-full object-contain" />
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-4 min-w-0">
          <div className="flex flex-wrap gap-2 text-xs">
            <span className="px-2 py-1 rounded-full bg-blue-50 text-blue-700 font-mono">SKU: {item.sku}</span>
            <span className="px-2 py-1 rounded-full bg-amber-50 text-amber-700">{item.code} {item.country}</span>
            {!item.images.length && <span className="px-2 py-1 rounded-full bg-gray-100 text-gray-500">还没有图片</span>}
          </div>
          <h1 className="text-xl md:text-2xl font-bold break-words">{item.title || item.sku}</h1>
          <div className="grid grid-cols-2 gap-3 border-t pt-4">
            <div className="rounded-lg bg-blue-50 p-3">
              <div className="text-xs text-blue-600">采购价</div>
              <div className="text-xl font-bold text-blue-700">{item.price != null ? `${item.currency}${item.price.toFixed(2)}` : '—'}</div>
            </div>
            <div className="rounded-lg bg-green-50 p-3">
              <div className="text-xs text-green-600">库存</div>
              <div className={`text-xl font-bold ${item.stock > 0 ? 'text-red-600' : 'text-gray-400'}`}>{item.stock > 0 ? item.stock : '缺货'}</div>
            </div>
          </div>
          {specs.length > 0 && (
            <table className="w-full text-sm">
              <tbody>
                {specs.map(([k, v]) => (
                  <tr key={k} className="border-b last:border-0">
                    <td className="py-2 pr-3 text-gray-500 whitespace-nowrap align-top">{k}</td>
                    <td className="py-2 text-gray-800">{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <KeywordPanel source="drophw" country={item.country} code={item.sku} />

      {item.description && (
        <div className="bg-white rounded-xl shadow p-4 md:p-6">
          <h2 className="font-semibold mb-3">🔍 产品详情</h2>
          <div className="bg-gray-50 rounded-lg p-4 text-sm text-gray-700 leading-relaxed whitespace-pre-line break-words">{item.description}</div>
        </div>
      )}
    </div>
  );
}

const fmt = (n) => String(Number(n.toFixed(2)));
const one = (n) => String(Math.round(n * 10) / 10);

// 美国表是英寸 / 磅：后面括号补上厘米 / 千克
function size(v, unit) {
  if (!v) return null;
  const s = `${v.map(fmt).join(' × ')} ${unit}`;
  return unit === 'in' ? `${s}（${v.map(x => one(x * 2.54)).join(' × ')} cm）` : s;
}
function weight(v, unit) {
  if (!v) return null;
  return unit === 'lb' ? `${fmt(v)} lb（${one(v * 0.4536)} kg）` : `${fmt(v)} ${unit || ''}`.trim();
}

function specRows(s) {
  if (!s) return [];
  return [
    ['产品尺寸（宽 × 深 × 高）', size(s.size, s.unit)],
    ['包装尺寸（宽 × 深 × 高）', size(s.carton, s.unit)],
    ['包装体积', s.cubic_m ? `${String(Number(s.cubic_m.toFixed(3)))} m³` : null],
    ['产品重量', weight(s.weight, s.weight_unit)],
    ['包装重量（含箱）', weight(s.boxed_weight, s.weight_unit)],
    ['材质', s.material],
    ['颜色 / 表面', s.finish],
    ['组装', s.assembly],
    ['配送方式', s.shipping],
  ].filter(([, v]) => v);
}
