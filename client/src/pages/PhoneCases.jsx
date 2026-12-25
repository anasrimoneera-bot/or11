import { Link, useLocation } from 'react-router-dom';

// 定制手机壳专属页。商品资料（图片 / 名称）到位后填入 products：
// { id, name, image_url }
const products = [];

export default function PhoneCases() {
  const base = useLocation().pathname.startsWith('/admin') ? '/admin/catalog' : '/catalog';

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">📱 定制手机壳</h1>
        <Link to={base} className="btn btn-ghost border text-sm">← 返回产品展示</Link>
      </div>

      {products.length === 0 ? (
        <div className="bg-white rounded-xl shadow border p-10 text-center text-gray-400">
          <div className="text-5xl mb-3">📱</div>
          <div>定制手机壳产品资料准备中，图片和名称上线后在此展示</div>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
          {products.map(p => (
            <div key={p.id} className="bg-white rounded-xl shadow border overflow-hidden flex flex-col">
              <div className="aspect-square bg-gray-50">
                {p.image_url
                  ? <img src={p.image_url} alt="" loading="lazy" className="w-full h-full object-contain" />
                  : <div className="w-full h-full flex items-center justify-center text-4xl text-gray-300">📱</div>}
              </div>
              <div className="p-3 text-sm text-gray-800 line-clamp-2 min-h-[2.5rem]" title={p.name || ''}>{p.name || '—'}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
