import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import api from '../api';

// 产品展示：按国家浏览可售商品（名称 / 分类 / 主图 / 库存 / 采购价）。
// 价格为后端算好的采购价（已含加价），页面不涉及 B2B 原价。
const countries = [
  { name: '美国', code: 'US' }, { name: '英国', code: 'GB' }, { name: '德国', code: 'DE' }, { name: '法国', code: 'FR' },
  { name: '意大利', code: 'IT' }, { name: '荷兰', code: 'NL' }, { name: '西班牙', code: 'ES' }, { name: '波兰', code: 'PL' },
];
export const currencySymbol = { 美国: '$', 英国: '£', 德国: '€', 法国: '€', 意大利: '€', 荷兰: '€', 西班牙: '€', 波兰: 'zł' };
const PAGE_SIZE = 24;

export default function Catalog() {
  // 筛选条件放在网址参数里：从商品详情页返回时保持原来的国家 / 分类 / 页码
  const [sp, setSp] = useSearchParams();
  const country = sp.get('country') || '美国';
  const query = sp.get('q') || ''; // 已提交的搜索词
  const category = sp.has('cat') ? sp.get('cat') : null; // null = 全部
  const inStock = sp.get('stock') === '1';
  const page = Number(sp.get('page')) || 0;
  const update = (patch) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) {
      // cat='' 表示「其他」分类，需要保留；其余空值直接去掉参数
      if (v === null || (v === '' && k !== 'cat') || v === false || v === 0) next.delete(k); else next.set(k, String(v === true ? 1 : v));
    }
    setSp(next, { replace: true });
  };
  const setPage = (fn) => update({ page: typeof fn === 'function' ? fn(page) : fn });
  const base = useLocation().pathname.startsWith('/admin') ? '/admin/catalog' : '/catalog';
  const [q, setQ] = useState(query);
  const [cats, setCats] = useState({ total: 0, categories: [] });
  const [data, setData] = useState({ rows: [], total: 0 });
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  // 仅 BOSS：勾选商品后从该国销售总表删除
  const [isOwner, setIsOwner] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [deleting, setDeleting] = useState(false);
  useEffect(() => { api.get('/auth/me').then(r => setIsOwner(!!r.data?.is_owner)).catch(() => {}); }, []);

  const loadCats = () => api.get('/catalog/categories', { params: { country } }).then(r => setCats(r.data)).catch(() => setCats({ total: 0, categories: [] }));
  useEffect(() => { loadCats(); /* eslint-disable-next-line */ }, [country]);

  useEffect(() => {
    setLoading(true);
    setSelected(new Set());
    const params = { country, limit: PAGE_SIZE, offset: page * PAGE_SIZE };
    if (query) params.q = query;
    if (category !== null) params.category = category;
    if (inStock) params.in_stock = '1';
    api.get('/catalog', { params })
      .then(r => setData(r.data))
      .catch(() => setData({ rows: [], total: 0 }))
      .finally(() => setLoading(false));
  }, [country, query, category, inStock, page, reload]);

  const toggleSel = (code) => setSelected(prev => {
    const next = new Set(prev);
    next.has(code) ? next.delete(code) : next.add(code);
    return next;
  });
  const allOnPage = data.rows.length > 0 && data.rows.every(r => selected.has(r.code));
  const deleteSelected = async () => {
    const skus = [...selected];
    if (!skus.length) return;
    if (!confirm(`确认从「${country}」销售总表删除选中的 ${skus.length} 个商品？\n\nSKU：${skus.slice(0, 10).join('、')}${skus.length > 10 ? ' …' : ''}\n\n删除后产品展示、库存价格更新下载中都不再出现这些商品，总表文件里对应的行也会删除，无法恢复。`)) return;
    setDeleting(true);
    try {
      const { data: r } = await api.post(`/admin/products/master-delete/${encodeURIComponent(country)}`, { skus });
      alert(`已删除 ${r.deleted} 个商品，总表文件正在后台同步更新`);
      setReload(n => n + 1);
      loadCats();
    } catch (e) {
      alert(e.response?.data?.error || '删除失败');
    } finally {
      setDeleting(false);
    }
  };

  const sym = currencySymbol[country] || '$';
  const code = countries.find(c => c.name === country)?.code;
  const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const pickCountry = (c) => update({ country: c, cat: null, page: 0 });
  const pickCategory = (c) => update({ cat: c, page: 0 });
  const search = () => update({ q: q.trim(), page: 0 });
  // 仅 BOSS：设置分类中文名（留空恢复默认译名）
  const editZh = async (node) => {
    const v = prompt(`「${node.label}」的中文名（留空恢复默认译名）：`, node.zh || '');
    if (v === null) return;
    try {
      await api.put(`/admin/products/category-zh/${encodeURIComponent(country)}`, { category: node.path, zh: v.trim() });
      loadCats();
    } catch (e) {
      alert(e.response?.data?.error || '保存失败');
    }
  };

  // 分类树：接口返回每一级路径前缀（「A」「A > B」…）及计数，按「 > 」拼成父子关系
  const tree = useMemo(() => buildTree(cats.categories), [cats]);
  const [expanded, setExpanded] = useState(() => new Set());
  // 选中某个分类时自动展开它的所有上级
  useEffect(() => {
    if (!category) return;
    const parts = category.split(' > ');
    setExpanded(prev => {
      const next = new Set(prev);
      for (let i = 1; i <= parts.length; i++) next.add(parts.slice(0, i).join(' > '));
      return next;
    });
  }, [category]);
  const toggle = (path) => setExpanded(prev => {
    const next = new Set(prev);
    next.has(path) ? next.delete(path) : next.add(path);
    return next;
  });
  // 手机端下拉：全部 + 当前分类的各级上级 + 当前分类 + 它的下一级
  const mobileOptions = useMemo(() => {
    if (!category) return tree.roots.map(n => ({ node: n, depth: 0 }));
    const parts = category.split(' > ');
    const chain = parts.map((_, i) => tree.byPath.get(parts.slice(0, i + 1).join(' > '))).filter(Boolean);
    const cur = tree.byPath.get(category);
    return [...chain.map((n, i) => ({ node: n, depth: i })), ...(cur?.children || []).map(n => ({ node: n, depth: chain.length }))];
  }, [tree, category]);

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">🛍️ 产品展示</h1>

      <div className="bg-white rounded-xl shadow border p-3 flex flex-col sm:flex-row gap-2">
        <input className="field flex-1" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => e.key === 'Enter' && search()}
          placeholder="搜索 SKU 或产品名称…" />
        <select className="field sm:w-36" value={country} onChange={e => pickCountry(e.target.value)}>
          {countries.map(c => <option key={c.code} value={c.name}>{c.code} {c.name}</option>)}
        </select>
        <button onClick={search} className="btn btn-primary">搜索</button>
      </div>

      <div className="flex flex-col md:flex-row gap-4 items-start">
        {/* 分类：电脑端侧栏，手机端下拉 */}
        <div className="md:hidden w-full">
          <select className="field w-full" value={category ?? '__all'} onChange={e => pickCategory(e.target.value === '__all' ? null : e.target.value)}>
            <option value="__all">全部产品 ({cats.total})</option>
            {mobileOptions.map(({ node, depth }) => (
              <option key={node.path} value={node.path}>{'\u00A0\u00A0'.repeat(depth)}{depth ? '└ ' : ''}{node.zh || node.label || '其他'} ({node.total})</option>
            ))}
          </select>
        </div>
        <aside className="hidden md:block w-64 shrink-0 bg-white rounded-xl shadow border">
          <div className="px-4 py-3 border-b font-medium">☰ 产品类目</div>
          <div className="p-2 space-y-0.5">
            <CatItem label="全部产品" count={cats.total} depth={0} active={category === null} onClick={() => pickCategory(null)} />
            {tree.roots.map(n => (
              <CatNode key={n.path} node={n} depth={0} selected={category} expanded={expanded} onToggle={toggle} onPick={pickCategory}
                onEditZh={isOwner ? editZh : null} />
            ))}
          </div>
        </aside>

        <div className="flex-1 min-w-0 space-y-3 w-full">
          <div className="flex items-center justify-between text-sm text-gray-600">
            <span>共 <b>{data.total}</b> 个产品</span>
            <div className="flex items-center gap-3 flex-wrap justify-end">
              {isOwner && data.rows.length > 0 && (
                <>
                  <label className="inline-flex items-center gap-1 cursor-pointer">
                    <input type="checkbox" checked={allOnPage}
                      onChange={e => setSelected(e.target.checked ? new Set(data.rows.map(r => r.code)) : new Set())} /> 全选本页
                  </label>
                  {selected.size > 0 && (
                    <button onClick={deleteSelected} disabled={deleting} className="btn btn-danger text-xs py-1 px-2 disabled:opacity-50">
                      🗑️ {deleting ? '删除中…' : `删除所选（${selected.size}）`}
                    </button>
                  )}
                </>
              )}
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input type="checkbox" checked={inStock} onChange={e => update({ stock: e.target.checked, page: 0 })} /> 只看有库存
              </label>
            </div>
          </div>

          {loading && <div className="p-6 text-center text-gray-400">加载中...</div>}
          {!loading && data.rows.length === 0 && <div className="p-6 text-center text-gray-400 bg-white rounded-xl border">暂无匹配产品</div>}
          {!loading && data.rows.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
              {data.rows.map(p => (
                <div key={p.code} className="bg-white rounded-xl shadow border overflow-hidden flex flex-col">
                  <Link to={`${base}/${code}/${encodeURIComponent(p.code)}`} className="relative aspect-square bg-gray-50 block" title="查看商品详情">
                    {p.image_url
                      ? <img src={p.image_url} alt="" loading="lazy" className="w-full h-full object-contain" onError={e => { e.currentTarget.style.display = 'none'; }} />
                      : <div className="w-full h-full flex items-center justify-center text-4xl text-gray-300">📦</div>}
                    <span className="absolute top-2 left-2 text-xs font-medium bg-white/90 rounded px-1.5">{code}</span>
                    <span className={`absolute top-2 right-2 text-xs rounded px-1.5 text-white ${p.stock > 0 ? 'bg-red-500' : 'bg-gray-400'}`}>
                      {p.stock > 0 ? `库存 ${p.stock}` : '缺货'}
                    </span>
                  </Link>
                  <div className="p-3 flex flex-col gap-1 flex-1">
                    <div className="text-xs text-blue-600 font-mono flex items-center gap-1">
                      {isOwner && <input type="checkbox" checked={selected.has(p.code)} onChange={() => toggleSel(p.code)} title="选中后可从销售总表删除" />}
                      SKU: {p.code}
                    </div>
                    <div className="text-sm text-gray-800 line-clamp-2 min-h-[2.5rem]" title={p.name || ''}>{p.name || '—'}</div>
                    <div className="mt-auto text-lg font-semibold text-blue-700">{sym}{p.price.toFixed(2)}</div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {pages > 1 && (
            <div className="flex items-center justify-center gap-2 text-sm">
              <button className="btn btn-ghost border py-1" disabled={page === 0} onClick={() => setPage(p => p - 1)}>上一页</button>
              <span>{page + 1} / {pages}</span>
              <button className="btn btn-ghost border py-1" disabled={page + 1 >= pages} onClick={() => setPage(p => p + 1)}>下一页</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function buildTree(list) {
  const byPath = new Map();
  for (const c of list) {
    const segs = c.label ? c.label.split(' > ') : [];
    byPath.set(c.name, { path: c.name, label: segs[segs.length - 1] || '', zh: c.zh || '', total: c.total, children: [] });
  }
  const roots = [];
  for (const n of byPath.values()) {
    const i = n.path.lastIndexOf(' > ');
    const parent = i >= 0 ? byPath.get(n.path.slice(0, i)) : null;
    (parent ? parent.children : roots).push(n);
  }
  const sort = (arr) => { arr.sort((a, b) => b.total - a.total); arr.forEach(n => sort(n.children)); };
  sort(roots);
  return { roots, byPath };
}

function CatNode({ node, depth, selected, expanded, onToggle, onPick, onEditZh }) {
  const open = expanded.has(node.path);
  const hasChildren = node.children.length > 0;
  return (
    <>
      {/* 有中文译名时中文为主、原文小字在下 */}
      <CatItem label={node.zh || node.label || '其他'} sub={node.zh ? node.label : null} count={node.total} depth={depth} active={selected === node.path}
        arrow={hasChildren ? (open ? '▾' : '▸') : null}
        onArrow={() => onToggle(node.path)}
        onEdit={onEditZh && node.path ? () => onEditZh(node) : null}
        onClick={() => { onPick(node.path); if (hasChildren && !open) onToggle(node.path); }} />
      {open && node.children.map(c => (
        <CatNode key={c.path} node={c} depth={depth + 1} selected={selected} expanded={expanded} onToggle={onToggle} onPick={onPick} onEditZh={onEditZh} />
      ))}
    </>
  );
}

function CatItem({ label, sub = null, count, active, onClick, depth = 0, arrow = null, onArrow, onEdit = null }) {
  return (
    <div className={`group flex items-center gap-1 rounded-lg text-sm ${active ? 'bg-blue-50 text-blue-700 font-medium' : 'hover:bg-gray-50 text-gray-700'}`}
      style={{ paddingLeft: 4 + depth * 14 }}>
      <button type="button" onClick={onArrow} disabled={!arrow}
        className="w-5 h-7 shrink-0 text-gray-400 hover:text-gray-700 disabled:cursor-default">{arrow}</button>
      <button type="button" onClick={onClick} title={sub ? `${label}（${sub}）` : label}
        className="flex-1 min-w-0 flex items-center justify-between gap-2 py-2 pr-2 text-left">
        <span className="min-w-0">
          <span className="block truncate">{label}</span>
          {sub && <span className="block truncate text-[11px] leading-tight text-gray-400 font-normal">{sub}</span>}
        </span>
        <span className="text-xs bg-gray-100 rounded-full px-2 shrink-0">{count}</span>
      </button>
      {onEdit && (
        <button type="button" onClick={onEdit} title="设置中文名"
          className="w-5 shrink-0 text-xs text-gray-300 hover:text-blue-600 opacity-0 group-hover:opacity-100">✎</button>
      )}
    </div>
  );
}
