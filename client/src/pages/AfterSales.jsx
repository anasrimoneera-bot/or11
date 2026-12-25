import { useEffect, useState } from 'react';
import api from '../api';
import SkuThumbs from '../components/SkuThumbs.jsx';

const CURRENCY_BY_COUNTRY = { 美国: 'USD', 英国: 'GBP', 德国: 'EUR', 法国: 'EUR', 荷兰: 'EUR', 意大利: 'EUR', 西班牙: 'EUR', 波兰: 'PLN' };
const CURRENCY_SYMBOL = { USD: '$', EUR: '€', GBP: '£', PLN: 'zł' };
const sym = (country) => CURRENCY_SYMBOL[CURRENCY_BY_COUNTRY[country]] || '$';

const statusLabel = { pending: '待处理', processing: '处理中', waiting_refund: '待退款', completed: '已完成', cancelled: '已取消' };
const statusColor = {
  pending: 'bg-orange-100 text-orange-700',
  processing: 'bg-cyan-100 text-cyan-700',
  waiting_refund: 'bg-yellow-100 text-yellow-700',
  completed: 'bg-green-100 text-green-700',
  cancelled: 'bg-gray-100 text-gray-700',
};

export default function AfterSales() {
  const [stats, setStats] = useState({});
  const [list, setList] = useState([]);
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [country, setCountry] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [detailId, setDetailId] = useState(null);

  const load = (sf = statusFilter, c = country) => {
    api.get('/aftersales', { params: { q, status: sf, country: c || undefined } }).then(r => setList(r.data.rows));
    api.get('/aftersales/stats').then(r => setStats(r.data));
  };

  const handleStatClick = (sf) => {
    const next = statusFilter === sf ? 'all' : sf;
    setStatusFilter(next);
    load(next);
  };

  useEffect(() => { load(); }, []);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <h1 className="text-2xl font-bold">🔧 售后管理</h1>
        <div className="flex gap-2">
          <button onClick={() => setShowCreate(true)} className="btn btn-primary">+ 发起售后</button>
          <button className="btn btn-ghost">⬇️ 导出工单</button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <StatCard label="总工单数" value={stats.total} color="bg-blue-500" active={statusFilter === 'all'} onClick={() => handleStatClick('all')} />
        <StatCard label="待处理" value={stats.pending} color="bg-orange-500" active={statusFilter === 'pending'} onClick={() => handleStatClick('pending')} />
        <StatCard label="处理中" value={stats.processing} color="bg-teal-500" active={statusFilter === 'processing'} onClick={() => handleStatClick('processing')} />
        <StatCard label="待退款" value={stats.waiting_refund} color="bg-yellow-500" active={statusFilter === 'waiting_refund'} onClick={() => handleStatClick('waiting_refund')} />
        <StatCard label="已完成" value={stats.completed} color="bg-green-500" active={statusFilter === 'completed'} onClick={() => handleStatClick('completed')} />
      </div>

      <div className="bg-white rounded-xl shadow p-4">
        <div className="flex flex-col sm:flex-row gap-2 mb-4">
          <input className="field sm:max-w-md" placeholder="搜索订单号、标题或描述" value={q} onChange={e => setQ(e.target.value)} />
          <select className="field sm:w-36" value={country} onChange={e => { setCountry(e.target.value); load(statusFilter, e.target.value); }}>
            <option value="">全部国家</option>
            {COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <button className="btn btn-primary" onClick={() => load()}>搜索</button>
        </div>
        <div className="space-y-3">
          {list.map(t => (
            <div key={t.id} className="border rounded-lg p-4 hover:shadow">
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                <div className="flex-1 min-w-0 flex gap-3">
                  <SkuThumbs order={t} size="w-16 h-16" max={3} />
                  <div className="flex-1 min-w-0">
                    <div className="font-semibold">
                      售后申请 - {t.reason || '其他原因'}
                      <span className="ml-2 badge bg-yellow-100 text-yellow-700">{t.priority || '中优先级'}</span>
                      {t.has_new_message ? <span className="ml-2 badge bg-blue-100 text-blue-700">有新消息</span> : null}
                    </div>
                    <div className="text-sm text-gray-600 mt-1">订单号: <span className="font-mono">{t.order_no || '-'}</span> &nbsp; 国家: {t.country || '-'}</div>
                    <div className="text-sm text-gray-700 mt-1 whitespace-pre-wrap">{t.description}</div>
                    <div className="text-xs text-gray-400 mt-2">
                      创建: {t.created_at} &nbsp; 更新: {t.updated_at}
                    </div>
                  </div>
                </div>
                <div className="flex sm:flex-col items-center sm:items-end gap-2 sm:gap-2 sm:text-right shrink-0">
                  <span className={`badge ${statusColor[t.status]}`}>{statusLabel[t.status]}</span>
                  <button onClick={() => setDetailId(t.id)} className="btn btn-ghost text-xs">👁️ 查看</button>
                </div>
              </div>
            </div>
          ))}
          {list.length === 0 && <div className="text-center p-8 text-gray-400">暂无售后工单</div>}
        </div>
      </div>

      {showCreate && <CreateWizard onClose={() => setShowCreate(false)} onCreated={() => { setShowCreate(false); load(); }} />}
      {detailId && <DetailModal id={detailId} onClose={() => setDetailId(null)} />}
    </div>
  );
}

function StatCard({ label, value, color, active, onClick }) {
  return (
    <div
      className={`card-hover bg-white rounded-xl shadow p-4 cursor-pointer ${active ? 'ring-2 ring-brand' : ''}`}
      onClick={onClick}
    >
      <div className="flex items-center gap-2 text-xs font-medium text-gray-500"><span className={`w-2 h-2 rounded-full ${color}`} />{label}</div>
      <div className="text-2xl font-bold text-gray-900 mt-1 tabular-nums">{value || 0}</div>
    </div>
  );
}

const REASONS = [
  { value: '无理由退货', desc: '无理由退货需支付运费' },
  { value: '产品丢失', desc: '' },
  { value: '产品损坏', desc: '需要提供产品损坏图' },
  { value: '配件缺失', desc: '' },
  { value: '其他原因', desc: '' },
  { value: '包裹未送达', desc: '需要提供客户聊天截图' },
  { value: '申请取消', desc: '' },
  { value: '无物流信息', desc: '' },
];

const COUNTRIES = ['美国', '英国', '德国', '法国', '荷兰', '意大利', '西班牙', '波兰'];

function CreateWizard({ onClose, onCreated }) {
  const [step, setStep] = useState(1);
  const [searchQ, setSearchQ] = useState('');
  const [results, setResults] = useState([]);
  const [order, setOrder] = useState(null);
  const [manual, setManual] = useState(false);
  const [manualOrderNo, setManualOrderNo] = useState('');
  const [manualCountry, setManualCountry] = useState('美国');
  const [reason, setReason] = useState('');
  const [description, setDescription] = useState('');
  const [files, setFiles] = useState([]);
  const [submitting, setSubmitting] = useState(false);

  const doSearch = async () => {
    if (!searchQ.trim()) return;
    const { data } = await api.get('/aftersales/search-orders', { params: { q: searchQ } });
    setResults(data);
    if (data.length === 1) setOrder(data[0]);
  };

  // 历史订单（未在系统内采购）手动填写订单号+国家提交售后
  const confirmManual = () => {
    if (!manualOrderNo.trim()) return;
    setOrder({ order_no: manualOrderNo.trim(), country: manualCountry, _manual: true });
  };

  const handleFiles = (fileList) => {
    const arr = Array.from(fileList || []);
    setFiles(prev => [...prev, ...arr]);
  };

  const onPaste = (e) => {
    const items = e.clipboardData?.items || [];
    const arr = [];
    for (const it of items) {
      if (it.kind === 'file') {
        const f = it.getAsFile();
        if (f) arr.push(f);
      }
    }
    if (arr.length) setFiles(prev => [...prev, ...arr]);
  };

  const onDrop = (e) => {
    e.preventDefault();
    handleFiles(e.dataTransfer.files);
  };

  const submit = async () => {
    setSubmitting(true);
    try {
      const fd = new FormData();
      fd.append('order_no', order.order_no);
      fd.append('country', order.country || '');
      fd.append('reason', reason);
      fd.append('description', description);
      fd.append('priority', '中优先级');
      for (const f of files) fd.append('files', f);
      await api.post('/aftersales', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      onCreated();
    } catch (e) {
      alert(e.response?.data?.error || '提交失败');
    } finally { setSubmitting(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 overflow-y-auto p-4">
      <div className="max-w-4xl mx-auto bg-white rounded-xl shadow-2xl my-8">
        <div className="flex items-center justify-between px-6 py-4 border-b">
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="text-brand">←</button>
            <span className="text-xl font-bold">创建售后工单</span>
          </div>
          <button onClick={onClose} className="text-gray-400 text-xl">×</button>
        </div>

        <div className="px-6 py-6">
          <Stepper step={step} />
        </div>

        <div className="px-6 pb-6">
          {step === 1 && (
            <div className="bg-white border rounded-lg p-6">
              <div className="text-lg font-bold mb-4">第一步：选择订单</div>

              {!manual && !order && (
                <>
                  <label className="text-sm">搜索并选择订单</label>
                  <div className="flex gap-2 mt-1">
                    <input className="field" placeholder="请输入订单号、品牌或国家来搜索..." value={searchQ} onChange={e => setSearchQ(e.target.value)} onKeyDown={e => e.key === 'Enter' && doSearch()} />
                    <button onClick={doSearch} className="btn btn-primary">搜索</button>
                  </div>
                  <div className="text-xs text-gray-500 mt-1">请输入订单号、品牌或国家名进行搜索，找到订单后点击"选择"按钮</div>
                  <button className="text-sm text-brand mt-2" onClick={() => setManual(true)}>找不到订单？手动填写历史订单 →</button>
                </>
              )}

              {manual && !order && (
                <div className="border rounded-lg p-4 mt-1">
                  <div className="font-medium mb-3">手动填写历史订单</div>
                  <div className="text-xs text-gray-500 mb-3">适用于未在本系统内采购的历史订单，请填写亚马逊订单号与国家。</div>
                  <label className="text-sm">亚马逊订单号 <span className="text-red-500">*</span></label>
                  <input className="field mt-1 mb-3" placeholder="如 114-9833198-4400216" value={manualOrderNo} onChange={e => setManualOrderNo(e.target.value)} />
                  <label className="text-sm">国家</label>
                  <select className="field mt-1" value={manualCountry} onChange={e => setManualCountry(e.target.value)}>
                    {COUNTRIES.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                  <div className="flex gap-2 mt-4">
                    <button className="btn btn-ghost" onClick={() => setManual(false)}>返回搜索</button>
                    <button disabled={!manualOrderNo.trim()} onClick={confirmManual} className={`btn ${manualOrderNo.trim() ? 'btn-primary' : 'btn-ghost opacity-50'}`}>使用此订单</button>
                  </div>
                </div>
              )}

              {!manual && !results.length && !order && (
                <div className="bg-blue-50 text-blue-700 text-sm rounded p-3 mt-4">
                  💡 使用说明：请在上方搜索框中输入订单号、品牌名或国家名来查找您要申请售后的订单。
                </div>
              )}

              {results.length > 0 && !order && (
                <div className="mt-4 space-y-2">
                  {results.map(r => (
                    <div key={r.id} className="border rounded p-3 flex justify-between items-center">
                      <div>
                        <div className="font-mono">{r.order_no}</div>
                        <div className="text-xs text-gray-500">{r.country} / {r.shop_name} / ${r.amazon_amount}</div>
                      </div>
                      <button className="btn btn-primary text-sm" onClick={() => setOrder(r)}>选择</button>
                    </div>
                  ))}
                </div>
              )}

              {order && (
                <div className="border-2 border-green-300 bg-green-50 rounded-lg mt-4 p-4">
                  <div className="font-semibold text-green-700 mb-3">✓ 已选择订单</div>
                  {order._manual ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                      <Info label="亚马逊订单号" value={order.order_no} />
                      <Info label="订单国家" value={order.country} />
                      <div className="sm:col-span-2 text-xs text-gray-500">历史订单（未在系统内采购）</div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                      <Info label="订单国家" value={order.country} />
                      <Info label="运费" value={`${sym(order.country)}${order.shipping_fee || 0}`} />
                      <Info label="亚马逊订单号" value={order.order_no} />
                      <Info label="实际运费" value={`${sym(order.country)}${order.shipping_fee || 0}`} />
                      <Info label="亚马逊订单金额" value={`${sym(order.country)}${order.amazon_amount || 0}`} />
                      <Info label="实际运费(人民币)" value={`¥ ${((order.shipping_fee || 0) * (order.exchange_rate || 7)).toFixed(2)}`} />
                      <Info label="进货价(人民币)" value={`¥ ${(order.purchase_amount_cny || 0).toFixed(2)}`} />
                      <Info label="汇率" value={order.exchange_rate || '-'} />
                      <Info label="SKU列表" value={'-'} />
                      <Info label="进货价总额" value={`${sym(order.country)}${order.purchase_amount_usd || 0}`} />
                      <Info label="订单时间" value={order.created_at} />
                      <Info label="用户名" value={order.shop_name} />
                    </div>
                  )}
                  <button className="text-xs text-brand mt-3" onClick={() => setOrder(null)}>重新选择</button>
                </div>
              )}

              <div className="flex justify-end mt-6">
                <button disabled={!order} onClick={() => setStep(2)} className={`btn ${order ? 'btn-primary' : 'btn-ghost opacity-50'}`}>下一步</button>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="bg-white border rounded-lg p-6" onPaste={onPaste}>
              <div className="text-lg font-bold mb-4">第二步：填写售后原因</div>
              <div className="border rounded-lg px-4 py-3 mb-4 flex justify-between bg-gray-50">
                <div>订单号: <span className="font-mono">{order.order_no}</span></div>
                <div className="text-gray-500">国家: {order.country}</div>
              </div>

              <div className="mb-2 font-medium">售后问题原因 <span className="text-red-500">*</span></div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
                {REASONS.map(r => (
                  <label key={r.value} className={`border rounded-lg p-3 cursor-pointer flex items-center gap-2 ${reason === r.value ? 'border-blue-500 bg-blue-50' : 'hover:bg-gray-50'}`}>
                    <input type="radio" name="reason" checked={reason === r.value} onChange={() => setReason(r.value)} />
                    <span>{r.value}{r.desc ? <span className="text-gray-400"> ({r.desc})</span> : ''}</span>
                  </label>
                ))}
              </div>

              <div className="mb-2 font-medium">备注 <span className="text-red-500">*</span></div>
              <textarea className="field mb-4" rows="5" placeholder="请详细描述遇到的问题..." value={description} onChange={e => setDescription(e.target.value)} />

              <div className="mb-2 font-medium">客户聊天截图/退货申请截图 <span className="text-red-500">*</span></div>
              <div onDrop={onDrop} onDragOver={e => e.preventDefault()} className="border-2 border-dashed border-gray-300 rounded-lg p-6 text-center bg-gray-50">
                <div className="text-gray-500 mb-2">选择文件</div>
                <div className="text-xs text-gray-400 mb-3">必须：请上传客户聊天截图或退货申请截图</div>
                <div className="text-xs text-gray-400 mb-3">支持：拖拽上传或Ctrl+V粘贴截图，支持图片(jpg/png/gif/webp等)和PDF</div>
                <input id="file-input" type="file" multiple accept="image/*,application/pdf" className="hidden" onChange={e => handleFiles(e.target.files)} />
                <label htmlFor="file-input" className="btn btn-ghost cursor-pointer">浏览文件</label>
              </div>
              {files.length > 0 && (
                <div className="mt-3 space-y-1">
                  {files.map((f, i) => (
                    <div key={i} className="flex justify-between items-center text-sm border rounded px-3 py-1">
                      <span>📎 {f.name} ({(f.size / 1024).toFixed(1)} KB)</span>
                      <button className="text-red-500" onClick={() => setFiles(files.filter((_, j) => j !== i))}>✕</button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex justify-between mt-6">
                <button onClick={() => setStep(1)} className="btn btn-ghost">上一步</button>
                <button disabled={!reason || !description.trim() || files.length === 0} onClick={() => setStep(3)}
                  className={`btn ${(reason && description.trim() && files.length) ? 'btn-primary' : 'btn-ghost opacity-50'}`}>下一步</button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="bg-white border rounded-lg p-6">
              <div className="text-lg font-bold mb-4">第三步：提交工单</div>
              <div className="bg-gray-50 rounded p-4 mb-4 text-sm space-y-2">
                <div><b>订单号：</b><span className="font-mono">{order.order_no}</span></div>
                <div><b>国家：</b>{order.country}</div>
                <div><b>售后原因：</b>{reason}</div>
                <div><b>备注：</b><div className="whitespace-pre-wrap mt-1 p-2 bg-white border rounded">{description}</div></div>
                <div><b>附件：</b>{files.length} 个</div>
              </div>
              <div className="bg-yellow-50 text-yellow-700 text-sm rounded p-3 mb-4">
                ⚠️ 工单提交后，我方管理人员将与供应商对接处理，请耐心等待回复。
              </div>
              <div className="flex justify-between">
                <button onClick={() => setStep(2)} className="btn btn-ghost">上一步</button>
                <button disabled={submitting} onClick={submit} className="btn btn-primary">
                  {submitting ? '提交中...' : '✓ 确认提交工单'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Stepper({ step }) {
  const steps = ['选择订单', '填写原因', '提交工单'];
  return (
    <div className="flex items-center justify-center gap-4">
      {steps.map((s, i) => (
        <div key={i} className="flex items-center gap-3">
          <div className={`flex flex-col items-center gap-1`}>
            <div className={`w-10 h-10 rounded-full flex items-center justify-center text-white font-bold ${step > i ? 'bg-green-500' : step === i + 1 ? 'bg-blue-500' : 'bg-gray-300'}`}>
              {step > i + 1 ? '✓' : i + 1}
            </div>
            <div className={`text-sm ${step === i + 1 ? 'text-blue-600 font-medium' : 'text-gray-500'}`}>{s}</div>
          </div>
          {i < steps.length - 1 && <div className={`w-16 h-0.5 ${step > i + 1 ? 'bg-green-500' : 'bg-gray-300'}`} />}
        </div>
      ))}
    </div>
  );
}

function Info({ label, value }) {
  return (
    <div>
      <div className="text-xs text-gray-500">{label}</div>
      <div className="text-sm">{value || '-'}</div>
    </div>
  );
}

function DetailModal({ id, onClose }) {
  const [t, setT] = useState(null);
  const [reply, setReply] = useState('');
  const [replyFiles, setReplyFiles] = useState([]);
  useEffect(() => { api.get(`/aftersales/${id}`).then(r => setT(r.data)); }, [id]);

  const sendReply = async () => {
    if (!reply.trim() && replyFiles.length === 0) return;
    try {
      const fd = new FormData();
      fd.append('content', reply);
      for (const f of replyFiles) fd.append('files', f);
      await api.post(`/aftersales/${id}/messages`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      setReply('');
      setReplyFiles([]);
      const r = await api.get(`/aftersales/${id}`);
      setT(r.data);
    } catch (e) {
      alert(e.response?.data?.error || '发送失败');
    }
  };

  const recall = async (m) => {
    if (!confirm('确认撤回这条消息？撤回后内容和附件将不再显示。')) return;
    try {
      await api.post(`/aftersales/${id}/messages/${m.id}/recall`);
      const r = await api.get(`/aftersales/${id}`);
      setT(r.data);
    } catch (e) {
      alert(e.response?.data?.error || '撤回失败');
    }
  };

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
  return (
    <div className="fixed inset-0 bg-black/40 z-50 overflow-y-auto p-4">
      <div className="max-w-3xl mx-auto bg-white rounded-xl my-8">
        <div className="flex justify-between p-4 border-b">
          <div className="font-bold">售后工单详情 #{id}</div>
          <button onClick={onClose} className="text-gray-400 text-xl">×</button>
        </div>
        <div className="p-6 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
            <Info label="订单号" value={t.order_no} />
            <div>
              <div className="text-xs text-gray-500">状态</div>
              <span className={`badge ${statusColor[t.status]}`}>{statusLabel[t.status]}</span>
            </div>
            <Info label="原因" value={t.reason} />
            <Info label="优先级" value={t.priority} />
          </div>
          <div>
            <div className="text-sm font-medium">详细说明：</div>
            <div className="bg-gray-50 p-3 rounded mt-1 whitespace-pre-wrap text-sm">{t.description}</div>
          </div>
          {t.attachments?.filter(a => !a.message_id).length > 0 && (
            <div>
              <div className="text-sm font-medium mb-2">附件：</div>
              <div className="grid grid-cols-3 gap-2">
                {t.attachments.filter(a => !a.message_id).map(a => (
                  <button key={a.id} type="button" onClick={() => openAttachment(a.id)} className="border rounded p-2 text-xs hover:bg-gray-50 text-left">
                    📎 {a.original_name}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div>
            <div className="text-sm font-medium mb-2">沟通记录：</div>
            <div className="space-y-2 max-h-60 overflow-y-auto">
              {t.messages?.map(m => (
                <div key={m.id} className={`p-2 rounded text-sm ${m.is_admin ? 'bg-blue-50 ml-8' : 'bg-gray-50 mr-8'}`}>
                  <div className="text-xs text-gray-500 flex items-center justify-between gap-2">
                    <span>{m.is_admin ? '管理员' : '用户'} {m.author} · {m.created_at}</span>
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
          </div>
          <div>
            <div className="flex gap-2">
              <input className="field" value={reply} onChange={e => setReply(e.target.value)} placeholder="输入回复..." />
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
      </div>
    </div>
  );
}
