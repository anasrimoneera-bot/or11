import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import api from '../api';
import BestsellerPanel, { ViewTabs } from '../components/BestsellerPanel.jsx';
import CopyButton from '../components/CopyButton.jsx';

// 产品展示：按国家浏览可售商品（名称 / 分类 / 主图 / 库存 / 采购价）。
// 价格为后端算好的采购价（已含加价），页面不涉及 B2B 原价。
const countries = [
  { name: '美国', code: 'US' }, { name: '英国', code: 'GB' }, { name: '德国', code: 'DE' }, { name: '法国', code: 'FR' },
  { name: '意大利', code: 'IT' }, { name: '荷兰', code: 'NL' }, { name: '西班牙', code: 'ES' }, { name: '波兰', code: 'PL' },
];
export const currencySymbol = { 美国: '$', 英国: '£', 德国: '€', 法国: '€', 意大利: '€', 荷兰: '€', 西班牙: '€', 波兰: 'zł' };
const PAGE_SIZE = 24;
const PICK_COUNTRIES = ['美国', '德国', '英国']; // 与 server/routes/shelf.js 一致

export default function Catalog() {
  // 筛选条件放在网址参数里：从商品详情页返回时保持原来的国家 / 分类 / 页码
  const [sp, setSp] = useSearchParams();
  const country = sp.get('country') || '美国';
  const query = sp.get('q') || ''; // 已提交的搜索词
  const category = sp.has('cat') ? sp.get('cat') : null; // null = 全部
  const inStock = sp.get('stock') === '1';
  const page = Number(sp.get('page')) || 0;
  const store = sp.get('store') || ''; // 店铺上架状态：AI 工具回传的店铺名
  const unlisted = !!store && sp.get('unl') === '1'; // 只看该店铺未上架
  const wantGroup = sp.get('flat') !== '1'; // 默认按父子关系合并（同一 F-SKU 的子体一张卡片）；flat=1 一个 SKU 一张
  const bestView = sp.get('view') === 'best';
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
  // 勾选商品：所有用户都可勾选后生成「选品码」交给 AI 工具上架；BOSS 另外可从销售总表删除
  const [isOwner, setIsOwner] = useState(false);
  const [deleting, setDeleting] = useState(false);
  useEffect(() => { api.get('/auth/me').then(r => setIsOwner(!!r.data?.is_owner)).catch(() => {}); }, []);
  // 勾选跨页、跨分类保留（按国家存在本标签页里）；bulk = 「选中整个分类」的筛选条件，由服务端展开
  const selKey = `catalog-sel-${country}`;
  const loadSel = () => { try { return JSON.parse(sessionStorage.getItem(selKey)) || {}; } catch { return {}; } };
  const [selected, setSelected] = useState(() => new Set(loadSel().codes || []));
  const [bulk, setBulk] = useState(() => loadSel().bulk || []);
  useEffect(() => { const v = loadSel(); setSelected(new Set(v.codes || [])); setBulk(v.bulk || []); /* eslint-disable-next-line */ }, [country]);
  useEffect(() => { sessionStorage.setItem(selKey, JSON.stringify({ codes: [...selected], bulk })); /* eslint-disable-next-line */ }, [selected, bulk]);
  const clearSel = () => { setSelected(new Set()); setBulk([]); };
  // 店铺上架状态（AI 工具下载商品报告后回传）
  const [stores, setStores] = useState([]);
  useEffect(() => { api.get('/catalog/stores', { params: { country } }).then(r => setStores(r.data.stores || [])).catch(() => setStores([])); }, [country]);
  const [panel, setPanel] = useState(false);
  const [picking, setPicking] = useState(false);
  const [pickResult, setPickResult] = useState(null);
  const [withFamily, setWithFamily] = useState(true); // 勾选的 SKU 生成选品码时带上同组父子体
  const [recycleOpen, setRecycleOpen] = useState(false);

  const loadCats = () => api.get('/catalog/categories', { params: { country } }).then(r => setCats(r.data)).catch(() => setCats({ total: 0, categories: [] }));
  useEffect(() => { loadCats(); /* eslint-disable-next-line */ }, [country]);

  useEffect(() => {
    setLoading(true);
    const params = { country, limit: PAGE_SIZE, offset: page * PAGE_SIZE };
    if (query) params.q = query;
    if (category !== null) params.category = category;
    if (inStock) params.in_stock = '1';
    if (store) params.store = store;
    if (unlisted) params.unlisted = '1';
    if (wantGroup) params.group = '1';
    // 条件改得快时（如来回切「按父子关系合并」）只认最后一次请求的结果
    let stale = false;
    api.get('/catalog', { params })
      .then(r => { if (!stale) setData(r.data); })
      .catch(() => { if (!stale) setData({ rows: [], total: 0 }); })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [country, query, category, inStock, store, unlisted, wantGroup, page, reload]);

  // 实际是否按父子合并（没上传总表的国家、或产品数还没算好时服务端按 SKU 返回）
  const grouped = !!data.grouped;
  // 一张卡片对应的 SKU：按父子合并时是这组的全部子体
  const codesOf = (p) => (grouped && p.codes ? p.codes : [p.code]);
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
    if (!confirm(`确认从「${country}」销售总表删除选中的 ${skus.length} 个商品？\n\nSKU：${skus.slice(0, 10).join('、')}${skus.length > 10 ? ' …' : ''}\n\n删除后产品展示、库存价格更新下载中都不再出现这些商品，总表文件里对应的行也会删除。\n\n删除的商品在「回收站」保留 30 天，可一键恢复。`)) return;
    setDeleting(true);
    try {
      const { data: r } = await api.post(`/admin/products/master-delete/${encodeURIComponent(country)}`, { skus });
      alert(`已删除 ${r.deleted} 个商品，总表文件正在后台同步更新。误删可在「♻️ 回收站」恢复`);
      setSelected(new Set());
      setReload(n => n + 1);
      loadCats();
    } catch (e) {
      alert(e.response?.data?.error || '删除失败');
    } finally {
      setDeleting(false);
    }
  };

  // 当前筛选（分类 / 有库存 / 关键词 / 店铺未上架）下的全部商品；按父子合并时 total 是产品数
  const curFilter = { category, in_stock: inStock, q: query, store, unlisted, total: data.total, unit: grouped ? '个产品' : '' };
  const bulkLabel = (f) => [f.category === null ? '全部产品' : (f.category || '其他'), f.q && `搜索「${f.q}」`, f.in_stock && '有库存', f.unlisted && `${f.store}未上架`, f.random && `随机 ${f.random} 个${f.by_family ? '产品' : ''}`].filter(Boolean).join(' · ');
  const sameFilter = (a, b) => a.category === b.category && a.in_stock === b.in_stock && a.q === b.q && a.store === b.store && a.unlisted === b.unlisted && (a.random || 0) === (b.random || 0) && !!a.by_family === !!b.by_family;
  const addBulk = () => {
    if (bulk.some(f => sameFilter(f, curFilter))) return;
    if ((data.sku_total ?? data.total) > 50000) return alert('当前范围超过 50000 个 SKU，请先选更细的分类');
    setBulk(b => [...b, curFilter]);
  };
  // 从当前范围随机抽 N 个（生成选品码时由服务端抽）。按父子合并时抽 N 个产品，每个带上它的全部子体
  const addRandom = () => {
    const unit = grouped ? '个产品' : '个';
    const v = prompt(`从当前范围（${bulkLabel(curFilter)}，共 ${data.total} ${unit}）随机选几${unit}？`, String(Math.min(100, data.total)));
    if (v === null) return;
    const n = Math.floor(Number(v));
    if (!(n > 0)) return alert('请输入大于 0 的整数');
    if (n > 50000) return alert(`一次最多随机选 50000 ${unit}`);
    const f = { ...curFilter, random: Math.min(n, data.total), total: Math.min(n, data.total), ...(grouped ? { by_family: true } : {}) };
    setBulk(b => [...b.filter(x => !sameFilter(x, f)), f]);
  };
  const selCount = selected.size + bulk.length;
  const makePick = async () => {
    const name = prompt('给这批选品起个名字（可留空）：', bulk[0] ? bulkLabel(bulk[0]) : '');
    if (name === null) return;
    setPicking(true);
    try {
      const { data: r } = await api.post('/shelf/selections', {
        country, name, skus: [...selected], with_family: withFamily,
        filters: bulk.map(({ total, unit, ...f }) => f),
      });
      setPickResult(r);
      clearSel();
    } catch (e) {
      alert(e.response?.data?.error || '生成选品码失败');
    } finally {
      setPicking(false);
    }
  };

  const sym = currencySymbol[country] || '$';
  const code = countries.find(c => c.name === country)?.code;
  const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const pickCountry = (c) => update({ country: c, cat: null, page: 0, store: null, unl: false });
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

  const title = <h1 className="text-2xl font-bold">🛍️ DropLJ</h1>;
  const viewTabs = <ViewTabs best={bestView} onChange={(v) => update({ view: v ? 'best' : null })} />;
  if (bestView) {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-3 flex-wrap">{title}{viewTabs}</div>
        <BestsellerPanel source="droplj" countries={countries} currency={currencySymbol} shelf
          detailHref={(sku, cc) => `${base}/${cc}/${encodeURIComponent(sku)}`} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">{title}{viewTabs}</div>
        <button onClick={() => setPanel(v => !v)} className="btn btn-ghost border text-sm">🎯 选品上架 / 同步码</button>
      </div>
      {panel && <ShelfPanel onClose={() => setPanel(false)} />}
      {pickResult && <PickResult r={pickResult} onClose={() => setPickResult(null)} />}
      {recycleOpen && <RecycleBin country={country} onClose={() => setRecycleOpen(false)} onRestored={() => { setReload(n => n + 1); loadCats(); }} />}

      <div className="bg-white rounded-xl shadow p-3 flex flex-col sm:flex-row gap-2">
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
        <aside className="hidden md:block w-64 shrink-0 bg-white rounded-xl shadow">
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
            <span>共 <b>{data.total}</b> 个产品{grouped && data.sku_total !== data.total && <span className="text-gray-400">（{data.sku_total} 个 SKU）</span>}</span>
            <div className="flex items-center gap-3 flex-wrap justify-end">
              <select className="field py-1 text-xs w-auto" value={store} title="显示该店铺哪些 SKU 已上架（AI 工具下载商品报告后自动更新）"
                onChange={e => update({ store: e.target.value || null, unl: e.target.value ? unlisted : false, page: 0 })}>
                <option value="">店铺上架状态：不显示</option>
                {stores.map(s => <option key={s.shop} value={s.shop}>
                  {s.sku_count == null ? `${s.shop}（暂无数据）` : `${s.shop}（已上架 ${s.sku_count}，${fmtTime(s.updated_at)}）`}
                </option>)}
              </select>
              {store && stores.find(s => s.shop === store)?.sku_count == null && (
                <span className="text-xs text-amber-600">该店铺在本国家还没回传上架数据（AI 工具跑一次该店铺该国家的任务后自动更新）</span>
              )}
              {store && stores.find(s => s.shop === store)?.sku_count != null && (
                <label className="inline-flex items-center gap-1 cursor-pointer">
                  <input type="checkbox" checked={unlisted} onChange={e => update({ unl: e.target.checked, page: 0 })} /> 只看未上架
                </label>
              )}
              <label className="inline-flex items-center gap-1 cursor-pointer" title="同一组变体（颜色 / 尺寸不同）合成一张卡片，点进去选子体">
                <input type="checkbox" checked={wantGroup} onChange={e => update({ flat: !e.target.checked, page: 0 })} /> 按父子关系合并
                {wantGroup && !loading && data.grouped === false && <span className="text-xs text-gray-400">（本国家暂无父子数据）</span>}
              </label>
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input type="checkbox" checked={inStock} onChange={e => update({ stock: e.target.checked, page: 0 })} /> 只看有库存
              </label>
            </div>
          </div>

          {/* 勾选栏：勾选本页 / 选中当前范围全部 → 生成选品码，交给 AI 工具「一键上架更新（ERP选品）」 */}
          <div className="bg-white rounded-xl border px-3 py-2 flex items-center gap-3 flex-wrap text-sm">
            <label className="inline-flex items-center gap-1 cursor-pointer">
              <input type="checkbox" checked={allOnPage} disabled={!data.rows.length}
                onChange={e => setSelected(prev => {
                  const next = new Set(prev);
                  data.rows.forEach(r => codesOf(r).forEach(c => (e.target.checked ? next.add(c) : next.delete(c))));
                  return next;
                })} /> 全选本页
            </label>
            <button onClick={addBulk} disabled={!data.total} className="btn btn-ghost border text-xs py-1 px-2 disabled:opacity-50"
              title="选中当前分类 / 筛选下的全部商品（不只是本页）">
              ☑️ 选中当前范围全部（{data.total}）
            </button>
            <button onClick={addRandom} disabled={!data.total} className="btn btn-ghost border text-xs py-1 px-2 disabled:opacity-50"
              title={grouped ? '从当前分类 / 筛选下随机选指定数量的产品，每个产品带上它的全部子体（生成选品码时抽取）' : '从当前分类 / 筛选下随机选指定数量的商品（生成选品码时抽取）'}>
              🎲 随机选 N 个{grouped ? '产品' : ''}
            </button>
            {isOwner && (
              <button onClick={() => setRecycleOpen(true)} className="btn btn-ghost border text-xs py-1 px-2 ml-auto"
                title="从总表删除的商品保留 30 天，可在这里恢复">
                ♻️ 回收站
              </button>
            )}
            {!PICK_COUNTRIES.includes(country) && (
              <span className="text-xs text-gray-500">选品码只支持 {PICK_COUNTRIES.join(' / ')}</span>
            )}
            {(selCount > 0) && (
              <>
                <span className="text-gray-600" title="生成选品码时自动去重">
                  已选{selected.size > 0 && <> <b>{selected.size}</b> 个 SKU</>}{selected.size > 0 && bulk.length > 0 && ' +'}{bulk.length > 0 && <> <b>{bulk.length}</b> 个范围</>}
                </span>
                {PICK_COUNTRIES.includes(country) && selected.size > 0 && (
                  <label className="inline-flex items-center gap-1 text-xs text-gray-600 cursor-pointer" title="勾选的 SKU 有父子变体（同一 F-SKU）时，同组的其他子体也一起放进选品码">
                    <input type="checkbox" checked={withFamily} onChange={e => setWithFamily(e.target.checked)} /> 带上同组父子体
                  </label>
                )}
                {PICK_COUNTRIES.includes(country) && (
                <button onClick={makePick} disabled={picking} className="btn btn-primary text-xs py-1 px-2 disabled:opacity-50">
                  🎯 {picking ? '生成中…' : '生成选品码'}
                </button>
                )}
                <button onClick={clearSel} className="text-xs text-gray-500 hover:text-red-600">清空</button>
                {isOwner && selected.size > 0 && (
                  <button onClick={deleteSelected} disabled={deleting} className="btn btn-danger text-xs py-1 px-2 disabled:opacity-50">
                    🗑️ {deleting ? '删除中…' : `从总表删除勾选的（${selected.size}）`}
                  </button>
                )}
              </>
            )}
            {bulk.length > 0 && (
              <div className="w-full flex flex-wrap gap-1">
                {bulk.map((f, i) => (
                  <span key={i} className="text-xs bg-blue-50 text-blue-700 rounded px-2 py-0.5">
                    {bulkLabel(f)}（{f.total}{f.unit && !f.random ? ` ${f.unit}` : ''}）
                    <button className="ml-1 text-gray-400 hover:text-red-600" onClick={() => setBulk(b => b.filter((_, j) => j !== i))}>×</button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {loading && <div className="p-6 text-center text-gray-400">加载中...</div>}
          {!loading && data.rows.length === 0 && <div className="p-6 text-center text-gray-400 bg-white rounded-xl border">暂无匹配产品</div>}
          {!loading && data.rows.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
              {data.rows.map(p => {
                const codes = codesOf(p);
                const n = codes.filter(c => selected.has(c)).length;
                const multi = grouped && p.variants > 1;
                return (
                <div key={p.code} className={`card-hover bg-white rounded-xl shadow overflow-hidden flex flex-col ${n ? 'ring-2 ring-brand' : ''}`}>
                  <Link to={`${base}/${code}/${encodeURIComponent(p.code)}`} className="relative aspect-square bg-gray-50 block" title={multi ? `查看 ${p.variants} 款子体` : '查看商品详情'}>
                    {p.image_url
                      ? <img src={p.image_url} alt="" loading="lazy" className="w-full h-full object-contain" onError={e => { e.currentTarget.style.display = 'none'; }} />
                      : <div className="w-full h-full flex items-center justify-center text-4xl text-gray-300">📦</div>}
                    <span className="absolute top-2 left-2 flex gap-1">
                      <span className="text-xs font-medium bg-white/90 rounded px-1.5">{code}</span>
                      {multi && <span className="text-xs font-medium bg-blue-600 text-white rounded px-1.5">{p.variants} 款</span>}
                    </span>
                    <span className={`absolute top-2 right-2 text-xs rounded px-1.5 text-white ${p.stock > 0 ? 'bg-red-500' : 'bg-gray-400'}`}>
                      {p.stock > 0 ? `库存 ${p.stock}` : '缺货'}
                    </span>
                    {p.listed && <span className="absolute bottom-2 right-2 text-xs rounded px-1.5 bg-green-600 text-white">已上架</span>}
                    {!p.listed && p.listed_count > 0 && (
                      <span className="absolute bottom-2 right-2 text-xs rounded px-1.5 bg-green-600/80 text-white">已上架 {p.listed_count}/{p.variants}</span>
                    )}
                    {/* 勾选框放在主图上：点框只勾选，不进详情页。按父子合并时勾选整组子体 */}
                    <span className="absolute bottom-2 left-2 bg-white/90 rounded p-1 leading-none"
                      onClick={e => { e.preventDefault(); e.stopPropagation(); toggleSel(p); }}>
                      <input type="checkbox" readOnly checked={n === codes.length} ref={el => { if (el) el.indeterminate = n > 0 && n < codes.length; }}
                        className="w-4 h-4 cursor-pointer align-middle" title={multi ? `勾选这组 ${p.variants} 款` : '勾选'} />
                    </span>
                  </Link>
                  <div className="p-3 flex flex-col gap-1 flex-1">
                    <div className="text-xs text-blue-600 font-mono flex items-center gap-1">
                      SKU: {p.code}{multi && <span className="text-gray-500 font-sans">等 {p.variants} 款</span>}
                    </div>
                    <div className="text-sm text-gray-800 line-clamp-2 min-h-[2.5rem]" title={p.name || ''}>{p.name || '—'}</div>
                    {multi && p.labels?.length > 0 && (
                      <div className="text-xs text-gray-500 truncate" title={p.labels.join(' · ')}>{p.labels.join(' · ')}</div>
                    )}
                    {multi && p.stock > 0 && p.in_stock_variants < p.variants && (
                      <div className="text-xs text-gray-400">{p.in_stock_variants}/{p.variants} 款有货</div>
                    )}
                    <div className="mt-auto text-lg font-semibold text-gray-900">
                      {sym}{p.price.toFixed(2)}{multi && p.price_max > p.price && <> – {sym}{p.price_max.toFixed(2)}</>}
                    </div>
                  </div>
                </div>
                );
              })}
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
        copyText={node.label || null}
        onClick={() => { onPick(node.path); if (hasChildren && !open) onToggle(node.path); }} />
      {open && node.children.map(c => (
        <CatNode key={c.path} node={c} depth={depth + 1} selected={selected} expanded={expanded} onToggle={onToggle} onPick={onPick} onEditZh={onEditZh} />
      ))}
    </>
  );
}

function CatItem({ label, sub = null, count, active, onClick, depth = 0, arrow = null, onArrow, onEdit = null, copyText = null }) {
  return (
    <div className={`group flex items-center gap-1 rounded-lg text-sm ${active ? 'bg-brand-50 text-brand font-medium' : 'hover:bg-gray-50 text-gray-700'}`}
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
      {copyText && <CopyButton text={copyText} title="复制英文类目名" className="opacity-0 group-hover:opacity-100 focus:opacity-100" />}
      {onEdit && (
        <button type="button" onClick={onEdit} title="设置中文名"
          className="w-5 shrink-0 text-xs text-gray-300 hover:text-blue-600 opacity-0 group-hover:opacity-100">✎</button>
      )}
    </div>
  );
}

const fmtTime = (t) => (t ? new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
const STATUS = { pending: '待领取', claimed: '已领取', running: '上架中', done: '已完成' };

function copy(text) {
  navigator.clipboard?.writeText(text).then(() => alert('已复制'), () => prompt('复制下面的内容：', text));
}

function PickResult({ r, onClose }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-xl p-5 w-full max-w-sm space-y-3" onClick={e => e.stopPropagation()}>
        <div className="font-bold">🎯 选品码已生成</div>
        <div className="text-3xl font-mono tracking-widest text-center text-blue-700 select-all">{r.pick_code}</div>
        <div className="text-sm text-gray-600">
          {r.country} · {r.sku_count} 个 SKU{r.family_added > 0 && `（含同组父子体 ${r.family_added} 个）`}。在 AI 工具「一键处理 → 一键上架更新（ERP选品）」里填这个选品码运行；
          店铺里已上架的 SKU 会自动跳过，每轮约 2000 个。最后一次使用后 7 天内有效。
        </div>
        <div className="flex gap-2 justify-end">
          <button className="btn btn-primary" onClick={() => copy(r.pick_code)}>复制</button>
          <button className="btn btn-ghost border" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}

// 销售总表回收站（仅 BOSS）：从总表删除的商品保留 30 天，按删除批次列出，可勾选或整批恢复
function RecycleBin({ country, onClose, onRestored }) {
  const [data, setData] = useState(null);
  const [sel, setSel] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const load = () => api.get(`/admin/products/master-recycle/${encodeURIComponent(country)}`)
    .then(r => setData(r.data)).catch(e => setData({ rows: [], error: e.response?.data?.error || '加载失败' }));
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [country]);
  const batches = useMemo(() => {
    const m = new Map();
    for (const r of data?.rows || []) {
      if (!m.has(r.batch_id)) m.set(r.batch_id, { id: r.batch_id, at: r.deleted_at, by: r.deleted_by, rows: [] });
      m.get(r.batch_id).rows.push(r);
    }
    return [...m.values()];
  }, [data]);
  const toggle = (ids, on) => setSel(prev => {
    const next = new Set(prev);
    ids.forEach(id => (on ? next.add(id) : next.delete(id)));
    return next;
  });
  const restore = async (ids) => {
    if (!ids.length) return;
    if (!confirm(`确认把 ${ids.length} 个商品恢复到「${country}」销售总表？`)) return;
    setBusy(true);
    try {
      const { data: r } = await api.post(`/admin/products/master-recycle/${encodeURIComponent(country)}/restore`, { ids });
      alert(`已恢复 ${r.restored} 个商品${r.skipped ? `，${r.skipped} 个总表里已有（跳过）` : ''}。总表文件和分类计数正在后台更新`);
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
          <div className="font-bold">♻️ {country} 销售总表回收站</div>
          <span className="text-xs text-gray-500">删除后保留 {data?.days || 30} 天</span>
          <button className="ml-auto text-gray-400 hover:text-gray-700" onClick={onClose}>✕</button>
        </div>
        {!data && <div className="text-gray-400 text-sm">加载中…</div>}
        {data?.error && <div className="text-red-600 text-sm">{data.error}</div>}
        {data && !data.error && !batches.length && <div className="text-gray-400 text-sm">回收站是空的</div>}
        <div className="overflow-y-auto space-y-3">
          {batches.map(b => {
            const ids = b.rows.map(r => r.id);
            const allOn = ids.every(id => sel.has(id));
            return (
              <div key={b.id} className="border rounded-lg">
                <div className="flex items-center gap-2 px-3 py-2 bg-gray-50 text-sm">
                  <input type="checkbox" checked={allOn} onChange={e => toggle(ids, e.target.checked)} />
                  <span>{new Date(b.at).toLocaleString('zh-CN')} · {b.by || '-'} 删除 <b>{b.rows.length}</b> 个</span>
                  <button className="ml-auto btn btn-primary text-xs py-1 px-2 disabled:opacity-50" disabled={busy} onClick={() => restore(ids)}>恢复整批</button>
                </div>
                <div className="divide-y">
                  {b.rows.map(r => (
                    <label key={r.id} className="flex items-center gap-2 px-3 py-1 text-sm cursor-pointer">
                      <input type="checkbox" checked={sel.has(r.id)} onChange={e => toggle([r.id], e.target.checked)} />
                      <span className="font-mono w-24 shrink-0">{r.sku}</span>
                      <span className="truncate text-gray-600">{r.title || ''}</span>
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

// 我的选品码 + 店铺同步码
function ShelfPanel({ onClose }) {
  const [key, setKey] = useState('');
  const [proxyFor, setProxyFor] = useState(null);
  const [rows, setRows] = useState([]);
  const load = () => api.get('/shelf/selections').then(r => setRows(r.data.rows || [])).catch(() => setRows([]));
  useEffect(() => { api.get('/shelf/sync-key').then(r => { setKey(r.data.key); setProxyFor(r.data.proxy_for || null); }).catch(() => {}); load(); }, []);
  const reset = async () => {
    if (!confirm('重置后旧同步码立即失效，需要在 AI 工具里改成新码。确认重置？')) return;
    const { data } = await api.post('/shelf/sync-key/reset');
    setKey(data.key);
  };
  const del = async (id) => {
    if (!confirm('删除这个选品码？删除后 AI 工具不能再用它。')) return;
    await api.delete(`/shelf/selections/${id}`);
    load();
  };
  const st = (s) => (s ? Object.entries({ selected: '已选', listed: '已在店铺', no_stock: '无库存', violation: '违规排除', not_in_master: '不在总表', queued: '本轮处理', remaining: '待上架' })
    .filter(([k]) => s[k] !== undefined).map(([k, l]) => `${l} ${s[k]}`).join(' · ') : '');
  return (
    <div className="bg-white rounded-xl shadow p-4 space-y-4 text-sm">
      <div className="flex items-center justify-between">
        <div className="font-medium">🎯 选品上架</div>
        <button onClick={onClose} className="text-gray-400 hover:text-gray-700">✕</button>
      </div>
      {proxyFor && (
        <div className="bg-blue-50 text-blue-800 rounded px-3 py-2">
          你在代「{proxyFor}」选品：产品展示用的是 {proxyFor} 的店铺上架数据，生成的选品码记在 {proxyFor} 名下，
          {proxyFor} 的 AI 工具填选品码即可上架。
        </div>
      )}
      {!proxyFor && (
      <div className="space-y-1">
        <div className="font-medium">店铺同步码</div>
        <div className="text-gray-500 text-xs">
          填到 AI 工具「一键处理 → 基础设置 → ERP 同步码」（只填一次）。之后 AI 工具每次下载商品报告，都会把该店铺已上架的 SKU 同步过来，
          产品展示里就能按店铺看「已上架 / 未上架」。
        </div>
        <div className="flex items-center gap-2">
          <code className="bg-gray-50 border rounded px-2 py-1 select-all">{key || '…'}</code>
          <button className="btn btn-ghost border text-xs py-1" onClick={() => copy(key)}>复制</button>
          <button className="text-xs text-gray-500 hover:text-red-600" onClick={reset}>重置</button>
        </div>
      </div>
      )}
      <div className="space-y-1">
        <div className="font-medium">{proxyFor ? `${proxyFor} 的选品码` : '我的选品码'}</div>
        {!rows.length && <div className="text-gray-400">还没有。勾选商品后点「生成选品码」。</div>}
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead><tr className="text-left text-gray-500"><th className="py-1">选品码</th><th>名称</th><th>国家</th><th>SKU</th><th>状态</th><th>进度</th><th>生成人</th><th>更新</th><th></th></tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.id} className="border-t">
                    <td className="py-1 font-mono">
                      <button className="hover:text-brand" title="复制" onClick={() => copy(r.pick_code)}>{r.pick_code}</button>
                    </td>
                    <td>{r.name || '—'}</td>
                    <td>{r.country}</td>
                    <td>{r.sku_count}</td>
                    <td>{r.expired ? <span className="text-gray-400">已过期</span> : (STATUS[r.status] || r.status)}{r.last_shop ? `（${r.last_shop}）` : ''}</td>
                    <td className="text-gray-500">{st(r.stats)}</td>
                    <td className="text-gray-500">{r.created_by_name || '—'}</td>
                    <td className="text-gray-500">{fmtTime(r.updated_at)}</td>
                    <td><button className="text-gray-400 hover:text-red-600" onClick={() => del(r.id)}>删除</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
