import { useEffect, useState, lazy, Suspense } from 'react';
import ProductLinks, { AmazonLinks, amazonUrl } from '../../components/ProductLinks.jsx';
import api from '../../api';
import EditableAmount from '../../components/EditableAmount.jsx';
import SkuThumbs from '../../components/SkuThumbs.jsx';
import { FX_CURRENCIES, fmtMoney } from '../../lib/currency';

const OwnerCols = lazy(() => import('./OwnerColumns.jsx').then(m => ({
  default: ({ kind, order, onChanged, isOwner, sym }) => kind === 'h' ? <m.OrderRealHeader /> : <m.OrderRealCells order={order} onChanged={onChanged} isOwner={isOwner} sym={sym} />
})));

const statusLabel = { pending_purchase: '待采购', pending_shipment: '待发货', shipped: '已发货', completed: '已完成', cancelled: '已取消', refunded: '已退款' };
const statusColor = {
  pending_purchase: 'bg-orange-100 text-orange-700',
  pending_shipment: 'bg-blue-100 text-blue-700',
  shipped: 'bg-purple-100 text-purple-700',
  completed: 'bg-green-100 text-green-700',
  cancelled: 'bg-red-100 text-red-700',
  refunded: 'bg-yellow-100 text-yellow-700',
};

// 各国亚马逊站点的结算币种与符号（与 server/db.js seedAmazonRates 保持一致）
const COUNTRY_CURRENCY = { 美国: 'USD', 英国: 'GBP', 德国: 'EUR', 法国: 'EUR', 荷兰: 'EUR', 意大利: 'EUR', 西班牙: 'EUR', 波兰: 'PLN' };
const CURRENCY_SYMBOL = { USD: '$', GBP: '£', EUR: '€', PLN: 'zł' };
const amazonSym = (country) => CURRENCY_SYMBOL[COUNTRY_CURRENCY[country]] || '$';
// 付款币种可选项：人民币 + 订单原币（仅 USD/GBP/EUR，波兰 PLN 只能人民币）
const payCurrencies = (country) => ['CNY', ...(FX_CURRENCIES.includes(COUNTRY_CURRENCY[country]) ? [COUNTRY_CURRENCY[country]] : [])];
function PayCurrencyRadios({ country, value, onChange }) {
  return (
    <div className="flex gap-4 text-sm">
      {payCurrencies(country).map(c => (
        <label key={c} className="flex items-center gap-1 cursor-pointer">
          <input type="radio" checked={value === c} onChange={() => onChange(c)} />
          {c === 'CNY' ? '人民币余额' : `${c} 余额（订单原币）`}
        </label>
      ))}
    </div>
  );
}
// 12 小时内新确认采购、已转入待发货的订单显示「新」标识（confirmed_at 为 UTC）
const isNewConfirmed = (o) => o.status === 'pending_shipment' && o.confirmed_at
  && Date.now() - Date.parse(o.confirmed_at.replace(' ', 'T') + 'Z') < 12 * 3600 * 1000;
// 操作列固定在表格右侧：小屏/高缩放（如 1920 宽 125% 缩放）下表格横向滚动时「确认采购」等按钮始终可见
const STICKY_ACTION = 'sticky right-0 z-10 shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.25)]';
const NewBadge = () => <span className="badge bg-red-500 text-white text-[10px] whitespace-nowrap" title="12 小时内新确认采购">🆕 新</span>;

export default function AdminOrders() {
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);
  const [me, setMe] = useState(null);
  const [users, setUsers] = useState([]);
  const [filters, setFilters] = useState({ status: 'pending_purchase', q: '', start: '', end: '', country: '', user_id: '' });
  const [confirmOrder, setConfirmOrder] = useState(null);
  const [staffConfirmOrder, setStaffConfirmOrder] = useState(null);
  const [assignOrder, setAssignOrder] = useState(null);
  const [showManual, setShowManual] = useState(false);
  const [detailOrder, setDetailOrder] = useState(null);
  const [exporting, setExporting] = useState('');  // '' | 'filtered' | 'all'
  const [selected, setSelected] = useState(() => new Set()); // 勾选的订单 id（导出欧洲采购模板用）
  const toggleSel = (id) => setSelected(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allPageSelected = rows.length > 0 && rows.every(o => selected.has(o.id));
  const togglePage = () => setSelected(prev => {
    const n = new Set(prev);
    if (allPageSelected) rows.forEach(o => n.delete(o.id)); else rows.forEach(o => n.add(o.id));
    return n;
  });
  const isOwner = !!me?.is_owner;
  // 成本相关列：BOSS 始终可见；管理员需 BOSS 在「管理员」页授予「查看真实采购价/加价」
  const canSeeCost = isOwner || (me?.permissions || []).includes('cost_view');
  // 成本列可临时隐藏（如需要给别人看屏幕时），偏好记在本机浏览器
  const [costHidden, setCostHidden] = useState(() => localStorage.getItem('adminOrders.hideCost') === '1');
  const toggleCostHidden = () => setCostHidden(v => {
    localStorage.setItem('adminOrders.hideCost', v ? '0' : '1');
    return !v;
  });
  const showCost = canSeeCost && !costHidden;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const noFilter = filters.status === 'all' && !filters.q && !filters.start && !filters.end && !filters.country && !filters.user_id;

  // 创建时间筛选：结束日只填了日期时补到当天 23:59:59，把当天订单纳入范围
  const buildDateParams = () => {
    const p = {};
    if (filters.start) p.start = `${filters.start} 00:00:00`;
    if (filters.end) p.end = `${filters.end} 23:59:59`;
    return p;
  };

  const load = () => {
    if (noFilter) {
      setRows([]);
      setTotal(0);
      return;
    }
    const params = { limit: pageSize, offset: page * pageSize, ...buildDateParams() };
    if (filters.status !== 'all') params.status = filters.status;
    if (filters.q) params.q = filters.q;
    if (filters.country) params.country = filters.country;
    if (filters.user_id) params.user_id = filters.user_id;
    api.get('/admin/orders', { params }).then(r => { setRows(r.data.rows); setTotal(r.data.total || 0); });
  };
  useEffect(() => { api.get('/auth/me').then(r => setMe(r.data)); }, []);
  // include_admins=1：管理员/BOSS 名下也可能挂着订单，用户筛选需要能选到他们
  useEffect(() => { api.get('/admin/users', { params: { include_admins: 1 } }).then(r => setUsers(r.data || [])); }, []);
  useEffect(load, [filters.status, filters.start, filters.end, filters.country, filters.user_id, page, pageSize]);
  // 搜索：回到第 1 页（若已在第 1 页则直接重查，因为 q 不在依赖里）
  const doSearch = () => { if (page !== 0) setPage(0); else load(); };

  const sync = async () => {
    if (!confirm('从供应商同步最近 90 天订单的发货状态与跟踪号？\n（按 1 秒/请求限速，订单多时可能耗时几分钟，期间页面可切换）')) return;
    try {
      const { data } = await api.post('/admin/orders/sync');
      alert(`同步完成：共拉取 ${data.total} 单 (since ${data.since})\n  ✓ 命中更新 ${data.updated} 单\n  · 本地不存在跳过 ${data.not_found} 单`);
      load();
    } catch (e) { alert(e.response?.data?.error || '同步失败'); }
  };

  const importHistory = async () => {
    const since = prompt('导入从哪一天起的历史订单？格式 YYYY-MM-DD', '2020-01-01');
    if (!since) return;
    if (!confirm(`确认从供应商拉取 ${since} 之后的所有订单导入本地？已存在的不会重复导入。`)) return;
    try {
      const { data } = await api.post('/admin/orders/import-from-dropxl', { since });
      let msg = `共拉取 ${data.total} 单：\n  ✓ 新导入 ${data.imported} 单\n  · 已存在跳过 ${data.skipped} 单`;
      if (data.failed) msg += `\n  ✗ 失败 ${data.failed} 单`;
      if (data.errors?.length) msg += `\n\n错误样例：\n${data.errors.join('\n')}`;
      alert(msg);
      load();
    } catch (e) { alert(e.response?.data?.error || '导入失败'); }
  };

  // 导入物流信息表格：按「订单号」匹配订单编号，回填承运人、跟踪号（承运人为 - 的行不处理）
  const importTracking = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    try {
      const { data } = await api.post('/admin/orders/import-tracking', fd);
      let msg = `导入完成：\n  ✓ 更新承运人/跟踪号 ${data.updated} 单\n  · 承运人为 - 跳过 ${data.skipped} 行`;
      if (data.not_found.length) msg += `\n  ✗ 系统中未找到 ${data.not_found.length} 单：\n${data.not_found.slice(0, 20).join('\n')}${data.not_found.length > 20 ? '\n…' : ''}`;
      alert(msg);
      load();
    } catch (err) { alert(err.response?.data?.error || '导入失败'); }
  };

  // 仅 BOSS：按当前系统汇率重算单个订单的采购¥（补全历史导入单缺失的¥）
  const recomputeCny = async (o) => {
    const cur = COUNTRY_CURRENCY[o.country] || 'USD';
    if (!confirm(`按"当前系统采购汇率"重算订单 ${o.order_no} 的采购¥？\n采购¥ = 采购${cur} × 当前${cur}采购汇率，并把该订单汇率更新为当前汇率。`)) return;
    try {
      await api.post(`/admin/orders/${o.id}/recompute-cny`);
      load();
    } catch (e) { alert(e.response?.data?.error || '重算失败'); }
  };

  // 确认采购：BOSS 打开确认窗口（可改汇率/补款）；其他管理员一键确认，按「采购(¥)」列金额从分销商余额扣款
  const confirmPurchase = async (o) => {
    if (isOwner) return setConfirmOrder(o);
    const cny = Number(o.purchase_amount_cny) || 0;
    if (!(cny > 0)) return alert('该订单采购(¥)金额尚未计算，请联系 BOSS 核对后再确认');
    setStaffConfirmOrder(o);
  };

  const deleteOrder = async (o) => {
    if (!confirm(`确定删除订单 ${o.order_no}？\n若该订单已扣款，将按净扣款金额自动退回分销商余额。\n此操作不可恢复。`)) return;
    try {
      const { data } = await api.delete(`/admin/orders/${o.id}`);
      if (data?.refunded) alert(`已删除，并退回分销商余额 ${data.refunded}`);
      load();
    } catch (e) { alert(e.response?.data?.error || '删除失败'); }
  };

  // 通过 API 重新推送订单到供应商(DropXL)；已推送过的订单也可再次推送（二次确认）
  const pushDropxl = async (o) => {
    if (!confirmPush(o)) return;
    try {
      const { data } = await api.post(`/admin/orders/${o.id}/push-dropxl`, { force: !!o.dropxl_order_id });
      alert(`推送成功${data.dropxl_order_id ? `，供应商订单号：${data.dropxl_order_id}` : ''}`);
      load();
    } catch (e) { alert(e.response?.data?.error || '推送失败'); load(); }
  };

  // 仅 BOSS：一键补算所有"采购¥为 0 / 未计算"的订单（不动已正常的订单）
  const recomputeAllMissing = async () => {
    if (!confirm('把所有"采购¥为 0 / 未计算"的订单按各国当前采购汇率补算采购¥？\n（只补缺，不影响采购¥已正常的订单）')) return;
    try {
      const { data } = await api.post('/admin/orders/recompute-cny-missing');
      alert(`扫描 ${data.scanned} 单，实际补算 ${data.updated} 单`);
      load();
    } catch (e) { alert(e.response?.data?.error || '补算失败'); }
  };

  // 导出订单列表为 xlsx。all=true 时不带筛选条件导出全部订单，否则导出当前筛选结果
  // （后端按同一套筛选条件在子进程生成，订单量大时耗时较久，期间禁用按钮防重复触发）
  const exportOrders = async (all = false) => {
    const body = {};
    if (all) {
      if (!confirm('确认导出全部订单为 Excel？\n订单量大时生成需要一些时间，请耐心等待。')) return;
      body.all = true;
    } else {
      Object.assign(body, buildDateParams());
      if (filters.status !== 'all') body.status = filters.status;
      if (filters.q) body.q = filters.q;
      if (filters.country) body.country = filters.country;
      if (filters.user_id) body.user_id = filters.user_id;
      if (!body.status && !body.q && !body.start && !body.end && !body.country && !body.user_id) {
        return alert('请先选择状态 / 搜索 / 时间范围再导出，或使用「导出全部订单」');
      }
    }
    setExporting(all ? 'all' : 'filtered');
    try {
      const r = await api.post('/admin/orders/export', body, { responseType: 'blob' });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `orders-${all ? 'all-' : ''}${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      let msg = '导出失败';
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).error || msg; } catch {}
      } else {
        msg = e.response?.data?.error || e.message;
      }
      alert(msg);
    } finally {
      setExporting('');
    }
  };

  // 按当前筛选条件导出采购模板；format='eu' 导出欧洲订单采购模板
  // 欧洲采购模板：有勾选的订单时只导出勾选的订单，否则按当前筛选条件导出
  const exportDropxlTemplate = async (format) => {
    const label = format === 'eu' ? '欧洲订单采购模板' : '供应商采购模板';
    let body;
    if (format === 'eu' && selected.size > 0) {
      body = { ids: [...selected], format: 'eu' };
      if (!confirm(`确认将勾选的 ${selected.size} 个订单导出为${label}？\n• 导出后请前往供应商后台手动提交`)) return;
    } else {
      body = { ...buildDateParams() };
      if (filters.status !== 'all') body.status = filters.status;
      if (filters.q) body.q = filters.q;
      if (filters.country) body.country = filters.country;
      if (filters.user_id) body.user_id = filters.user_id;
      if (!body.status && !body.q && !body.start && !body.end && !body.country && !body.user_id) {
        return alert('请先选择状态 / 搜索 / 时间范围再导出采购模板');
      }
      if (format === 'eu') body.format = 'eu';
      if (!confirm(`确认将当前筛选条件下的订单（共 ${total} 单）导出为${label}？\n• 导出后请前往供应商后台手动提交`)) return;
    }
    try {
      const r = await api.post('/admin/orders/dropxl-template-export', body, { responseType: 'blob' });
      const blob = r.data;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${format === 'eu' ? 'eu-' : ''}purchase-orders-${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      // blob 错误响应需特殊处理
      let msg = '导出失败';
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).error || msg; } catch {}
      } else {
        msg = e.response?.data?.error || e.message;
      }
      alert(msg);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col lg:flex-row lg:justify-between lg:items-center gap-3">
        <h1 className="text-2xl font-bold shrink-0">📋 订单管理</h1>
        <div className="flex gap-2 flex-wrap lg:justify-end">
          <button onClick={() => setShowManual(true)} className="btn btn-primary text-sm py-1.5" title="手工录入订单（如欧洲等未对接 API 的国家）">➕ 手工新增订单</button>
          {isOwner && <button onClick={recomputeAllMissing} className="btn btn-ghost border text-sm py-1.5" title='把所有"采购¥为0/未计算"的订单按各国当前采购汇率补算'>🔄 补算采购¥(零值单)</button>}
          <button onClick={() => exportOrders(false)} disabled={!!exporting} className="btn btn-ghost border text-sm py-1.5" title="导出当前筛选结果的订单列表为 Excel">📤 {exporting === 'filtered' ? '导出中…' : '导出筛选订单'}</button>
          <button onClick={() => exportOrders(true)} disabled={!!exporting} className="btn btn-ghost border text-sm py-1.5" title="不带筛选条件，导出全部订单为 Excel">📤 {exporting === 'all' ? '导出中…' : '导出全部订单'}</button>
          <button onClick={() => exportDropxlTemplate()} className="btn btn-success text-sm py-1.5" title="按当前筛选条件导出供应商采购模板">📥 导出采购模板</button>
          <button onClick={() => exportDropxlTemplate('eu')} className="btn btn-success text-sm py-1.5" title="有勾选订单时只导出勾选的订单，否则按当前筛选条件导出">📥 导出欧洲采购模板{selected.size > 0 ? `（已选 ${selected.size}）` : ''}</button>
          {selected.size > 0 && <button onClick={() => setSelected(new Set())} className="btn btn-ghost border text-sm py-1.5" title="清空勾选">✕ 清空勾选</button>}
          <label className="btn btn-warning text-sm py-1.5 cursor-pointer" title="按表格「订单号」匹配订单，回填「承运人」「物流跟踪号」；承运人为 - 的行不处理">
            📥 导入物流单号
            <input type="file" accept=".xlsx,.xls" className="hidden" onChange={importTracking} />
          </label>
          <button onClick={importHistory} className="btn btn-warning text-sm py-1.5">📥 导入历史订单</button>
          <button onClick={sync} className="btn btn-secondary text-sm py-1.5">🔄 从供应商同步跟踪号/状态</button>
        </div>
      </div>

      <div className="bg-white rounded-xl shadow p-3 space-y-3">
        {/* 状态标签：不可被压缩，避免中文竖排 */}
        <div className="flex gap-2 flex-wrap items-center">
          {['all', 'pending_purchase', 'pending_shipment', 'shipped', 'completed', 'cancelled', 'refunded'].map(s => (
            <button key={s} onClick={() => { setFilters({ ...filters, status: s }); setPage(0); }}
              className={`shrink-0 whitespace-nowrap px-3 py-1.5 rounded-md text-sm border ${filters.status === s ? 'bg-brand border-brand text-white shadow-button' : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'}`}>
              {s === 'all' ? '全部' : statusLabel[s]}
            </button>
          ))}
        </div>

        {/* 筛选条件 */}
        <div className="flex gap-2 flex-wrap items-center border-t pt-3">
          <span className="text-xs text-gray-500 whitespace-nowrap shrink-0">创建时间</span>
          <input type="date" className="field py-1 w-auto shrink-0 text-sm" value={filters.start} max={filters.end || undefined}
            onChange={e => { setFilters({ ...filters, start: e.target.value }); setPage(0); }} />
          <span className="text-gray-400 shrink-0">~</span>
          <input type="date" className="field py-1 w-auto shrink-0 text-sm" value={filters.end} min={filters.start || undefined}
            onChange={e => { setFilters({ ...filters, end: e.target.value }); setPage(0); }} />
          {(filters.start || filters.end) && (
            <button onClick={() => { setFilters({ ...filters, start: '', end: '' }); setPage(0); }}
              className="text-xs text-brand hover:underline shrink-0 whitespace-nowrap" title="清除时间筛选">清除时间</button>
          )}
          <select className="field py-1 w-auto shrink-0 text-sm" value={filters.country} title="按国家筛选"
            onChange={e => { setFilters({ ...filters, country: e.target.value }); setPage(0); }}>
            <option value="">全部国家</option>
            {MO_COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <select className="field py-1 w-auto shrink-0 text-sm max-w-[12rem]" value={filters.user_id} title="按用户筛选（含管理员）"
            onChange={e => { setFilters({ ...filters, user_id: e.target.value }); setPage(0); }}>
            <option value="">全部用户</option>
            {users.map(u => (
              <option key={u.id} value={u.id}>{u.display_name || u.username}{u.is_admin ? '（管理员）' : ''}</option>
            ))}
          </select>
          <input className="field py-1 text-sm flex-1 min-w-[10rem] sm:max-w-xs" placeholder="搜索订单号/用户/店铺" value={filters.q} onChange={e => setFilters({ ...filters, q: e.target.value })} onKeyDown={e => { if (e.key === 'Enter') doSearch(); }} />
          <button onClick={doSearch} className="btn btn-primary text-sm py-1.5 shrink-0">搜索</button>
          {canSeeCost && (
            <button onClick={toggleCostHidden} aria-pressed={costHidden} className="btn btn-secondary text-sm py-1.5 shrink-0 md:ml-auto"
              title="真实(原币)、加价%、PayPal汇率、真实采购价(¥)、差价利润(¥) 五列">
              {costHidden ? '显示成本列' : '隐藏成本列'}
            </button>
          )}
        </div>
      </div>

      {/* 手机端：卡片视图（关键字段+操作；详细数据走详情/确认弹窗） */}
      <div className="md:hidden space-y-2">
        {rows.map(o => {
          const sales = Number(o.amazon_amount) || 0;
          const purchase = Number(o.purchase_amount_usd) || 0;
          const purchaseCny = Number(o.purchase_amount_cny) || 0;
          const profit = sales > 0 ? sales - purchase : 0;
          return (
            <div key={o.id} className="bg-white rounded-lg shadow p-3 text-sm">
              <div className="flex items-center justify-between gap-2 mb-1">
                <SkuThumbs order={o} size="w-10 h-10" max={2} />
                <span className="font-mono text-xs truncate flex-1">{o.order_no}</span>
                <span className="flex items-center gap-1 shrink-0">
                  {isNewConfirmed(o) && <NewBadge />}
                  <span className={`badge ${statusColor[o.status] || 'bg-gray-100'} text-xs`}>{statusLabel[o.status] || o.status}</span>
                </span>
              </div>
              <div className="text-xs text-gray-600 mb-1 truncate">
                {o.display_name || o.username} · {o.country} / {o.shop_name || '-'}
                {o.supplier === 'drophr' && <span className="badge bg-amber-100 text-amber-800 ml-1">DropHR</span>}
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs">
                <div>亚马逊：<b>{amazonSym(o.country)}{sales.toFixed(2)}</b></div>
                <div>采购：{amazonSym(o.country)}{purchase.toFixed(2)}</div>
                <div className="text-red-600 flex items-center gap-0.5">
                  采购¥：{isOwner
                    ? <span className="-my-1"><EditableAmount value={purchaseCny} prefix="¥"
                        onSave={async (v) => { await api.put(`/admin/orders/${o.id}/purchase-cny`, { purchase_amount_cny: v }); load(); }} /></span>
                    : `¥${purchaseCny.toFixed(2)}`}
                </div>
                <div className={profit >= 0 ? 'text-green-700' : 'text-red-600'}>
                  利润：{sales === 0 ? '—' : `${profit >= 0 ? '+' : ''}${amazonSym(o.country)}${profit.toFixed(2)}`}
                </div>
              </div>
              {(o.dropxl_order_id || o.tracking_no) && (
                <div className="text-[11px] text-gray-500 font-mono mt-1 truncate">
                  {o.dropxl_order_id && <>供应商：{o.dropxl_order_id}　</>}
                  {o.tracking_no && <>{o.shipping_carrier ? `[${o.shipping_carrier}] ` : ''}📮{o.tracking_no}</>}
                </div>
              )}
              <div className="text-[11px] text-gray-400 mt-1">{o.created_at ? new Date(o.created_at).toLocaleString('zh-CN', { hour12: false }) : ''}</div>
              <div className="flex gap-3 text-xs mt-2">
                {o.status === 'pending_purchase' && (
                  <>
                    <button onClick={() => confirmPurchase(o)} className="text-green-600 hover:underline">确认采购</button>
                    <button onClick={() => pushDropxl(o)} className="text-orange-600 hover:underline" title={o.dropxl_push_error || '通过 API 重新推送到供应商'}>🚚 重新推送</button>
                  </>
                )}
                <ProductLinks order={o} base="/admin/catalog" />
                <AmazonLinks order={o} />
                <button onClick={() => setDetailOrder(o)} className="text-brand hover:underline">详情</button>
                <button onClick={() => setAssignOrder(o)} className="text-brand hover:underline">👤 分配</button>
                <button onClick={() => deleteOrder(o)} className="text-red-600 hover:underline">删除</button>
              </div>
            </div>
          );
        })}
        {rows.length === 0 && (
          <div className="text-center text-gray-400 p-6 bg-white rounded-lg shadow">
            {noFilter ? '请先在上方选择具体状态查看订单' : '暂无订单'}
          </div>
        )}
      </div>

      <div className="bg-white rounded-xl shadow overflow-x-auto hidden md:block">
        {/* 紧凑布局：单元格内边距/字号收小，创建时间并入订单号列，操作按钮竖排；订单号列横向滚动时固定在左侧 */}
        <table className="w-full text-xs [&_td]:px-2 [&_th]:px-2 [&_td]:py-1.5">
          <thead className="bg-gray-50 text-gray-600 text-xs [&_th]:whitespace-nowrap">
            <tr>
              <th className="px-3 py-2 text-left sticky left-0 z-10 bg-gray-50">
                <label className="inline-flex items-center gap-1 cursor-pointer" title="勾选本页全部（用于导出欧洲采购模板）">
                  <input type="checkbox" checked={allPageSelected} onChange={togglePage} />订单号 / 创建时间
                </label>
              </th>
              <th className="px-3 py-2 text-left">用户</th>
              <th className="px-3 py-2 text-left">国家/店铺</th>
              <th className="px-3 py-2 text-right" title="亚马逊扣除佣金及税后的实际到账金额">亚马逊金额</th>
              <th className="px-3 py-2 text-right">采购(原币)</th>
              <th className="px-3 py-2 text-right">采购(¥)</th>
              <th className="px-3 py-2 text-right" title="按各订单站点币种显示：亚马逊金额 − 采购(原币)">利润(本币)</th>
              <th className="px-3 py-2 text-right" title="按订单锁定汇率（无锁定则用当前系统汇率）换算">利润 (¥)</th>
              <th className="px-3 py-2 text-right" title="成本利润率 = 人民币利润 / 人民币采购价">成本利润率</th>
              {showCost && <Suspense fallback={<><th /><th /><th /><th /><th /></>}><OwnerCols kind="h" /></Suspense>}
              <th className="px-3 py-2 text-left">供应商 ID</th>
              <th className="px-3 py-2 text-left" title="供应商同步回来的承运人，BOSS/管理员可编辑">承运人</th>
              <th className="px-3 py-2 text-left">跟踪号</th>
              <th className="px-3 py-2 text-left">状态</th>
              <th className={`px-3 py-2 text-right bg-gray-50 ${STICKY_ACTION}`}>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(o => {
              const sales = Number(o.amazon_amount) || 0;
              const purchase = Number(o.purchase_amount_usd) || 0;
              const purchaseCny = Number(o.purchase_amount_cny) || 0;
              const profit = sales > 0 ? sales - purchase : 0;
              // 亚马逊金额 -> 人民币：用 amazon_rate_locked（店主保存 amazon_amount 时锁定的亚马逊汇率）
              // 不存在锁定汇率则不计算人民币利润，避免用错误的采购汇率换算
              const amazonRate = Number(o.amazon_rate_locked) || 0;
              const canComputeCny = sales > 0 && amazonRate > 0;
              const profitCny = canComputeCny ? sales * amazonRate - purchaseCny : 0;
              return (
              <tr key={o.id} className={`border-t hover:bg-gray-50 ${selected.has(o.id) ? 'bg-blue-50' : 'bg-white'}`}>
                <td className="px-3 py-2 sticky left-0 z-10 bg-inherit">
                  <div className="flex items-center gap-2">
                    <label className="flex items-start gap-1 cursor-pointer">
                      <input type="checkbox" className="mt-0.5" checked={selected.has(o.id)} onChange={() => toggleSel(o.id)} />
                      <span>
                        <span className="font-mono block">{o.order_no}</span>
                        <span className="text-[11px] text-gray-400 whitespace-nowrap" title={o.created_at}>
                          {o.created_at ? new Date(o.created_at).toLocaleString('zh-CN', { hour12: false }) : '-'}
                        </span>
                      </span>
                    </label>
                    <SkuThumbs order={o} />
                  </div>
                </td>
                <td className="px-3 py-2">
                  <div>{o.display_name || o.username}</div>
                  <button
                    onClick={() => setAssignOrder(o)}
                    className="text-xs text-brand hover:underline mt-0.5"
                    title="把订单归属改到另一个分销商账号"
                  >👤 分配</button>
                </td>
                <td className="px-3 py-2">
                  {o.country} / {o.shop_name || '-'}
                  {o.supplier === 'drophr' && <span className="badge bg-amber-100 text-amber-800 ml-1">DropHR</span>}
                </td>
                <td className="px-3 py-2 text-right">
                  <EditableAmount
                    value={o.amazon_amount || 0}
                    prefix={amazonSym(o.country)}
                    onSave={async (v) => { await api.put(`/admin/orders/${o.id}`, { amazon_amount: v }); load(); }}
                  />
                </td>
                <td className="px-3 py-2 text-right">
                  {isOwner ? (
                    <EditableAmount
                      value={o.purchase_amount_usd || 0}
                      prefix={amazonSym(o.country)}
                      onSave={async (v) => { await api.put(`/admin/orders/${o.id}/purchase-price`, { purchase_amount_usd: v }); load(); }}
                    />
                  ) : (
                    <>{amazonSym(o.country)}{(o.purchase_amount_usd || 0).toFixed(2)}</>
                  )}
                </td>
                <td className="px-3 py-2 text-right text-red-600 whitespace-nowrap">
                  {isOwner ? (
                    // BOSS 直接改采购¥（确认采购时按它扣款；已扣过款的订单只改记录，不补扣 / 退差额）
                    <span className="inline-flex items-center justify-end gap-1">
                      <EditableAmount
                        value={o.purchase_amount_cny || 0}
                        prefix="¥"
                        onSave={async (v) => { await api.put(`/admin/orders/${o.id}/purchase-cny`, { purchase_amount_cny: v }); load(); }}
                      />
                      <button
                        onClick={() => recomputeCny(o)}
                        title="按当前系统汇率重算采购¥"
                        className="text-blue-500 hover:text-blue-700 align-middle"
                      >🔄</button>
                    </span>
                  ) : (
                    <>¥{(o.purchase_amount_cny || 0).toFixed(2)}</>
                  )}
                </td>
                <td className={`px-3 py-2 text-right font-semibold whitespace-nowrap ${sales === 0 ? 'text-gray-400' : profit >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                  {sales === 0 ? '—' : `${profit >= 0 ? '+' : ''}${amazonSym(o.country)}${profit.toFixed(2)}`}
                </td>
                <td className={`px-3 py-2 text-right font-semibold ${!canComputeCny ? 'text-gray-400' : profitCny >= 0 ? 'text-green-700' : 'text-red-600'}`}
                    title={canComputeCny ? `按锁定汇率 ${amazonRate} 换算` : (sales === 0 ? '未填写亚马逊金额' : '该国未设置亚马逊汇率')}>
                  {!canComputeCny ? '—' : `${profitCny >= 0 ? '+' : ''}¥${profitCny.toFixed(2)}`}
                </td>
                <td className={`px-3 py-2 text-right font-semibold ${(!canComputeCny || purchaseCny <= 0) ? 'text-gray-400' : (profitCny / purchaseCny) >= 0 ? 'text-green-700' : 'text-red-600'}`}
                    title="成本利润率 = 人民币利润 / 人民币采购价">
                  {(!canComputeCny || purchaseCny <= 0) ? '—' : `${(profitCny / purchaseCny) >= 0 ? '+' : ''}${((profitCny / purchaseCny) * 100).toFixed(2)}%`}
                </td>
                {showCost && <Suspense fallback={<><td /><td /><td /><td /><td /></>}><OwnerCols kind="c" order={o} onChanged={load} isOwner={isOwner} sym={amazonSym(o.country)} /></Suspense>}
                <td className="px-3 py-2 text-xs font-mono">{o.dropxl_order_id || '-'}</td>
                <td className="px-3 py-2 text-xs">
                  <TrackingCell order={o} field="shipping_carrier" placeholder="如 FedEx / DPD" onSave={async (v) => { await api.put(`/admin/orders/${o.id}`, { shipping_carrier: v }); load(); }} />
                </td>
                <td className="px-3 py-2 text-xs">
                  <TrackingCell order={o} onSave={async (v) => { await api.put(`/admin/orders/${o.id}`, { tracking_no: v }); load(); }} />
                </td>
                <td className="px-3 py-2">
                  <div className="flex flex-col items-start gap-1">
                    <StatusCell order={o} onSave={async (v) => {
                      if (v === 'cancelled' && o.status !== 'cancelled' && o.status !== 'pending_purchase'
                        && !confirm(`确认将订单 ${o.order_no} 改为「已取消」？\n该订单的采购扣款会自动退回到用户余额。`)) return;
                      try {
                        const { data } = await api.put(`/admin/orders/${o.id}`, { status: v });
                        if (data?.refunded) alert(`已改为已取消，已退回用户余额 ${data.refunded}`);
                      } catch (e) { alert(e.response?.data?.error || '修改失败'); }
                      load();
                    }} />
                    {isNewConfirmed(o) && <NewBadge />}
                  </div>
                </td>
                <td className={`px-3 py-2 text-right whitespace-nowrap bg-inherit ${STICKY_ACTION}`}>
                  <div className="flex flex-col items-end gap-0.5">
                    {o.status === 'pending_purchase' && (
                      <>
                        <button onClick={() => confirmPurchase(o)} className="text-green-600 hover:underline text-xs">确认采购</button>
                        <button onClick={() => pushDropxl(o)} className="text-orange-600 hover:underline text-xs" title={o.dropxl_push_error || '通过 API 重新推送到供应商'}>🚚 重新推送</button>
                      </>
                    )}
                    <ProductLinks order={o} base="/admin/catalog" className="text-xs" />
                    <AmazonLinks order={o} className="text-xs" />
                    <button onClick={() => setDetailOrder(o)} className="text-brand hover:underline text-xs">详情</button>
                    <button onClick={() => deleteOrder(o)} className="text-red-600 hover:underline text-xs">删除</button>
                  </div>
                </td>
              </tr>
            );})}
            {rows.length === 0 && <tr><td colSpan={showCost ? 19 : 14} className="p-6 text-center text-gray-400">
              {noFilter ? '请先在上方选择具体状态查看订单' : '暂无订单'}
            </td></tr>}
          </tbody>
          {rows.length > 0 && (() => {
            const t = rows.reduce((a, o) => {
              const sales = Number(o.amazon_amount) || 0;
              const purchase = Number(o.purchase_amount_usd) || 0;
              const purchaseCny = Number(o.purchase_amount_cny) || 0;
              const profit = sales > 0 ? sales - purchase : 0;
              const amazonRate = Number(o.amazon_rate_locked) || 0;
              // 各国币种不同，亚马逊金额无法直接相加，统一按各自锁定汇率折人民币再合计
              const salesCny = (sales > 0 && amazonRate > 0) ? sales * amazonRate : 0;
              const profitCny = (sales > 0 && amazonRate > 0) ? salesCny - purchaseCny : 0;
              // 店主成本列合计：真实(原币) / 真实采购价(¥) / 差价利润(¥)
              const realUsd = Number(o.real_amount_usd) || 0;
              const paypalRate = Number(o.paypal_rate) || 0;
              const realCny = paypalRate > 0 ? realUsd / paypalRate : 0; // 未填 PayPal 汇率的不计入
              const profitDiff = paypalRate > 0 ? purchaseCny - realCny : 0;
              return {
                salesCny: a.salesCny + salesCny,
                purchase: a.purchase + purchase,
                purchaseCny: a.purchaseCny + purchaseCny,
                profit: a.profit + profit,
                profitCny: a.profitCny + profitCny,
                realUsd: a.realUsd + realUsd,
                realCny: a.realCny + realCny,
                profitDiff: a.profitDiff + profitDiff,
              };
            }, { salesCny: 0, purchase: 0, purchaseCny: 0, profit: 0, profitCny: 0, realUsd: 0, realCny: 0, profitDiff: 0 });
            // 利润(本币)各单币种可能不同，仅当本页只有一种站点币种时才合计，否则以利润(¥)合计为准
            const profitCurs = new Set(rows.filter(o => (Number(o.amazon_amount) || 0) > 0).map(o => COUNTRY_CURRENCY[o.country] || 'USD'));
            const profitSym = profitCurs.size <= 1 ? (CURRENCY_SYMBOL[[...profitCurs][0]] || '$') : null;
            // 采购(原币)/真实(原币) 同理：混合币种时无法相加，显示 —，看对应的 ¥ 合计
            const rowCurs = new Set(rows.map(o => COUNTRY_CURRENCY[o.country] || 'USD'));
            const rowSym = rowCurs.size <= 1 ? (CURRENCY_SYMBOL[[...rowCurs][0]] || '$') : null;
            return (
              <tfoot className="bg-gray-50 border-t-2 font-semibold">
                <tr>
                  <td className="px-3 py-2.5 text-gray-700 sticky left-0 bg-gray-50" colSpan={3}>📊 本页合计 ({rows.length} 单)</td>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap" title="各国币种不同，按各订单锁定汇率折算人民币后合计">¥{t.salesCny.toFixed(2)}</td>
                  <td className={`px-3 py-2.5 text-right whitespace-nowrap ${rowSym ? '' : 'text-gray-400'}`}
                      title={rowSym ? '' : '本页含多种站点币种，无法直接合计，请看采购(¥)合计'}>
                    {rowSym ? `${rowSym}${t.purchase.toFixed(2)}` : '—'}
                  </td>
                  <td className="px-3 py-2.5 text-right text-red-600 whitespace-nowrap">¥{t.purchaseCny.toFixed(2)}</td>
                  <td className={`px-3 py-2.5 text-right whitespace-nowrap ${!profitSym ? 'text-gray-400' : t.profit >= 0 ? 'text-green-700' : 'text-red-600'}`}
                      title={profitSym ? '' : '本页含多种站点币种，无法直接合计，请看利润(¥)合计'}>
                    {!profitSym ? '—' : `${t.profit >= 0 ? '+' : ''}${profitSym}${t.profit.toFixed(2)}`}
                  </td>
                  <td className={`px-3 py-2.5 text-right whitespace-nowrap ${t.profitCny >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                    {t.profitCny >= 0 ? '+' : ''}¥{t.profitCny.toFixed(2)}
                  </td>
                  <td className={`px-3 py-2.5 text-right whitespace-nowrap ${(t.purchaseCny > 0 && t.profitCny >= 0) ? 'text-green-700' : t.purchaseCny > 0 ? 'text-red-600' : 'text-gray-400'}`}
                      title="本页合计：总人民币利润 / 总人民币采购价">
                    {t.purchaseCny <= 0 ? '—' : `${(t.profitCny / t.purchaseCny) >= 0 ? '+' : ''}${((t.profitCny / t.purchaseCny) * 100).toFixed(2)}%`}
                  </td>
                  {showCost && <>
                    <td className={`px-3 py-2.5 text-right whitespace-nowrap ${rowSym ? 'text-red-600' : 'text-gray-400'}`}
                        title={rowSym ? '' : '本页含多种站点币种，无法直接合计，请看真实采购价(¥)合计'}>
                      {rowSym ? `${rowSym}${t.realUsd.toFixed(2)}` : '—'}
                    </td>
                    <td />
                    <td />
                    <td className="px-3 py-2.5 text-right text-red-600 whitespace-nowrap">¥{t.realCny.toFixed(2)}</td>
                    <td className={`px-3 py-2.5 text-right whitespace-nowrap ${t.profitDiff >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                      {t.profitDiff >= 0 ? '+' : ''}¥{t.profitDiff.toFixed(2)}
                    </td>
                  </>}
                  <td colSpan={4} />
                  <td className={`bg-gray-50 ${STICKY_ACTION}`} />
                </tr>
              </tfoot>
            );
          })()}
        </table>
      </div>

      {!noFilter && (
        <div className="flex items-center justify-between gap-3 flex-wrap text-sm text-gray-600">
          <div className="whitespace-nowrap">共 {total} 单</div>
          <div className="flex items-center gap-3 flex-wrap">
            <label className="flex items-center gap-1 whitespace-nowrap shrink-0">每页
              <select className="field py-1 w-auto text-sm" value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setPage(0); }}>
                {[20, 50, 100, 200].map(n => <option key={n} value={n}>{n}</option>)}
              </select>
              条
            </label>
            <button className="btn btn-ghost border text-sm py-1.5 shrink-0 disabled:opacity-40" disabled={page <= 0} onClick={() => setPage(p => Math.max(0, p - 1))}>上一页</button>
            <span className="whitespace-nowrap">{page + 1} / {pageCount}</span>
            <button className="btn btn-ghost border text-sm py-1.5 shrink-0 disabled:opacity-40" disabled={page >= pageCount - 1} onClick={() => setPage(p => p + 1)}>下一页</button>
          </div>
        </div>
      )}

      {confirmOrder && (
        <ConfirmModal order={confirmOrder} onClose={() => setConfirmOrder(null)} onDone={() => { setConfirmOrder(null); load(); }}
          onPushed={(p) => { setConfirmOrder(c => c && { ...c, ...p }); load(); }} />
      )}
      {staffConfirmOrder && (
        <StaffConfirmModal order={staffConfirmOrder} onClose={() => setStaffConfirmOrder(null)} onDone={() => { setStaffConfirmOrder(null); load(); }} />
      )}

      {assignOrder && (
        <AssignOrderModal
          order={assignOrder}
          onClose={() => setAssignOrder(null)}
          onDone={() => { setAssignOrder(null); load(); }}
        />
      )}

      {showManual && (
        <ManualOrderModal
          onClose={() => setShowManual(false)}
          onDone={() => { setShowManual(false); load(); }}
        />
      )}

      {detailOrder && (
        <OrderDetailModal
          orderId={detailOrder.id}
          onClose={() => setDetailOrder(null)}
          onSaved={() => load()}
        />
      )}
    </div>
  );
}

// 订单详情（BOSS/管理员，所有状态均可查看）。价格只显示加价后的采购价。可订正分销商填错的买家收货地址。
function OrderDetailModal({ orderId, onClose, onSaved }) {
  const [data, setData] = useState(null);
  const [ship, setShip] = useState(null);
  const [saving, setSaving] = useState(false);
  const [pushing, setPushing] = useState(false);
  const load = () => {
    api.get(`/admin/orders/${orderId}`).then(r => {
      setData(r.data);
      setShip(prev => prev || {
        name: '', phone: '', buyer_email: '', address1: '', address2: '',
        city: '', state: '', postal: '', country: '',
        ...(r.data.shipping || {}),
      });
    }).catch(() => setData({ error: true }));
  };
  useEffect(() => { load(); }, [orderId]);
  const setS = (k, v) => setShip(p => ({ ...p, [k]: v }));
  const save = async () => {
    setSaving(true);
    try {
      await api.put(`/admin/orders/${orderId}/shipping`, ship);
      alert('收货地址已保存（仅更新本地记录，不会自动同步到供应商系统）');
      onSaved?.();
    } catch (e) { alert(e.response?.data?.error || '保存失败'); }
    finally { setSaving(false); }
  };
  const pushDropxl = async () => {
    if (!confirmPush(data)) return;
    setPushing(true);
    try {
      const { data: r } = await api.post(`/admin/orders/${orderId}/push-dropxl`, { force: !!data.dropxl_order_id });
      alert(`推送成功${r.dropxl_order_id ? `，供应商订单号：${r.dropxl_order_id}` : ''}`);
      load();
      onSaved?.();
    } catch (e) { alert(e.response?.data?.error || '推送失败'); }
    finally { setPushing(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-start justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl my-4 flex flex-col" style={{ maxHeight: 'calc(100vh - 32px)' }}>
        <div className="flex justify-between items-center p-4 border-b">
          <div className="font-bold">订单详情 {data?.order_no && <span className="font-mono text-sm text-gray-500 ml-2">{data.order_no}</span>}</div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-2xl leading-none">×</button>
        </div>
        {!data ? <div className="p-8 text-center text-gray-400">加载中...</div>
          : data.error ? <div className="p-8 text-center text-red-500">加载失败</div>
          : (
          <div className="flex-1 overflow-y-auto p-4 space-y-4 text-sm">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-gray-700">
              <div>用户: <b>{data.display_name || data.username}</b></div>
              <div>国家/店铺: <b>{data.country} / {data.shop_name || '-'}</b></div>
              <div>采购(原币): {amazonSym(data.country)}{Number(data.purchase_amount_usd || 0).toFixed(2)}</div>
              <div>采购(¥): <span className="text-red-600">¥{Number(data.purchase_amount_cny || 0).toFixed(2)}</span></div>
            </div>

            <div>
              <div className="font-medium mb-1">商品明细</div>
              <table className="w-full text-xs border-t">
                <thead className="text-gray-500"><tr>
                  <th className="px-2 py-1 text-left">SKU</th>
                  <th className="px-2 py-1 text-left">名称</th>
                  <th className="px-2 py-1 text-right">数量</th>
                  <th className="px-2 py-1 text-right">采购单价</th>
                </tr></thead>
                <tbody>
                  {(data.items || []).map(it => (
                    <tr key={it.id} className="border-t">
                      <td className="px-2 py-1 font-mono">
                        {it.sku}
                        {it.asin && <a href={amazonUrl(data.country, it.asin)} target="_blank" rel="noopener noreferrer"
                          className="block text-xs text-amber-700 hover:underline" title="打开亚马逊商品页">🅰 {it.asin}</a>}
                      </td>
                      <td className="px-2 py-1">{it.product_name || '—'}</td>
                      <td className="px-2 py-1 text-right">{it.quantity}</td>
                      <td className="px-2 py-1 text-right">{amazonSym(data.country)}{Number(it.unit_price || 0).toFixed(2)}</td>
                    </tr>
                  ))}
                  {(data.items || []).length === 0 && <tr><td colSpan={4} className="px-2 py-3 text-center text-gray-400">无商品明细</td></tr>}
                </tbody>
              </table>
            </div>

            <div>
              <div className="font-medium mb-1">📍 买家收货地址（可订正邮编/省份等）</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <MoField label="收件人"><input className="field w-full" value={ship.name || ''} onChange={e => setS('name', e.target.value)} /></MoField>
                <MoField label="电话"><input className="field w-full" value={ship.phone || ''} onChange={e => setS('phone', e.target.value)} /></MoField>
                <MoField label="邮箱"><input className="field w-full" value={ship.buyer_email || ''} onChange={e => setS('buyer_email', e.target.value)} /></MoField>
                <MoField label="国家代码"><input className="field w-full" value={ship.country || ''} onChange={e => setS('country', e.target.value)} /></MoField>
                <MoField label="地址1"><input className="field w-full" value={ship.address1 || ''} onChange={e => setS('address1', e.target.value)} /></MoField>
                <MoField label="地址2"><input className="field w-full" value={ship.address2 || ''} onChange={e => setS('address2', e.target.value)} /></MoField>
                <MoField label="城市"><input className="field w-full" value={ship.city || ''} onChange={e => setS('city', e.target.value)} /></MoField>
                <MoField label="州/省"><input className="field w-full" value={ship.state || ''} onChange={e => setS('state', e.target.value)} /></MoField>
                <MoField label="邮编"><input className="field w-full" value={ship.postal || ''} onChange={e => setS('postal', e.target.value)} /></MoField>
              </div>
              <div className="text-xs text-amber-600 mt-2">⚠️ 地址修改只更新本地记录，不会自动同步到供应商系统（DropXL 无修改订单接口）；已成功推送的订单如需改地址，请另行联系供应商。</div>
            </div>

            <div className="border-t pt-3">
              <div className="font-medium mb-1">🚚 供应商(DropXL)推送</div>
              {data.dropxl_order_id ? (
                <>
                  <div className="text-green-700">已成功推送，供应商订单号：<b className="font-mono">{data.dropxl_order_id}</b></div>
                  {data.dropxl_push_status === 'failed' && data.dropxl_push_error && <div className="text-xs text-red-500 mt-1 break-all">最近一次再次推送失败：{data.dropxl_push_error}</div>}
                  <button onClick={pushDropxl} disabled={pushing} className="btn btn-primary mt-2 text-sm">{pushing ? '推送中...' : '🚚 再次推送到供应商'}</button>
                </>
              ) : (
                <>
                  <div className={data.dropxl_push_status === 'failed' ? 'text-red-600' : 'text-gray-500'}>
                    {data.dropxl_push_status === 'failed' ? '推送失败（订单尚未在供应商创建）' : '尚未推送到供应商'}
                  </div>
                  {data.dropxl_push_error && <div className="text-xs text-red-500 mt-1 break-all">错误：{data.dropxl_push_error}</div>}
                  <div className="text-xs text-gray-500 mt-1">省份需填供应商要求的简写（如 CA / NY）。订正省份并保存后，点下方「推送到供应商」即可创建订单。</div>
                  <button onClick={pushDropxl} disabled={pushing} className="btn btn-primary mt-2 text-sm">{pushing ? '推送中...' : '🚚 推送到供应商'}</button>
                </>
              )}
            </div>
          </div>
        )}
        <div className="border-t p-3 flex justify-end gap-2">
          <button onClick={onClose} className="btn btn-ghost border">关闭</button>
          {data && !data.error && <button onClick={save} disabled={saving} className="btn btn-primary">{saving ? '保存中...' : '✓ 保存地址'}</button>}
        </div>
      </div>
    </div>
  );
}

const MO_COUNTRIES = Object.keys(COUNTRY_CURRENCY);

// 推送前确认。已推送过（有供应商订单号）的订单再次推送会在供应商新建订单，需重点提示避免重复采购
function confirmPush(o) {
  const tip = '（按当前买家地址推送，如需订正地址请先在「详情」中保存）';
  if (!o.dropxl_order_id) return confirm(`把订单 ${o.order_no} 重新推送到供应商创建？\n${tip}`);
  return confirm(`⚠️ 订单 ${o.order_no} 已推送过供应商（供应商订单号：${o.dropxl_order_id}）。\n再次推送会在供应商新建一个订单，可能导致重复采购，请确认原订单已在供应商后台取消或确实需要重推。\n成功后本地记录的供应商订单号会更新为新单号。\n${tip}\n\n确定再次推送？`);
}

function MoField({ label, children }) {
  return <div><label className="text-xs text-gray-500 block mb-0.5">{label}</label>{children}</div>;
}

// 点击就地编辑跟踪号（BOSS/管理员）。留空保存即清除跟踪号。
// 点击编辑的文本单元格：默认编辑跟踪号（多个逗号分隔、分行显示），field="shipping_carrier" 时编辑承运人
function TrackingCell({ order, onSave, field = 'tracking_no', placeholder = '多个用逗号分隔' }) {
  const [editing, setEditing] = useState(false);
  const cur = order[field] || '';
  const [v, setV] = useState(cur);
  useEffect(() => { setV(cur); }, [cur]);
  if (editing) {
    return (
      <input
        autoFocus
        className="border border-blue-400 rounded px-1 py-0.5 text-xs w-32 focus:outline-none"
        value={v}
        placeholder={placeholder}
        onChange={e => setV(e.target.value)}
        onBlur={async () => { if (v !== cur) await onSave(v); setEditing(false); }}
        onKeyDown={async e => {
          if (e.key === 'Enter') { if (v !== cur) await onSave(v); setEditing(false); }
          else if (e.key === 'Escape') { setV(cur); setEditing(false); }
        }}
      />
    );
  }
  return (
    <button type="button" onClick={() => setEditing(true)} title={field === 'tracking_no' ? '点击填写/修改跟踪号' : '点击填写/修改承运人'} className="text-left hover:bg-blue-50 rounded px-1 w-full">
      {cur
        ? cur.split(',').map((t, i) => <div key={i} className="whitespace-nowrap">{t.trim()}</div>)
        : <span className="text-blue-500">＋填写</span>}
    </button>
  );
}

// 点击切换为下拉，手动调整订单状态（BOSS/管理员）。
function StatusCell({ order, onSave }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <select
        autoFocus
        className="border border-blue-400 rounded px-1 py-0.5 text-xs focus:outline-none"
        value={order.status}
        onChange={async e => { if (e.target.value !== order.status) await onSave(e.target.value); setEditing(false); }}
        onBlur={() => setEditing(false)}
      >
        {Object.entries(statusLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </select>
    );
  }
  return (
    <button type="button" onClick={() => setEditing(true)} title="点击调整状态" className={`badge cursor-pointer ${statusColor[order.status] || 'bg-gray-100'}`}>
      {statusLabel[order.status] || order.status} ▾
    </button>
  );
}

// 手工新增订单（欧洲等未对接 API 的国家）。真实成本/加价%/PayPal汇率仅店主侧记录，
// 分销商 /api/orders 列白名单不返回这些字段，分销商绝对看不到。
function ManualOrderModal({ onClose, onDone }) {
  const [users, setUsers] = useState([]);
  const [uq, setUq] = useState('');
  const [f, setF] = useState({
    user_id: '', order_no: '', country: '德国', shop_name: '',
    amazon_amount: '', real_amount_usd: '', markup_pct: '', exchange_rate: '',
    paypal_rate: '', tracking_no: '', status: 'pending_shipment', pay_currency: 'CNY',
  });
  const [items, setItems] = useState([]);
  const [saving, setSaving] = useState(false);
  // include_admins=1：归属人也可以选管理员账号（管理员余额允许透支）
  useEffect(() => { api.get('/admin/users', { params: { include_admins: 1 } }).then(r => setUsers(r.data || [])); }, []);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const realUsd = Number(f.real_amount_usd) || 0;
  const markup = Number(f.markup_pct) || 0;
  const displayUsd = realUsd * (1 + markup / 100);
  // 手工单的真实成本/采购价都按所选国家的站点币种录入，不是固定美元
  const moCur = COUNTRY_CURRENCY[f.country] || 'USD';
  const moSym = amazonSym(f.country);
  const filtered = users.filter(u => {
    const k = uq.trim().toLowerCase();
    if (!k) return true;
    return (u.username || '').toLowerCase().includes(k) || (u.display_name || '').toLowerCase().includes(k);
  });
  const addItem = () => setItems(p => [...p, { sku: '', product_name: '', quantity: 1, unit_price: '' }]);
  const setItem = (i, k, v) => setItems(p => p.map((it, idx) => idx === i ? { ...it, [k]: v } : it));
  const rmItem = (i) => setItems(p => p.filter((_, idx) => idx !== i));

  const submit = async () => {
    if (!f.user_id) return alert('请选择分销商');
    if (!f.order_no.trim()) return alert('请填写订单号');
    if (f.real_amount_usd === '' || !(realUsd >= 0)) return alert('请填写真实采购成本(原币)');
    if (f.markup_pct === '') return alert('请填写加价%');
    setSaving(true);
    try {
      await api.post('/admin/orders/manual', {
        user_id: Number(f.user_id),
        order_no: f.order_no.trim(),
        country: f.country,
        shop_name: f.shop_name || null,
        amazon_amount: Number(f.amazon_amount) || 0,
        real_amount_usd: realUsd,
        markup_pct: markup,
        exchange_rate: f.exchange_rate === '' ? undefined : Number(f.exchange_rate),
        paypal_rate: f.paypal_rate === '' ? null : Number(f.paypal_rate),
        tracking_no: f.tracking_no || null,
        status: f.status,
        pay_currency: payCurrencies(f.country).includes(f.pay_currency) ? f.pay_currency : 'CNY',
        items: items.filter(it => it.sku.trim()).map(it => ({
          sku: it.sku.trim(), product_name: it.product_name,
          quantity: Number(it.quantity) || 1, unit_price: Number(it.unit_price) || 0,
        })),
      });
      onDone();
    } catch (e) { alert(e.response?.data?.error || '新增失败'); }
    finally { setSaving(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl flex flex-col" style={{ maxHeight: '90vh' }}>
        <div className="flex justify-between items-center p-4 border-b">
          <div className="font-bold">➕ 手工新增订单<span className="text-xs text-gray-500 font-normal ml-2">用于欧洲等未对接 API、在其他系统采购的订单</span></div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-2xl leading-none">×</button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          <div>
            <label className="text-xs text-gray-500 block mb-0.5">归属分销商 / 管理员 *</label>
            <input className="field w-full mb-1" placeholder="搜索用户名 / 姓名" value={uq} onChange={e => setUq(e.target.value)} />
            <div className="border rounded max-h-32 overflow-y-auto">
              {filtered.map(u => (
                <label key={u.id} className={`flex items-center gap-2 px-2 py-1 cursor-pointer hover:bg-blue-50 ${Number(f.user_id) === u.id ? 'bg-blue-100' : ''}`}>
                  <input type="radio" name="mo-user" checked={Number(f.user_id) === u.id} onChange={() => set('user_id', String(u.id))} />
                  <span className="text-sm">{u.display_name || u.username} <span className="text-gray-400 text-xs">@{u.username}</span>{u.is_admin ? <span className="badge bg-purple-100 text-purple-700 text-xs ml-1">管理员</span> : null}</span>
                </label>
              ))}
              {filtered.length === 0 && <div className="text-xs text-gray-400 p-2">无匹配用户</div>}
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <MoField label="订单号(亚马逊) *"><input className="field w-full" value={f.order_no} onChange={e => set('order_no', e.target.value)} /></MoField>
            <MoField label="国家 *">
              <select className="field w-full" value={f.country} onChange={e => set('country', e.target.value)}>
                {MO_COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </MoField>
            <MoField label="店铺"><input className="field w-full" value={f.shop_name} onChange={e => set('shop_name', e.target.value)} /></MoField>
            <MoField label="状态">
              <select className="field w-full" value={f.status} onChange={e => set('status', e.target.value)}>
                {Object.entries(statusLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </MoField>
            <MoField label={`亚马逊金额(${moCur})`}><input type="number" step="0.01" className="field w-full" value={f.amazon_amount} onChange={e => set('amazon_amount', e.target.value)} /></MoField>
            <MoField label="跟踪号"><input className="field w-full" value={f.tracking_no} onChange={e => set('tracking_no', e.target.value)} placeholder="多个用逗号分隔" /></MoField>
          </div>
          <div className="bg-red-50 border border-red-200 rounded p-3">
            <div className="text-xs text-red-600 mb-2">⚠️ 以下成本/利润信息分销商绝对看不到：</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <MoField label={`真实采购成本(${moCur}) *`}><input type="number" step="0.01" className="field w-full" value={f.real_amount_usd} onChange={e => set('real_amount_usd', e.target.value)} /></MoField>
              <MoField label="加价% *"><input type="number" step="0.01" className="field w-full" value={f.markup_pct} onChange={e => set('markup_pct', e.target.value)} /></MoField>
              <MoField label="采购汇率"><input type="number" step="0.0001" className="field w-full" value={f.exchange_rate} onChange={e => set('exchange_rate', e.target.value)} placeholder="留空=当前国家汇率" /></MoField>
              <MoField label="PayPal汇率"><input type="number" step="0.00001" className="field w-full" value={f.paypal_rate} onChange={e => set('paypal_rate', e.target.value)} placeholder="可选" /></MoField>
            </div>
            <div className="text-sm mt-2 text-gray-700">
              分销商采购价({moCur}) = <b className="text-green-700">{moSym}{displayUsd.toFixed(2)}</b>
              <span className="text-xs text-gray-500 ml-1">(= 真实 ×(1+加价%)；人民币付款时按采购汇率折成¥扣款，外币付款按此原币金额扣款)</span>
            </div>
            <div className="mt-2">
              <PayCurrencyRadios country={f.country} value={payCurrencies(f.country).includes(f.pay_currency) ? f.pay_currency : 'CNY'} onChange={c => set('pay_currency', c)} />
            </div>
          </div>
          <div>
            <div className="flex items-center justify-between">
              <label className="text-xs text-gray-500">商品明细（可选）</label>
              <button type="button" onClick={addItem} className="text-xs text-brand hover:underline">+ 添加商品行</button>
            </div>
            {items.map((it, i) => (
              <div key={i} className="flex gap-1 mt-1">
                <input className="field flex-1" placeholder="SKU" value={it.sku} onChange={e => setItem(i, 'sku', e.target.value)} />
                <input className="field flex-1" placeholder="名称" value={it.product_name} onChange={e => setItem(i, 'product_name', e.target.value)} />
                <input type="number" className="field w-16" placeholder="数量" value={it.quantity} onChange={e => setItem(i, 'quantity', e.target.value)} />
                <input type="number" className="field w-20" placeholder="单价" value={it.unit_price} onChange={e => setItem(i, 'unit_price', e.target.value)} />
                <button type="button" onClick={() => rmItem(i)} className="text-red-500 px-1">×</button>
              </div>
            ))}
          </div>
        </div>
        <div className="border-t p-3 flex justify-end gap-2">
          <button onClick={onClose} className="btn btn-ghost border">取消</button>
          <button onClick={submit} disabled={saving} className="btn btn-primary">{saving ? '保存中...' : '✓ 新增并扣款'}</button>
        </div>
      </div>
    </div>
  );
}

function AssignOrderModal({ order, onClose, onDone }) {
  const [users, setUsers] = useState([]);
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState(order.user_id || null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.get('/admin/users', { params: { include_admins: 1 } }).then(r => setUsers(r.data || []));
  }, []);

  const filtered = users.filter(u => {
    if (!q.trim()) return true;
    const k = q.trim().toLowerCase();
    return (u.username || '').toLowerCase().includes(k)
        || (u.display_name || '').toLowerCase().includes(k)
        || (u.email || '').toLowerCase().includes(k);
  });

  const save = async () => {
    if (!selected) return alert('请先选一个用户');
    if (selected === order.user_id) return alert('该订单当前已经属于这个用户，无需改动');
    if (!confirm(`确认把订单 ${order.order_no} 的归属改为该用户？\n改完后会出现在该用户的订单管理列表里。`)) return;
    setSaving(true);
    try {
      await api.put(`/admin/orders/${order.id}/assign`, { user_id: selected });
      onDone();
    } catch (e) {
      alert(e.response?.data?.error || '分配失败');
    } finally { setSaving(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg flex flex-col" style={{ maxHeight: '85vh' }}>
        <div className="flex justify-between items-center p-4 border-b">
          <div>
            <div className="font-bold">👤 分配订单归属用户</div>
            <div className="text-xs text-gray-500 mt-1">
              订单号 <span className="font-mono">{order.order_no}</span> · 当前归属：
              <b>{order.display_name || order.username || `#${order.user_id}`}</b>
            </div>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-2xl leading-none">×</button>
        </div>

        <div className="p-4 border-b">
          <input
            className="field w-full"
            placeholder="搜索用户名 / 显示名 / 邮箱"
            value={q}
            onChange={e => setQ(e.target.value)}
            autoFocus
          />
        </div>

        <div className="flex-1 overflow-y-auto p-2">
          {filtered.length === 0 && <div className="text-center text-gray-400 py-8 text-sm">没有匹配的用户</div>}
          {filtered.map(u => (
            <label
              key={u.id}
              className={`flex items-center gap-3 px-3 py-2 rounded cursor-pointer hover:bg-blue-50 ${selected === u.id ? 'bg-blue-100' : ''}`}
            >
              <input
                type="radio"
                name="assign-user"
                checked={selected === u.id}
                onChange={() => setSelected(u.id)}
              />
              <div className="flex-1 min-w-0">
                <div className="text-sm">
                  <b>{u.display_name || u.username}</b>
                  <span className="text-gray-400 ml-2 text-xs font-mono">@{u.username}</span>
                  {u.is_admin ? <span className="badge bg-purple-100 text-purple-700 text-xs ml-2">管理员</span> : null}
                  {u.id === order.user_id && <span className="ml-2 text-xs text-blue-600">(当前归属)</span>}
                </div>
                {(u.email || u.company) && (
                  <div className="text-xs text-gray-500 truncate">{u.email}{u.company ? ' · ' + u.company : ''}</div>
                )}
              </div>
            </label>
          ))}
        </div>

        <div className="border-t p-3 flex justify-end gap-2">
          <button onClick={onClose} className="btn btn-ghost border">取消</button>
          <button onClick={save} disabled={saving || !selected} className="btn btn-primary">
            {saving ? '保存中...' : '✓ 确认分配'}
          </button>
        </div>
      </div>
    </div>
  );
}

// 确认采购弹窗（BOSS/管理员通用）：只显示加价后的采购价，不显示真实采购价/加价%，按系统已算好的金额扣款。
// 可在此通过 API 重新推送到供应商（已推送过的订单也可再次推送）。
// 非 BOSS 管理员一键确认：只选付款币种，按订单已算好的「采购(¥)」或「采购(原币)」扣款
function StaffConfirmModal({ order, onClose, onDone }) {
  const [payCur, setPayCur] = useState('CNY');
  const [busy, setBusy] = useState(false);
  const amt = payCur === 'CNY' ? Number(order.purchase_amount_cny) || 0 : Number(order.purchase_amount_usd) || 0;
  const submit = async () => {
    setBusy(true);
    try {
      const { data } = await api.post(`/admin/orders/${order.id}/confirm`, { pay_currency: payCur });
      alert(`确认成功，已从${data.currency}余额扣除 ${fmtMoney(data.currency, data.deducted)}`);
      onDone();
    } catch (e) { alert(e.response?.data?.error || '确认失败'); setBusy(false); }
  };
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl p-6 w-full max-w-md space-y-3">
        <div className="font-semibold text-lg">确认采购订单 {order.order_no}</div>
        <div className="text-sm text-gray-600">
          {order.dropxl_order_id ? '' : '确认后将推送到供应商下单（未对接 API 的国家不推送，需手动下单），'}并从 {order.display_name || order.username} 的所选余额扣款。
        </div>
        <PayCurrencyRadios country={order.country} value={payCur} onChange={setPayCur} />
        <div className="bg-yellow-50 border border-yellow-200 rounded p-3 text-sm flex justify-between">
          <span>从用户{payCur}余额扣除：</span><b className="text-red-600">{fmtMoney(payCur, amt)}</b>
        </div>
        <div className="flex justify-end gap-2">
          <button className="btn btn-ghost" onClick={onClose}>取消</button>
          <button className="btn btn-primary" disabled={busy} onClick={submit}>{busy ? '处理中…' : '✓ 确认扣款'}</button>
        </div>
      </div>
    </div>
  );
}

function ConfirmModal({ order, onClose, onDone, onPushed }) {
  const [rate, setRate] = useState(order.exchange_rate || 7.2);
  const [refund, setRefund] = useState(0);
  const [note, setNote] = useState('');
  const [payCur, setPayCur] = useState('CNY');
  const fx = payCur !== 'CNY';
  const cny = (Number(order.purchase_amount_usd) || 0) * (Number(rate) || 0);
  // 外币付款按「采购(原币)」扣对应外币余额，分销补款(¥)不适用
  const deduct = fx ? (Number(order.purchase_amount_usd) || 0) : cny - (Number(refund) || 0);
  const [pushing, setPushing] = useState(false);

  const push = async () => {
    if (!confirmPush(order)) return;
    setPushing(true);
    try {
      const { data } = await api.post(`/admin/orders/${order.id}/push-dropxl`, { force: !!order.dropxl_order_id });
      alert(`推送成功${data.dropxl_order_id ? `，供应商订单号：${data.dropxl_order_id}` : ''}`);
      onPushed({ dropxl_order_id: data.dropxl_order_id ? String(data.dropxl_order_id) : null, dropxl_push_status: 'success', dropxl_push_error: null });
    } catch (e) {
      const msg = e.response?.data?.error || '推送失败';
      alert(msg);
      onPushed({ dropxl_push_status: 'failed', dropxl_push_error: msg });
    } finally { setPushing(false); }
  };

  const submit = async () => {
    try {
      await api.post(`/admin/orders/${order.id}/confirm`, {
        exchange_rate: Number(rate),
        distributor_refund: fx ? 0 : Number(refund),
        note,
        pay_currency: payCur,
      });
      onDone();
    } catch (e) { alert(e.response?.data?.error || '操作失败'); }
  };

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl p-6 w-full max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="font-semibold text-lg mb-4">确认采购订单</div>
        <div className="bg-gray-50 rounded p-3 mb-4 text-sm space-y-1">
          <div>订单号：<span className="font-mono">{order.order_no}</span></div>
          <div>用户：{order.display_name || order.username}</div>
          <div>国家/店铺：{order.country} / {order.shop_name}</div>
          <div className="flex items-center gap-2 flex-wrap">
            <span>供应商订单 ID：<span className="font-mono">{order.dropxl_order_id || '(未创建)'}</span></span>
            <button onClick={push} disabled={pushing} className="btn btn-warning text-xs py-0.5 px-2">{pushing ? '推送中...' : '🚚 API 重新推送'}</button>
          </div>
          {order.dropxl_push_status === 'failed' && order.dropxl_push_error && <div className="text-xs text-red-500 break-all">上次推送失败：{order.dropxl_push_error}</div>}
          <div className="text-blue-700">采购价（加价后）：<b>{amazonSym(order.country)}{(order.purchase_amount_usd || 0).toFixed(2)}</b></div>
        </div>
        <label className="text-sm">汇率 *</label>
        <input className="field mb-2" type="number" step="0.01" value={rate} onChange={e => setRate(e.target.value)} />
        <label className="text-sm">付款币种</label>
        <div className="mb-2"><PayCurrencyRadios country={order.country} value={payCur} onChange={setPayCur} /></div>
        {!fx && <>
          <label className="text-sm">分销补款 (¥) - 可选</label>
          <input className="field mb-2" type="number" step="0.01" value={refund} onChange={e => setRefund(e.target.value)} placeholder="给用户的折扣/补贴" />
        </>}
        <label className="text-sm">备注</label>
        <input className="field mb-3" value={note} onChange={e => setNote(e.target.value)} />
        <div className="bg-yellow-50 border border-yellow-200 rounded p-3 mb-4 text-sm">
          {!fx && <>
            <div className="flex justify-between"><span>采购金额(¥)：</span><b>¥{cny.toFixed(2)}</b></div>
            <div className="flex justify-between"><span>分销补款(¥)：</span><b>-¥{(Number(refund) || 0).toFixed(2)}</b></div>
          </>}
          <div className="flex justify-between border-t mt-1 pt-1"><span>从用户{payCur}余额扣除：</span><b className="text-red-600">{fmtMoney(payCur, deduct)}</b></div>
        </div>
        {!order.dropxl_order_id && <div className="text-xs text-gray-500 -mt-2 mb-3">该订单尚未推送供应商：确认后先推送，推送成功才扣款；推送失败不扣款，订单保持待采购。未对接供应商 API 的国家不推送，直接确认，需导出采购模板手动下单。</div>}
        <div className="flex justify-end gap-2">
          <button className="btn btn-ghost" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={submit}>✓ 确认扣款</button>
        </div>
      </div>
    </div>
  );
}
