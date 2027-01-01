import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import api from '../api';
import BestsellerPanel, { ViewTabs } from '../components/BestsellerPanel.jsx';
import CopyButton from '../components/CopyButton.jsx';

// DropHR（HomeRoots，只有美国）：产品由管理员在系统设置里导入 HomeRoots 的 Feed 文件；价格为算好的最终价（含运费和加价）
const PAGE_SIZE = 24;
const BEST_COUNTRIES = [{ name: '美国', code: 'US' }];
const SEL_KEY = 'drophr.selected';

export default function DropHR() {
  const [sp, setSp] = useSearchParams();
  const query = sp.get('q') || '';
  const inStock = sp.get('stock') === '1';
  const page = Number(sp.get('page')) || 0;
  const bestView = sp.get('view') === 'best';
  const update = (patch) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) {
      if (v === '' || v === false || v === 0 || v == null) next.delete(k); else next.set(k, String(v === true ? 1 : v));
    }
    setSp(next, { replace: true });
  };
  const base = `${useLocation().pathname.startsWith('/admin') ? '/admin' : ''}/catalog/drophr`;
  const category = Number(sp.get('cat')) || null;
  const wantGroup = sp.get('flat') !== '1'; // 默认按父子关系合并（同 DropLJ）；flat=1 一个 SKU 一张
  const [q, setQ] = useState(query);
  const [data, setData] = useState({ rows: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [cats, setCats] = useState({ total: 0, categories: [] });
  const loadCats = () => api.get('/homeroots/categories').then(r => setCats(r.data)).catch(() => {});
  useEffect(() => { loadCats(); }, []);
  // 分类计数：按父子合并时数产品（同一组算一个），否则数 SKU
  const tree = useMemo(() => buildTree(cats.categories.map(c => ({ ...c, total: wantGroup ? c.groups ?? c.total : c.total }))), [cats, wantGroup]);
  // 仅 BOSS：改分类中文名（留空恢复内置译名），同 DropLJ
  const [isOwner, setIsOwner] = useState(false);
  useEffect(() => { api.get('/auth/me').then(r => setIsOwner(!!r.data?.is_owner)).catch(() => {}); }, []);
  const editZh = async (node) => {
    const v = prompt(`「${node.name}」的中文名（留空恢复默认译名）：`, node.zh || '');
    if (v === null) return;
    try {
      await api.put(`/homeroots/admin/category-zh/${node.id}`, { zh: v.trim() });
      loadCats();
    } catch (e) {
      alert(e.response?.data?.error || '保存失败');
    }
  };

  // 仅 BOSS：勾选删除（翻页、进详情再回来都保留勾选）。按父子合并时勾一张卡片 = 这组全部款式
  const [selected, setSelected] = useState(() => { try { return new Set(JSON.parse(sessionStorage.getItem(SEL_KEY) || '[]')); } catch { return new Set(); } });
  useEffect(() => { sessionStorage.setItem(SEL_KEY, JSON.stringify([...selected])); }, [selected]);
  const [reload, setReload] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const [deletedOpen, setDeletedOpen] = useState(false);
  const codesOf = (p) => (data.grouped && p.codes ? p.codes : [p.sku]);
  const toggleSel = (p) => setSelected(prev => {
    const next = new Set(prev);
    const codes = codesOf(p);
    const on = codes.every(c => next.has(c));
    codes.forEach(c => (on ? next.delete(c) : next.add(c)));
    return next;
  });
  const allOnPage = data.rows.length > 0 && data.rows.every(r => codesOf(r).every(c => selected.has(c)));
  const deleteSelected = async () => {
    const skus = [...selected];
    if (!skus.length) return;
    if (!confirm(`确认从 DropHR 删除勾选的 ${skus.length} 个 SKU？\n\nSKU：${skus.slice(0, 10).join('、')}${skus.length > 10 ? ' …' : ''}\n\n删除后所有人的产品展示、分类、爆款分析里都不再出现，以后重新上传 Feed 文件也不会再出现。\n\n误删可在「♻️ 已删除的产品」里恢复。`)) return;
    setDeleting(true);
    try {
      const { data: r } = await api.post('/homeroots/admin/delete-products', { skus });
      alert(`已删除 ${r.deleted} 个 SKU${r.hidden_siblings ? `（含同组 ${r.hidden_siblings} 个目前不在 Feed 里的款式，免得以后又冒出来）` : ''}。误删可在「♻️ 已删除的产品」里恢复`);
      setSelected(new Set());
      setReload(n => n + 1);
      loadCats();
    } catch (e) {
      alert(e.response?.data?.error || '删除失败');
    } finally {
      setDeleting(false);
    }
  };

  useEffect(() => {
    if (bestView) return;
    setLoading(true);
    setError('');
    const params = {
      limit: PAGE_SIZE, offset: page * PAGE_SIZE, ...(query ? { q: query } : {}), ...(inStock ? { in_stock: '1' } : {}),
      ...(category ? { category } : {}), ...(wantGroup ? { group: '1' } : {}),
    };
    api.get('/homeroots/products', { params })
      .then(r => setData(r.data))
      .catch(e => { setData({ rows: [], total: 0 }); setError(e.response?.data?.error || '加载失败，请稍后重试'); })
      .finally(() => setLoading(false));
  }, [query, inStock, page, bestView, category, wantGroup, reload]);

  const header = (
    <div className="flex items-center gap-3 flex-wrap">
      <h1 className="text-2xl font-bold">🏠 DropHR</h1>
      <ViewTabs best={bestView} onChange={(v) => update({ view: v ? 'best' : null })} />
    </div>
  );
  if (bestView) {
    return (
      <div className="space-y-4">
        {header}
        <BestsellerPanel source="drophr" countries={BEST_COUNTRIES} currency={{ 美国: '$' }}
          detailHref={(sku) => `${base}/${encodeURIComponent(sku)}`} />
      </div>
    );
  }

  const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const goPage = (p) => { update({ page: p }); window.scrollTo({ top: 0 }); };
  return (
    <div className="space-y-4">
      {header}
      <div className="bg-white rounded-xl shadow p-3 flex flex-col sm:flex-row sm:items-center gap-2">
        <input className="field flex-1" value={q} onChange={e => setQ(e.target.value)} placeholder="搜索 SKU（HR 开头）或产品名称…"
          onKeyDown={e => e.key === 'Enter' && update({ q: q.trim(), page: 0 })} />
        <button className="btn btn-primary" onClick={() => update({ q: q.trim(), page: 0 })}>搜索</button>
        <label className="text-sm text-gray-600 flex items-center gap-1 whitespace-nowrap cursor-pointer" title="同一组变体（颜色 / 尺寸不同）合成一张卡片，点进去选款式">
          <input type="checkbox" checked={wantGroup} onChange={e => update({ flat: !e.target.checked, page: 0 })} /> 按父子关系合并
        </label>
        <label className="text-sm text-gray-600 flex items-center gap-1 whitespace-nowrap cursor-pointer">
          <input type="checkbox" checked={inStock} onChange={e => update({ stock: e.target.checked, page: 0 })} /> 只看有库存
        </label>
      </div>
      <div className="text-xs text-gray-500">
        美国站 · 共 {data.total} 个产品{data.grouped && data.sku_total !== data.total && `（${data.sku_total} 个 SKU）`} · 下单时 SKU 填 HR 开头的编号（如 HR477934），只能发美国订单
      </div>

      <div className="flex flex-col md:flex-row gap-4 items-start">
      {tree.roots.length > 0 && (
        <CategoryNav tree={tree} total={wantGroup ? cats.groups ?? cats.total : cats.total} selected={category} onPick={(id) => update({ cat: id, page: 0 })}
          onEditZh={isOwner ? editZh : null} />
      )}
      <div className="flex-1 min-w-0 w-full space-y-3">
      {isOwner && (
        <div className="bg-white rounded-xl border px-3 py-2 flex items-center gap-3 flex-wrap text-sm">
          <label className="inline-flex items-center gap-1 cursor-pointer">
            <input type="checkbox" checked={allOnPage} disabled={!data.rows.length}
              onChange={e => setSelected(prev => {
                const next = new Set(prev);
                data.rows.forEach(r => codesOf(r).forEach(c => (e.target.checked ? next.add(c) : next.delete(c))));
                return next;
              })} /> 全选本页
          </label>
          {selected.size > 0 && (
            <>
              <span className="text-gray-600">已选 <b>{selected.size}</b> 个 SKU</span>
              <button onClick={() => setSelected(new Set())} className="text-xs text-gray-500 hover:text-red-600">清空</button>
              <button onClick={deleteSelected} disabled={deleting} className="btn btn-danger text-xs py-1 px-2 disabled:opacity-50">
                🗑️ {deleting ? '删除中…' : `删除勾选的（${selected.size}）`}
              </button>
            </>
          )}
          <button onClick={() => setDeletedOpen(true)} className="btn btn-ghost border text-xs py-1 px-2 ml-auto"
            title="删除的产品以后重新上传 Feed 也不会再出现，可以在这里恢复">
            ♻️ 已删除的产品
          </button>
        </div>
      )}
      {deletedOpen && <DeletedProducts onClose={() => setDeletedOpen(false)} onRestored={() => { setReload(n => n + 1); loadCats(); }} />}
      {error && <div className="bg-red-50 border border-red-200 text-red-600 text-sm rounded-lg p-3">{error}</div>}
      {loading ? (
        <div className="text-center text-gray-400 py-10">加载中…</div>
      ) : data.rows.length === 0 ? (
        <div className="bg-white rounded-xl shadow p-10 text-center text-gray-400">
          {query || inStock || category ? '没有符合条件的产品' : '还没有 DropHR 产品：请管理员在「系统设置 → DropHR（HomeRoots）」导入 HomeRoots 的 Feed 文件'}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
          {data.rows.map(p => {
            const multi = data.grouped && p.variants > 1;
            const codes = codesOf(p);
            const n = isOwner ? codes.filter(c => selected.has(c)).length : 0;
            return (
            <Link key={p.sku} to={`${base}/${encodeURIComponent(p.sku)}`}
              className={`card-hover bg-white rounded-xl shadow overflow-hidden flex flex-col ${n ? 'ring-2 ring-brand' : ''}`}
              title={multi ? `查看 ${p.variants} 款` : '查看产品详情'}>
              <div className="aspect-square bg-gray-50 relative">
                {p.image_url
                  ? <img src={p.image_url} alt="" loading="lazy" className="w-full h-full object-contain" onError={e => { e.currentTarget.style.display = 'none'; }} />
                  : <div className="w-full h-full flex items-center justify-center text-4xl text-gray-300">🏠</div>}
                <span className="absolute top-2 left-2 flex gap-1">
                  <span className="text-xs font-medium bg-white/90 rounded px-1.5">US</span>
                  {multi && <span className="text-xs font-medium bg-blue-600 text-white rounded px-1.5">{p.variants} 款</span>}
                </span>
                <span className={`absolute top-2 right-2 text-xs rounded px-1.5 text-white ${p.stock > 0 ? 'bg-red-500' : 'bg-gray-400'}`}>
                  {p.stock > 0 ? `库存 ${p.stock}` : '缺货'}
                </span>
                {/* 勾选框放在主图上：点框只勾选，不进详情页 */}
                {isOwner && (
                  <span className="absolute bottom-2 left-2 bg-white/90 rounded p-1 leading-none"
                    onClick={e => { e.preventDefault(); e.stopPropagation(); toggleSel(p); }}>
                    <input type="checkbox" readOnly checked={n === codes.length} ref={el => { if (el) el.indeterminate = n > 0 && n < codes.length; }}
                      className="w-4 h-4 cursor-pointer align-middle" title={multi ? `勾选这组 ${p.variants} 款` : '勾选'} />
                  </span>
                )}
              </div>
              <div className="p-3 flex-1 flex flex-col gap-1">
                <div className="text-xs text-blue-600 font-mono">SKU: {p.sku}{multi && <span className="text-gray-500 font-sans"> 等 {p.variants} 款</span>}</div>
                <div className="text-sm text-gray-800 line-clamp-2 min-h-[2.5rem]" title={p.title || ''}>{p.title || '—'}</div>
                {multi && p.labels?.length > 0 && (
                  <div className="text-xs text-gray-500 truncate" title={p.labels.join(' · ')}>{p.labels.join(' · ')}</div>
                )}
                {multi && p.stock > 0 && p.in_stock_variants < p.variants && (
                  <div className="text-xs text-gray-400">{p.in_stock_variants}/{p.variants} 款有货</div>
                )}
                <div className="mt-auto text-lg font-semibold text-gray-900">
                  {p.price != null ? `$${p.price.toFixed(2)}` : '暂无价格'}
                  {multi && p.price_max > p.price && <> – ${p.price_max.toFixed(2)}</>}
                </div>
              </div>
            </Link>
            );
          })}
        </div>
      )}
      {!loading && pages > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm">
          <button className="btn btn-ghost border py-1" disabled={page === 0} onClick={() => goPage(page - 1)}>上一页</button>
          <span>{page + 1} / {pages}</span>
          <button className="btn btn-ghost border py-1" disabled={page + 1 >= pages} onClick={() => goPage(page + 1)}>下一页</button>
        </div>
      )}
      </div>
      </div>
    </div>
  );
}

// 分类列表 → 树（按产品数从多到少排）
function buildTree(list) {
  const byId = new Map(list.map(c => [c.id, { ...c, children: [] }]));
  const roots = [];
  for (const n of byId.values()) (byId.get(n.parent)?.children || roots).push(n);
  const sort = (arr) => { arr.sort((a, b) => b.total - a.total); arr.forEach(n => sort(n.children)); };
  sort(roots);
  return { roots, byId };
}

// 分类导航：电脑端侧栏树，手机端下拉
function CategoryNav({ tree, total, selected, onPick, onEditZh }) {
  const [open, setOpen] = useState(() => new Set());
  // 选中某个分类时展开它的全部上级
  useEffect(() => {
    if (!selected) return;
    setOpen(prev => {
      const next = new Set(prev);
      for (let n = tree.byId.get(selected), d = 0; n && d < 10; n = tree.byId.get(n.parent), d++) next.add(n.id);
      return next;
    });
  }, [selected, tree]);
  const toggle = (id) => setOpen(prev => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const flat = [];
  const walk = (n, depth) => { flat.push({ n, depth }); n.children.forEach(k => walk(k, depth + 1)); };
  tree.roots.forEach(r => walk(r, 0));
  return (
    <>
      <div className="md:hidden w-full">
        <select className="field w-full" value={selected || ''} onChange={e => onPick(Number(e.target.value) || null)} aria-label="产品类目">
          <option value="">全部产品 ({total})</option>
          {flat.map(({ n, depth }) => (
            <option key={n.id} value={n.id}>{'\u00A0\u00A0'.repeat(depth)}{depth ? '└ ' : ''}{n.zh || n.name} ({n.total})</option>
          ))}
        </select>
      </div>
      <aside className="hidden md:block w-64 shrink-0 bg-white rounded-xl shadow">
        <div className="px-4 py-3 border-b font-medium">☰ 产品类目</div>
        <div className="p-2 space-y-0.5 max-h-[75vh] overflow-y-auto">
          <CatRow label="全部产品" count={total} depth={0} active={!selected} onClick={() => onPick(null)} />
          {tree.roots.map(n => <CatNode key={n.id} node={n} depth={0} selected={selected} open={open} onToggle={toggle} onPick={onPick} onEditZh={onEditZh} />)}
        </div>
      </aside>
    </>
  );
}

function CatNode({ node, depth, selected, open, onToggle, onPick, onEditZh }) {
  const isOpen = open.has(node.id);
  const hasKids = node.children.length > 0;
  return (
    <>
      {/* 有中文名时中文为主、英文小字在下（同 DropLJ） */}
      <CatRow label={node.zh || node.name} sub={node.zh ? node.name : null} count={node.total} depth={depth} active={selected === node.id}
        arrow={hasKids ? (isOpen ? '▾' : '▸') : null} onArrow={() => onToggle(node.id)}
        onEdit={onEditZh ? () => onEditZh(node) : null} copyText={node.name}
        onClick={() => { onPick(node.id); if (hasKids && !isOpen) onToggle(node.id); }} />
      {isOpen && node.children.map(k => (
        <CatNode key={k.id} node={k} depth={depth + 1} selected={selected} open={open} onToggle={onToggle} onPick={onPick} onEditZh={onEditZh} />
      ))}
    </>
  );
}

function CatRow({ label, sub = null, count, active, onClick, depth = 0, arrow = null, onArrow, onEdit = null, copyText = null }) {
  return (
    <div className={`group flex items-center gap-1 rounded-lg text-sm ${active ? 'bg-brand-50 text-brand font-medium' : 'hover:bg-gray-50 text-gray-700'}`}
      style={{ paddingLeft: 4 + depth * 14 }}>
      <button type="button" onClick={onArrow} disabled={!arrow} aria-label={arrow ? '展开 / 收起' : undefined}
        className="w-5 h-7 shrink-0 text-gray-400 hover:text-gray-700 disabled:cursor-default">{arrow}</button>
      <button type="button" onClick={onClick} title={sub ? `${label}（${sub}）` : label}
        className="flex-1 min-w-0 flex items-center justify-between gap-2 py-2 pr-2 text-left">
        <span className="min-w-0">
          <span className="block truncate">{label}</span>
          {sub && <span className="block truncate text-[11px] leading-tight text-gray-400 font-normal">{sub}</span>}
        </span>
        <span className="text-xs bg-gray-100 rounded-full px-2 shrink-0">{count}</span>
      </button>
      {copyText && <CopyButton text={copyText} title="复制英文类目名" className="opacity-0 group-hover:opacity-100 focus:opacity-100" />}
      {onEdit && (
        <button type="button" onClick={onEdit} title="设置中文名" aria-label="设置中文名"
          className="w-5 shrink-0 text-xs text-gray-300 hover:text-brand opacity-0 group-hover:opacity-100 focus:opacity-100">✎</button>
      )}
    </div>
  );
}

// 已删除的产品（仅 BOSS）：一直保留（不像 DropLJ 回收站 30 天清掉，不然清掉后重新上传 Feed 又会出现），按删除批次列出，可勾选或整批恢复
function DeletedProducts({ onClose, onRestored }) {
  const [data, setData] = useState(null);
  const [sel, setSel] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [kw, setKw] = useState('');
  const load = () => api.get('/homeroots/admin/deleted-products')
    .then(r => setData(r.data)).catch(e => setData({ rows: [], error: e.response?.data?.error || '加载失败' }));
  useEffect(() => { load(); }, []);
  const batches = useMemo(() => {
    const k = kw.trim().toLowerCase();
    const m = new Map();
    for (const r of data?.rows || []) {
      if (k && !`${r.sku} ${r.title || ''}`.toLowerCase().includes(k)) continue;
      if (!m.has(r.deleted_at)) m.set(r.deleted_at, { at: r.deleted_at, by: r.deleted_by, rows: [] });
      m.get(r.deleted_at).rows.push(r);
    }
    return [...m.values()];
  }, [data, kw]);
  const toggle = (skus, on) => setSel(prev => {
    const next = new Set(prev);
    skus.forEach(s => (on ? next.add(s) : next.delete(s)));
    return next;
  });
  const restore = async (skus) => {
    if (!skus.length || !confirm(`确认恢复 ${skus.length} 个 SKU 到 DropHR 产品展示？`)) return;
    setBusy(true);
    try {
      const { data: r } = await api.post('/homeroots/admin/restore-products', { skus });
      alert(`已恢复 ${r.restored} 个${r.not_on_sale ? `，其中 ${r.not_on_sale} 个不在最新的 Feed 里，等以后的 Feed 里有才显示` : ''}`);
      setSel(new Set());
      load();
      onRestored();
    } catch (e) {
      alert(e.response?.data?.error || '恢复失败');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-xl p-5 w-full max-w-2xl max-h-[85vh] flex flex-col gap-3" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-2">
          <div className="font-bold">♻️ DropHR 已删除的产品</div>
          {data?.total > 0 && <span className="text-xs text-gray-500">共 {data.total} 个 SKU，重新上传 Feed 也不会再出现</span>}
          <button className="ml-auto text-gray-400 hover:text-gray-700" onClick={onClose}>✕</button>
        </div>
        {data?.rows?.length > 0 && <input className="field text-sm" value={kw} onChange={e => setKw(e.target.value)} placeholder="按 SKU 或名称查找…" />}
        {!data && <div className="text-gray-400 text-sm">加载中…</div>}
        {data?.error && <div className="text-red-600 text-sm">{data.error}</div>}
        {data && !data.error && !batches.length && <div className="text-gray-400 text-sm">{kw ? '没有匹配的' : '没有删除过的产品'}</div>}
        <div className="overflow-y-auto space-y-3">
          {batches.map(b => {
            const skus = b.rows.map(r => r.sku);
            return (
              <div key={b.at} className="border rounded-lg">
                <div className="flex items-center gap-2 px-3 py-2 bg-gray-50 text-sm">
                  <input type="checkbox" checked={skus.every(s => sel.has(s))} onChange={e => toggle(skus, e.target.checked)} />
                  <span>{new Date(b.at).toLocaleString('zh-CN')} · {b.by || '-'} 删除 <b>{b.rows.length}</b> 个</span>
                  <button className="ml-auto btn btn-primary text-xs py-1 px-2 disabled:opacity-50" disabled={busy} onClick={() => restore(skus)}>恢复整批</button>
                </div>
                <div className="divide-y">
                  {b.rows.map(r => (
                    <label key={r.sku} className="flex items-center gap-2 px-3 py-1 text-sm cursor-pointer">
                      <input type="checkbox" checked={sel.has(r.sku)} onChange={e => toggle([r.sku], e.target.checked)} />
                      <span className="w-8 h-8 shrink-0 rounded bg-gray-50 overflow-hidden flex items-center justify-center">
                        {r.image_url ? <img src={r.image_url} alt="" loading="lazy" className="w-full h-full object-contain" /> : <span className="text-gray-300 text-xs">🏠</span>}
                      </span>
                      <span className="font-mono w-24 shrink-0">{r.sku}</span>
                      <span className="truncate text-gray-600 flex-1">{r.title || ''}</span>
                      {!r.on_sale && <span className="text-[11px] text-gray-400 shrink-0" title="不在最新的 Feed 里，恢复后等以后的 Feed 里有才显示">不在 Feed 里</span>}
                    </label>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        {sel.size > 0 && (
          <div className="flex justify-end">
            <button className="btn btn-primary disabled:opacity-50" disabled={busy} onClick={() => restore([...sel])}>
              {busy ? '恢复中…' : `恢复勾选的（${sel.size}）`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
