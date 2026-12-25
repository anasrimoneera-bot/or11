import { useEffect, useState } from 'react';
import api from '../../api';
import { fmtMoney } from '../../lib/currency';
import SkuThumbs from '../../components/SkuThumbs.jsx';

const statusLabel = { pending: '待处理', processing: '处理中', waiting_refund: '待退款', completed: '已完成', cancelled: '已取消' };
// 与分销商端 AfterSales.jsx 的状态配色保持一致
const statusColor = {
  pending: 'bg-orange-100 text-orange-700',
  processing: 'bg-cyan-100 text-cyan-700',
  waiting_refund: 'bg-yellow-100 text-yellow-700',
  completed: 'bg-green-100 text-green-700',
  cancelled: 'bg-gray-100 text-gray-700',
};
// 卡片左侧色条，用状态色快速区分列表项
const statusBorder = {
  pending: 'border-orange-400',
  processing: 'border-cyan-400',
  waiting_refund: 'border-yellow-400',
  completed: 'border-green-400',
  cancelled: 'border-gray-300',
};

// 与分销商端发起售后保持一致的原因/国家选项
const REASONS = ['无理由退货', '产品丢失', '产品损坏', '配件缺失', '其他原因', '包裹未送达', '申请取消', '无物流信息'];
const COUNTRIES = ['美国', '英国', '德国', '法国', '荷兰', '意大利', '西班牙', '波兰'];

export default function AdminAfterSales() {
  const [rows, setRows] = useState([]);
  const [shops, setShops] = useState([]);
  const [statusFilter, setStatusFilter] = useState('all');
  const [shopFilter, setShopFilter] = useState('');
  const [countryFilter, setCountryFilter] = useState('');
  const [orderNoFilter, setOrderNoFilter] = useState('');
  const [q, setQ] = useState('');
  const [detailId, setDetailId] = useState(null);
  const [showCreate, setShowCreate] = useState(false);
  const [isOwner, setIsOwner] = useState(false);

  useEffect(() => { api.get('/auth/me').then(r => setIsOwner(!!r.data?.is_owner)).catch(() => {}); }, []);

  const onDelete = async (t) => {
    if (!confirm(`确认删除工单 #${t.id}「${t.title || '(无标题)'}」？\n该操作不可恢复，沟通记录与附件记录会一并清除。`)) return;
    try {
      await api.delete(`/admin/aftersales/${t.id}`);
      load();
    } catch (e) {
      alert(e.response?.data?.error || '删除失败');
    }
  };

  const load = () => {
    const params = {};
    if (statusFilter !== 'all') params.status = statusFilter;
    if (shopFilter) params.shop_name = shopFilter;
    if (countryFilter) params.country = countryFilter;
    if (orderNoFilter.trim()) params.order_no = orderNoFilter.trim();
    if (q.trim()) params.q = q.trim();
    api.get('/admin/aftersales', { params }).then(r => {
      setRows(r.data?.rows || []);
      setShops(r.data?.shops || []);
    });
  };
  useEffect(load, [statusFilter, shopFilter, countryFilter]);
  const onSearch = () => load();
  const onReset = () => { setShopFilter(''); setCountryFilter(''); setOrderNoFilter(''); setQ(''); setStatusFilter('all'); };

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <h1 className="text-2xl font-bold">🔧 售后工单管理</h1>
        <button onClick={() => setShowCreate(true)} className="btn btn-primary" title="代分销商提交新的售后工单">+ 发起售后</button>
      </div>

      <div className="flex gap-2 flex-wrap">
        {['all', 'pending', 'processing', 'waiting_refund', 'completed', 'cancelled'].map(s => (
          <button key={s} onClick={() => setStatusFilter(s)} className={`px-3 py-1 rounded-md text-sm border ${statusFilter === s ? 'bg-brand border-brand text-white shadow-button' : 'bg-white'}`}>
            {s === 'all' ? '全部' : statusLabel[s]}
          </button>
        ))}
      </div>

      <div className="bg-white rounded-lg shadow p-3 flex flex-wrap items-end gap-3">
        <div className="flex-1 min-w-[160px]">
          <label className="text-xs text-gray-500 block">店铺</label>
          <select className="field" value={shopFilter} onChange={e => setShopFilter(e.target.value)}>
            <option value="">全部店铺</option>
            {shops.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div className="flex-1 min-w-[120px]">
          <label className="text-xs text-gray-500 block">国家</label>
          <select className="field" value={countryFilter} onChange={e => setCountryFilter(e.target.value)}>
            <option value="">全部国家</option>
            {COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div className="flex-1 min-w-[160px]">
          <label className="text-xs text-gray-500 block">订单编号</label>
          <input className="field" value={orderNoFilter} onChange={e => setOrderNoFilter(e.target.value)} placeholder="模糊匹配，如 114-7871" onKeyDown={e => e.key === 'Enter' && onSearch()} />
        </div>
        <div className="flex-1 min-w-[200px]">
          <label className="text-xs text-gray-500 block">关键词</label>
          <input className="field" value={q} onChange={e => setQ(e.target.value)} placeholder="标题/用户名/订单号/店铺/供应商ID" onKeyDown={e => e.key === 'Enter' && onSearch()} />
        </div>
        <div className="flex gap-2">
          <button onClick={onSearch} className="btn btn-primary">🔍 搜索</button>
          <button onClick={onReset} className="btn btn-ghost border">重置</button>
        </div>
      </div>

      <div className="space-y-3">
        {rows.map(t => (
          <div key={t.id} className={`bg-white rounded-lg shadow p-4 border-l-4 ${statusBorder[t.status] || 'border-blue-400'}`}>
            <div className="flex flex-col sm:flex-row gap-3 sm:justify-between">
              <div className="flex-1 min-w-0 flex gap-3">
                <SkuThumbs order={t} size="w-16 h-16" max={3} />
                <div className="flex-1 min-w-0">
                  <div className="font-semibold flex flex-wrap items-center gap-2">
                    <span>#{t.id} {t.title}</span>
                    <span className="badge bg-yellow-100 text-yellow-700">{t.priority}</span>
                    <span className={`badge ${statusColor[t.status] || 'bg-gray-100'}`}>{statusLabel[t.status]}</span>
                    {!!t.admin_unread && <span className="badge bg-red-500 text-white animate-pulse">🔔 新消息</span>}
                    {t.supplier_pending > 0 && <span className="badge bg-purple-600 text-white">📨 供应商回信待审核 {t.supplier_pending}</span>}
                  </div>
                  <div className="text-sm text-gray-600 mt-1">
                    用户: <b>{t.display_name || t.username}</b> &nbsp;
                    店铺: <b>{t.shop_name || '-'}</b> &nbsp;
                    订单: <span className="font-mono">{t.order_no}</span> &nbsp;
                    国家: {t.country || '-'} &nbsp;
                    供应商ID: <span className="font-mono">{t.supplier_id ? `Order #${t.supplier_id}` : '-'}</span>
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5">下单时间: {t.order_created_at || '-'}</div>
                  <div className="text-sm text-gray-700 mt-1 line-clamp-2">{t.description}</div>
                  {t.admin_note && (
                    <div className="text-sm mt-1 bg-blue-50 border border-blue-100 rounded px-2 py-1 whitespace-pre-wrap line-clamp-3">
                      <span className="text-blue-700 font-medium">管理员备注：</span>{t.admin_note}
                    </div>
                  )}
                  <div className="text-xs text-gray-400 mt-1">工单创建: {t.created_at}</div>
                </div>
              </div>
              <div className="flex sm:flex-col gap-2 sm:self-start shrink-0">
                <button onClick={() => setDetailId(t.id)} className="btn btn-primary text-sm">处理工单</button>
                {isOwner && (
                  <button onClick={() => onDelete(t)} className="text-xs text-red-600 border border-red-200 rounded px-2 py-1 hover:bg-red-50">🗑️ 删除</button>
                )}
              </div>
            </div>
          </div>
        ))}
        {rows.length === 0 && <div className="text-center text-gray-400 py-8 bg-white rounded-xl">暂无工单</div>}
      </div>

      {showCreate && <CreateTicket onClose={() => setShowCreate(false)} onCreated={() => { setShowCreate(false); load(); }} />}
      {/* 关闭时刷新列表：打开详情会清掉该工单的「新消息」提示 */}
      {detailId && <Detail id={detailId} onClose={() => { setDetailId(null); load(); }} onChanged={load} />}
    </div>
  );
}

// 管理员/BOSS 代分销商提交售后工单（客服代提、历史订单补录）
function CreateTicket({ onClose, onCreated }) {
  const [users, setUsers] = useState([]);
  const [f, setF] = useState({ user_id: '', order_no: '', country: '', reason: '', description: '' });
  const [files, setFiles] = useState([]);
  const [saving, setSaving] = useState(false);
  // include_admins=1：管理员/BOSS 名下也可能有订单，需要能给他们建工单
  useEffect(() => { api.get('/admin/users', { params: { include_admins: 1 } }).then(r => setUsers(r.data || [])); }, []);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));

  const submit = async () => {
    if (!f.order_no.trim()) return alert('请填写订单号');
    if (!f.reason) return alert('请选择售后原因');
    if (!f.description.trim()) return alert('请填写备注说明');
    setSaving(true);
    try {
      const fd = new FormData();
      fd.append('user_id', f.user_id);
      fd.append('order_no', f.order_no.trim());
      fd.append('country', f.country);
      fd.append('reason', f.reason);
      fd.append('description', f.description);
      for (const file of files) fd.append('files', file);
      const { data } = await api.post('/admin/aftersales', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      if (data.reassigned) alert(`该订单在系统里属于「${data.assigned_to}」，工单已归属该用户`);
      onCreated();
    } catch (e) {
      alert(e.response?.data?.error || '提交失败');
    } finally { setSaving(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-xl flex flex-col" style={{ maxHeight: '90vh' }}>
        <div className="flex justify-between items-center p-4 border-b">
          <div className="font-bold">+ 发起售后<span className="text-xs text-gray-500 font-normal ml-2">代分销商提交工单</span></div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-2xl leading-none">×</button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          <div>
            <label className="text-xs text-gray-500 block mb-0.5">归属用户（订单在系统里时自动归属下单用户，只有历史单才需要选）</label>
            <select className="field w-full" value={f.user_id} onChange={e => set('user_id', e.target.value)}>
              <option value="">自动（按系统内订单）</option>
              {users.map(u => (
                <option key={u.id} value={u.id}>{u.display_name || u.username}（{u.username}）{u.is_admin ? ' - 管理员' : ''}</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-500 block mb-0.5">订单号 *</label>
              <input className="field w-full" placeholder="如 114-9833198-4400216" value={f.order_no} onChange={e => set('order_no', e.target.value)} />
            </div>
            <div>
              <label className="text-xs text-gray-500 block mb-0.5">国家</label>
              <select className="field w-full" value={f.country} onChange={e => set('country', e.target.value)}>
                <option value="">自动（按系统内订单；系统里没有该订单时必须手选）</option>
                {COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
          </div>
          <div>
            <label className="text-xs text-gray-500 block mb-0.5">售后原因 *</label>
            <select className="field w-full" value={f.reason} onChange={e => set('reason', e.target.value)}>
              <option value="">请选择原因</option>
              {REASONS.map(r => <option key={r} value={r}>{r}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs text-gray-500 block mb-0.5">备注说明 *</label>
            <textarea className="field w-full" rows="4" placeholder="请描述问题、与分销商/供应商的沟通情况..." value={f.description} onChange={e => set('description', e.target.value)} />
          </div>
          <div>
            <label className="text-xs text-gray-500 block mb-0.5">附件（可选）</label>
            <input type="file" multiple accept="image/*,application/pdf" className="text-sm"
              onChange={e => { const picked = Array.from(e.target.files || []); setFiles(prev => [...prev, ...picked]); e.target.value = ''; }} />
            {files.length > 0 && (
              <div className="flex flex-wrap gap-2 mt-2">
                {files.map((file, i) => (
                  <span key={i} className="text-xs border rounded px-2 py-1 flex items-center gap-1">
                    📎 {file.name}
                    <button className="text-red-500" onClick={() => setFiles(files.filter((_, j) => j !== i))}>✕</button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="flex justify-end gap-2 p-4 border-t">
          <button onClick={onClose} className="btn btn-ghost border">取消</button>
          <button disabled={saving} onClick={submit} className="btn btn-primary">{saving ? '提交中...' : '✓ 提交工单'}</button>
        </div>
      </div>
    </div>
  );
}

function Detail({ id, onClose, onChanged }) {
  const [t, setT] = useState(null);
  const [reply, setReply] = useState('');
  const [replyFiles, setReplyFiles] = useState([]);
  const [status, setStatus] = useState('');
  const [adminNote, setAdminNote] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  const [savedTip, setSavedTip] = useState('');

  const load = () => {
    api.get(`/admin/aftersales/${id}`).then(r => {
      setT(r.data); setStatus(r.data.status); setAdminNote(r.data.admin_note || '');
    });
  };
  useEffect(load, [id]);

  // 附件直链无法带 Authorization 头，先换票据再打开。先同步开空白标签页避免被拦截弹窗。
  const openAttachment = async (attId) => {
    const w = window.open('', '_blank');
    try {
      const { data } = await api.post(`/aftersales/attachments/${attId}/ticket`);
      const url = `/api/aftersales/attachments/${attId}?ticket=${encodeURIComponent(data.ticket)}`;
      if (w) w.location = url; else window.location = url;
    } catch (e) {
      if (w) w.close();
      alert(e.response?.data?.error || '附件打开失败');
    }
  };

  if (!t) return null;

  const updateStatus = async () => {
    try {
      await api.put(`/admin/aftersales/${id}`, { status, admin_note: adminNote });
      onChanged(); load();
      setSavedTip('✓ 已更新');
      setTimeout(() => setSavedTip(''), 2000);
    } catch (e) {
      alert(e.response?.data?.error || '更新失败');
    }
  };
  const sendReply = async () => {
    if (!reply.trim() && replyFiles.length === 0) return;
    try {
      const fd = new FormData();
      fd.append('content', reply);
      for (const f of replyFiles) fd.append('files', f);
      await api.post(`/admin/aftersales/${id}/reply`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      setReply(''); setReplyFiles([]); load();
    } catch (e) {
      alert(e.response?.data?.error || '发送失败');
    }
  };
  const recall = async (m) => {
    if (!confirm('确认撤回这条消息？撤回后内容和附件将不再显示。')) return;
    try {
      await api.post(`/admin/aftersales/${id}/messages/${m.id}/recall`);
      load();
    } catch (e) {
      alert(e.response?.data?.error || '撤回失败');
    }
  };
  const doRefund = async () => {
    const amt = Number(refundAmount);
    if (!amt || amt <= 0) return alert('请输入退款金额');
    if (!confirm(`确认给用户 ${t.username} 退款 ${fmtMoney(t.pay_currency, amt)}（退回其 ${t.pay_currency} 余额）?`)) return;
    await api.post(`/admin/aftersales/${id}/refund`, { amount: amt, description: `售后退款 - 工单#${id}` });
    onChanged(); load();
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 overflow-y-auto p-4">
      <div className="max-w-4xl mx-auto bg-white rounded-xl my-4">
        <div className="flex justify-between p-4 border-b">
          <div className="font-bold">售后工单 #{id}</div>
          <button onClick={onClose} className="text-gray-400 text-xl">×</button>
        </div>
        <div className="p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-3 gap-4 lg:gap-6">
          <div className="lg:col-span-2 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
              <Field label="订单号" value={t.order_no} />
              <CountryField t={t} reload={load} onChanged={onChanged} />
              <Field label="原因" value={t.reason} />
              <Field label="用户" value={`${t.display_name || ''} (${t.username})`} />
              <Field label="供应商ID" value={t.supplier_id ? `Order #${t.supplier_id}` : ''} />
            </div>
            <SupplierMailPanel t={t} reload={load} onChanged={onChanged} />
            <div>
              <div className="text-sm font-medium">详细说明</div>
              <div className="bg-gray-50 p-3 rounded mt-1 whitespace-pre-wrap text-sm">{t.description}</div>
            </div>
            {t.attachments?.filter(a => !a.message_id).length > 0 && (
              <div>
                <div className="text-sm font-medium mb-2">附件 ({t.attachments.filter(a => !a.message_id).length})</div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {t.attachments.filter(a => !a.message_id).map(a => (
                    <button key={a.id} type="button" onClick={() => openAttachment(a.id)} className="border rounded p-2 text-xs hover:bg-gray-50 truncate text-left">
                      📎 {a.original_name}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div>
              <div className="text-sm font-medium mb-2">沟通记录</div>
              <div className="space-y-2 max-h-60 overflow-y-auto">
                {t.messages?.map(m => (
                  <div key={m.id} className={`p-2 rounded text-sm ${m.is_admin ? 'bg-blue-50 ml-8' : 'bg-gray-50 mr-8'}`}>
                    <div className="text-xs text-gray-500 flex items-center justify-between gap-2">
                      <span>{m.is_admin ? '👨‍💼 管理员' : '👤 用户'} {m.author} · {m.created_at}</span>
                      {m.mine && !m.recalled && <button type="button" onClick={() => recall(m)} className="text-gray-400 hover:text-red-500 shrink-0">↩ 撤回</button>}
                    </div>
                    {m.recalled ? <div className="mt-1 text-gray-400 italic">该消息已撤回</div>
                      : m.content && <div className="mt-1 whitespace-pre-wrap">{m.content}</div>}
                    {t.attachments?.filter(a => a.message_id === m.id).map(a => (
                      <button key={a.id} type="button" onClick={() => openAttachment(a.id)} className="mt-1 mr-1 inline-block border rounded px-2 py-1 text-xs bg-white hover:bg-gray-50">
                        📎 {a.original_name}
                      </button>
                    ))}
                  </div>
                ))}
                {(!t.messages || t.messages.length === 0) && <div className="text-gray-400 text-sm">暂无沟通记录</div>}
              </div>
              <div className="flex gap-2 mt-2">
                <input className="field" value={reply} onChange={e => setReply(e.target.value)} placeholder="回复用户..." />
                <label className="btn btn-ghost border cursor-pointer" title="添加附件">📎
                  <input type="file" multiple accept="image/*,application/pdf" className="hidden"
                    onChange={e => { const picked = Array.from(e.target.files || []); setReplyFiles(prev => [...prev, ...picked]); e.target.value = ''; }} />
                </label>
                <button className="btn btn-primary" onClick={sendReply}>发送</button>
              </div>
              {replyFiles.length > 0 && (
                <div className="flex flex-wrap gap-2 mt-2">
                  {replyFiles.map((f, i) => (
                    <span key={i} className="text-xs border rounded px-2 py-1 flex items-center gap-1">
                      📎 {f.name}
                      <button className="text-red-500" onClick={() => setReplyFiles(replyFiles.filter((_, j) => j !== i))}>✕</button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="space-y-3">
            <div className="bg-blue-50 rounded p-4 space-y-3">
              <div className="font-medium">⚙️ 工单处理</div>
              <div>
                <label className="text-sm">状态 <span className={`badge ml-1 ${statusColor[status] || 'bg-gray-100'}`}>{statusLabel[status]}</span></label>
                <select className="field" value={status} onChange={e => setStatus(e.target.value)}>
                  <option value="pending">待处理</option>
                  <option value="processing">处理中</option>
                  <option value="waiting_refund">待退款</option>
                  <option value="completed">已完成</option>
                  <option value="cancelled">已取消</option>
                </select>
              </div>
              <div>
                <label className="text-sm">管理员备注</label>
                <textarea className="field" rows="3" value={adminNote} onChange={e => setAdminNote(e.target.value)} placeholder="与供应商沟通进度..." />
              </div>
              <button className="btn btn-primary w-full" onClick={updateStatus}>更新状态</button>
              {savedTip && <div className="text-center text-sm text-green-600">{savedTip}</div>}
            </div>

            <div className="bg-orange-50 rounded p-4 space-y-3">
              <div className="font-medium text-orange-700">💰 退款给用户</div>
              <input className="field" type="number" step="0.01" placeholder={`退款金额(${t.pay_currency || 'CNY'}，按订单付款币种原路退回)`} value={refundAmount} onChange={e => setRefundAmount(e.target.value)} />
              <button className="btn btn-primary w-full justify-center" onClick={doRefund}>退款到用户余额</button>
              {Number(t.refund_amount) > 0 && <div className="text-xs text-green-700">已退款: {fmtMoney(t.refund_currency || 'CNY', t.refund_amount)}</div>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// 工单国家：可补填 / 改正（旧工单可能没国家，没国家就发不了供应商售后邮件）
function CountryField({ t, reload, onChanged }) {
  const save = async (c) => {
    if (!c || c === t.country) return;
    try { await api.put(`/admin/aftersales/${t.id}`, { country: c }); reload(); onChanged?.(); }
    catch (e) { alert(e.response?.data?.error || '保存失败'); }
  };
  return (
    <div>
      <div className="text-xs text-gray-500">国家{!t.country && <span className="text-red-500 ml-1">未填写，请选择</span>}</div>
      <select className={`field py-0.5 ${t.country ? '' : 'border-red-400'}`} value={t.country || ''} onChange={e => save(e.target.value)}>
        <option value="">-</option>
        {COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
      </select>
    </div>
  );
}

function Field({ label, value }) {
  return <div><div className="text-xs text-gray-500">{label}</div><div>{value || '-'}</div></div>;
}

// 供应商售后邮件：一键发给该国家供应商售后邮箱 + 供应商回信（待审核 → 通过后才转给分销商）
// 供应商邮箱地址前端永远拿不到（后端不返回），这里只显示发送/回信内容
function SupplierMailPanel({ t, reload, onChanged }) {
  const [compose, setCompose] = useState(null); // 预览数据
  const [sending, setSending] = useState(false);
  const [fetching, setFetching] = useState(false);
  const mails = t.supplier_mails || [];

  const openFile = async (fid) => {
    const w = window.open('', '_blank');
    try {
      const { data } = await api.post(`/aftersales/supplier-files/${fid}/ticket`);
      const url = `/api/aftersales/supplier-files/${fid}?ticket=${encodeURIComponent(data.ticket)}`;
      if (w) w.location = url; else window.location = url;
    } catch (e) {
      if (w) w.close();
      alert(e.response?.data?.error || '附件打开失败');
    }
  };

  const openCompose = async () => {
    try {
      const { data } = await api.get(`/admin/aftersales/${t.id}/supplier-mail/preview`);
      setCompose({ ...data, picked: data.attachments.map(a => a.id) });
    } catch (e) { alert(e.response?.data?.error || '打开失败'); }
  };
  // 供应商ID 改了以后重新生成默认正文（主题以发送时服务端为准）
  const regen = (sid) => {
    const tag = `Order #${sid}`;
    setCompose(c => ({
      ...c, supplier_order_id: sid,
      subject: sid ? (c.reply_to ? c.subject : `After-sales request - ${tag} [Ref AS${t.id}]`) : '',
      body: c.body ? c.body.replace(/Order #[^\s"]*/g, tag) : c.body,
    }));
  };
  const send = async () => {
    if (!compose.supplier_order_id?.trim()) return alert('请填写供应商ID（供应商靠 Order #供应商ID 识别订单）');
    if (!confirm(`确认把这封售后邮件发给「${compose.country}」供应商售后邮箱？`)) return;
    setSending(true);
    try {
      const { data } = await api.post(`/admin/aftersales/${t.id}/supplier-mail`, {
        body: compose.body, attachment_ids: compose.picked, supplier_order_id: compose.supplier_order_id.trim(),
      });
      alert(`✓ 已${data.replied ? '回复供应商最新来信' : '发送'}（Order #${data.supplier_order_id}，附件 ${data.attachments} 个）`);
      setCompose(null); reload(); onChanged();
    } catch (e) { alert(e.response?.data?.error || '发送失败'); }
    finally { setSending(false); }
  };
  const fetchNow = async () => {
    setFetching(true);
    try {
      const { data } = await api.post('/admin/aftersales/supplier-mail/fetch');
      if (!data.ok) alert(data.error || '收取失败');
      else alert(`收取完成：新回信 ${data.matched || 0} 封${data.unmatched ? `，${data.unmatched} 封供应商邮件对不上工单` : ''}`);
      reload(); onChanged();
    } catch (e) { alert(e.response?.data?.error || '收取失败'); }
    finally { setFetching(false); }
  };

  return (
    <div className="border border-purple-200 rounded p-3 bg-purple-50/40">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="text-sm font-medium text-purple-800">📧 供应商售后邮件</div>
        <div className="flex gap-2">
          <button className="btn btn-ghost border text-xs" disabled={fetching} onClick={fetchNow}>{fetching ? '收取中...' : '🔄 收取回信'}</button>
          <button className="btn btn-primary text-xs" onClick={openCompose}>📤 一键发给供应商</button>
        </div>
      </div>
      <div className="space-y-2 max-h-72 overflow-y-auto">
        {mails.map(m => <SupplierMail key={m.id} m={m} openFile={openFile} reload={reload} onChanged={onChanged} />)}
        {mails.length === 0 && <div className="text-xs text-gray-400">还没有和供应商的邮件往来</div>}
      </div>

      {compose && (
        <div className="fixed inset-0 bg-black/40 z-[60] flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl flex flex-col" style={{ maxHeight: '90vh' }}>
            <div className="flex justify-between items-center p-4 border-b">
              <div className="font-bold">📤 发给「{compose.country || '-'}」供应商售后邮箱</div>
              <button onClick={() => setCompose(null)} className="text-gray-400 text-2xl leading-none">×</button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-3 text-sm">
              {compose.problems?.length > 0 && (
                <div className="bg-red-50 border border-red-200 text-red-700 rounded p-2 text-xs">{compose.problems.map((p, i) => <div key={i}>⚠️ {p}</div>)}</div>
              )}
              <div>
                <label className="text-xs text-gray-500 block mb-0.5">供应商ID *（邮件里写成 Order #供应商ID）</label>
                <input className="field w-full font-mono" value={compose.supplier_order_id || ''} onChange={e => regen(e.target.value.trim())} placeholder="订单没有供应商ID时手动填写" />
              </div>
              <div className={`text-xs rounded p-2 ${compose.reply_to ? 'bg-green-50 text-green-700 border border-green-200' : 'bg-gray-50 text-gray-600'}`}>
                {compose.reply_to
                  ? `↩ 将回复供应商最新来信（${compose.reply_to.created_at}），和它在同一个邮件线程里`
                  : '供应商还没回过信，将发一封新邮件'}
              </div>
              <div>
                <label className="text-xs text-gray-500 block mb-0.5">主题</label>
                <div className="field w-full bg-gray-50 font-mono text-xs">{compose.subject || '-'}</div>
              </div>
              <div>
                <label className="text-xs text-gray-500 block mb-0.5">正文（可修改；分销商写的说明如果是中文，建议翻译成英文）</label>
                <textarea className="field w-full font-mono text-xs" rows="12" placeholder="留空 = 用默认英文模板（填好供应商ID后发送）" value={compose.body} onChange={e => setCompose(c => ({ ...c, body: e.target.value }))} />
              </div>
              <div>
                <label className="text-xs text-gray-500 block mb-1">附件（分销商提供的文件，默认全选）</label>
                {compose.attachments.length === 0 && <div className="text-xs text-gray-400">没有附件</div>}
                {compose.attachments.map(a => (
                  <label key={a.id} className="flex items-center gap-2 text-xs py-0.5">
                    <input type="checkbox" checked={compose.picked.includes(a.id)}
                      onChange={e => setCompose(c => ({ ...c, picked: e.target.checked ? [...c.picked, a.id] : c.picked.filter(x => x !== a.id) }))} />
                    📎 {a.original_name} <span className="text-gray-400">{(a.size / 1024).toFixed(0)} KB</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="flex justify-end gap-2 p-4 border-t">
              <button onClick={() => setCompose(null)} className="btn btn-ghost border">取消</button>
              <button disabled={sending || compose.problems?.length > 0} onClick={send} className="btn btn-primary">{sending ? '发送中...' : '📤 发送'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const mailStatus = {
  sent: ['已发送', 'bg-blue-100 text-blue-700'],
  pending: ['待审核', 'bg-purple-600 text-white'],
  approved: ['已转给分销商', 'bg-green-100 text-green-700'],
  rejected: ['已驳回（未转）', 'bg-gray-100 text-gray-600'],
};

function SupplierMail({ m, openFile, reload, onChanged }) {
  const [edit, setEdit] = useState(m.body || '');
  const [picked, setPicked] = useState(m.files.map(f => f.id));
  const [busy, setBusy] = useState(false);
  const [showFull, setShowFull] = useState(false);
  const out = m.direction === 'out';
  const [label, color] = mailStatus[m.status] || [m.status, 'bg-gray-100'];

  const act = async (kind) => {
    if (kind === 'approve' && !confirm('确认把这封供应商回信（下面编辑后的内容和勾选的附件）转给分销商？')) return;
    if (kind === 'reject' && !confirm('驳回后这封回信不会转给分销商，确认？')) return;
    setBusy(true);
    try {
      await api.post(`/admin/aftersales/supplier-mails/${m.id}/${kind}`, kind === 'approve' ? { content: edit, file_ids: picked } : {});
      reload(); onChanged();
    } catch (e) { alert(e.response?.data?.error || '操作失败'); }
    finally { setBusy(false); }
  };

  return (
    <div className={`p-2 rounded text-sm border ${out ? 'bg-white ml-6' : 'bg-white mr-6 border-purple-300'}`}>
      <div className="text-xs text-gray-500 flex flex-wrap items-center gap-2">
        <span>{out ? `📤 发给供应商${m.author ? ` · ${m.author}` : ''}` : '📨 供应商回信'} · {m.created_at}</span>
        <span className={`badge ${color}`}>{label}</span>
        {!out && m.status !== 'pending' && m.author && <span>审核：{m.author}</span>}
      </div>
      {m.subject && <div className="text-xs text-gray-600 mt-1 font-mono">{m.subject}</div>}
      {out || m.status !== 'pending'
        ? <div className="mt-1 whitespace-pre-wrap text-xs">{m.body}</div>
        : <textarea className="field w-full mt-1 text-xs" rows="6" value={edit} onChange={e => setEdit(e.target.value)} title="可先修改再转给分销商（去掉供应商签名、联系方式等）" />}
      {!out && m.full_body && m.full_body.trim() !== (m.body || '').trim() && (
        <div className="mt-1">
          <button type="button" className="text-xs text-purple-700 hover:underline" onClick={() => setShowFull(v => !v)}>
            {showFull ? '▲ 收起原文' : '▼ 显示原文（往来记录等上下文）'}
          </button>
          {showFull && <div className="mt-1 whitespace-pre-wrap text-xs text-gray-500 bg-gray-50 rounded p-2 max-h-60 overflow-y-auto">{m.full_body}</div>}
        </div>
      )}
      {m.files.map(f => (
        <div key={f.id} className="mt-1 flex items-center gap-1 text-xs">
          {!out && m.status === 'pending' && (
            <input type="checkbox" checked={picked.includes(f.id)} onChange={e => setPicked(p => e.target.checked ? [...p, f.id] : p.filter(x => x !== f.id))} />
          )}
          <button type="button" onClick={() => openFile(f.id)} className="border rounded px-2 py-0.5 bg-white hover:bg-gray-50">📎 {f.original_name}</button>
        </div>
      ))}
      {!out && m.status === 'pending' && (
        <div className="flex gap-2 mt-2">
          <button disabled={busy} className="btn btn-primary text-xs" onClick={() => act('approve')}>✓ 审核通过，转给分销商</button>
          <button disabled={busy} className="btn btn-ghost border text-xs" onClick={() => act('reject')}>✕ 驳回</button>
        </div>
      )}
    </div>
  );
}
