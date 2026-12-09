import { useEffect, useState } from 'react';

// 订单里各 SKU 的商品主图缩略图（order.sku_images：[{ sku, url }]），点击放大查看；多图可左右切换
export default function SkuThumbs({ order, size = 'w-12 h-12', max = 3 }) {
  const imgs = order.sku_images || [];
  const [open, setOpen] = useState(null); // 当前放大的图片下标
  if (!imgs.length) return null;
  const shown = imgs.slice(0, max);
  return (
    <>
      <span className="inline-flex items-center gap-1 shrink-0" onClick={e => e.stopPropagation()}>
        {shown.map((im, i) => (
          <button key={im.sku} type="button" onClick={() => setOpen(i)} title={`SKU ${im.sku}，点击放大`}
            className={`${size} rounded border bg-white overflow-hidden hover:ring-2 hover:ring-blue-400`}>
            <img src={im.url} alt={im.sku} loading="lazy" className="w-full h-full object-contain"
              onError={e => { e.currentTarget.parentElement.style.display = 'none'; }} />
          </button>
        ))}
        {imgs.length > max && (
          <button type="button" onClick={() => setOpen(max)} className="text-xs text-gray-500 hover:text-blue-600">+{imgs.length - max}</button>
        )}
      </span>
      {open != null && <Lightbox imgs={imgs} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />}
    </>
  );
}

function Lightbox({ imgs, index, onIndex, onClose }) {
  const n = imgs.length;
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
  const im = imgs[index];
  return (
    <div className="fixed inset-0 z-[60] bg-black/80 flex items-center justify-center p-4" onClick={e => { e.stopPropagation(); onClose(); }}>
      <div className="relative max-w-[90vw]" onClick={e => e.stopPropagation()}>
        <img src={im.url} alt={im.sku} className="max-w-[90vw] max-h-[80vh] object-contain bg-white rounded shadow-2xl" />
        <div className="text-center text-white text-sm mt-2 font-mono">SKU {im.sku}{n > 1 ? `（${index + 1}/${n}）` : ''}</div>
        <button type="button" onClick={onClose} title="关闭 (Esc)"
          className="absolute -top-3 -right-3 w-8 h-8 rounded-full bg-white text-gray-700 shadow text-lg leading-none">×</button>
        {n > 1 && <>
          <button type="button" onClick={() => go(-1)} className="absolute left-2 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white/80 hover:bg-white text-xl">‹</button>
          <button type="button" onClick={() => go(1)} className="absolute right-2 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white/80 hover:bg-white text-xl">›</button>
        </>}
      </div>
    </div>
  );
}
