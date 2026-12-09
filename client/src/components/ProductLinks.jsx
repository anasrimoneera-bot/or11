import { Link } from 'react-router-dom';

// 订单（所有状态）：按订单国家 + SKU 在新标签页打开产品展示的商品详情页，保留订单页（多个 SKU 时每个 SKU 一个链接）
const countryCode = { 美国: 'US', 英国: 'GB', 德国: 'DE', 法国: 'FR', 荷兰: 'NL', 意大利: 'IT', 西班牙: 'ES', 波兰: 'PL' };

export default function ProductLinks({ order, base, className = '' }) {
  const skus = order.skus || [];
  if (!skus.length) return null;
  const cc = countryCode[order.country] || order.country;
  const to = (sku) => `${base}/${encodeURIComponent(cc)}/${encodeURIComponent(sku)}`;
  const cls = `text-indigo-600 hover:underline whitespace-nowrap ${className}`;
  const newTab = { target: '_blank', rel: 'noopener noreferrer' };
  if (skus.length === 1) {
    return <Link to={to(skus[0])} {...newTab} className={cls} title={`查看商品 ${skus[0]} 详情`} onClick={e => e.stopPropagation()}>🛍️ 查看商品</Link>;
  }
  return (
    // 多个 SKU 竖排，保持操作列窄（与其它操作按钮同样右对齐）
    <span className="inline-flex flex-col items-end gap-0.5">
      {skus.map(s => (
        <Link key={s} to={to(s)} {...newTab} className={cls} title={`查看商品 ${s} 详情`} onClick={e => e.stopPropagation()}>🛍️ {s}</Link>
      ))}
    </span>
  );
}

// 亚马逊各站点域名：订单国家 + ASIN → 该站点的商品详情页
const AMAZON_DOMAIN = {
  美国: 'amazon.com', 英国: 'amazon.co.uk', 德国: 'amazon.de', 法国: 'amazon.fr',
  意大利: 'amazon.it', 西班牙: 'amazon.es', 荷兰: 'amazon.nl', 波兰: 'amazon.pl',
};
export const amazonUrl = (country, asin) => `https://www.${AMAZON_DOMAIN[country] || 'amazon.com'}/dp/${encodeURIComponent(asin)}`;

// 订单里商品的亚马逊 ASIN：新窗口打开对应站点的商品页（多个 ASIN 时每个一个链接，竖排）
export function AmazonLinks({ order, className = '' }) {
  const asins = order.asins || [];
  if (!asins.length) return null;
  const cls = `text-amber-700 hover:underline whitespace-nowrap ${className}`;
  const link = (a, label) => (
    <a key={a} href={amazonUrl(order.country, a)} target="_blank" rel="noopener noreferrer" className={cls}
      title={`在亚马逊${order.country || ''}站打开 ASIN ${a}`} onClick={e => e.stopPropagation()}>{label}</a>
  );
  if (asins.length === 1) return link(asins[0], '🅰 亚马逊');
  return <span className="inline-flex flex-col items-end gap-0.5">{asins.map(a => link(a, `🅰 ${a}`))}</span>;
}
