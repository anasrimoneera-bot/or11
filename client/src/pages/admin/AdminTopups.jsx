import { useEffect, useState } from 'react';
import api from '../../api';
import { TopupStatus, openReceipt, money } from '../../components/TopupRequests.jsx';

const TABS = [
  ['pending', '待审核'],
  ['approved', '已到账'],
  ['rejected', '已驳回'],
  ['cancelled', '已撤回'],
  ['all', '全部'],
];

// 充值审核（仅 BOSS）：查看凭证 → 通过（可改实到金额，自动入账）/ 驳回（必填原因）
export default function AdminTopups() {
  const [status, setStatus] = useState('pending');
  const [data, setData] = useState({ rows: [], total: 0, pending: 0, payee_info: '' });
  const [payee, setPayee] = useState('');
  const [editingPayee, setEditingPayee] = useState(false);
  const [dialog, setDialog] = useState(null); // { row, kind: 'approve' | 'reject' }

  const load = () => api.get('/admin/topups', { params: { status } }).then(r => {
    setData(r.data);
    setPayee(r.data.payee_info || '');
  });
  useEffect(() => { load(); }, [status]);

  const savePayee = async () => {
    await api.put('/admin/topups/payee-info', { payee_info: payee });
    setEditingPayee(false);
    load();
  };

  const uname = (r) => `${r.display_name || r.username || '用户#' + r.user_id}`;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold">🧾 充值审核</h1>
        <p className="text-gray-500 text-sm mt-1">分销商提交的转账凭证。审核通过后金额自动计入该分销商余额，并生成「充值」流水。</p>
      </div>

      <div className="bg-white rounded-xl shadow p-4 text-sm">
        <div className="flex items-center justify-between mb-2">
          <span className="font-medium">收款信息（分销商申请充值时可见）</span>
          {!editingPayee && <button className="text-blue-600 hover:underline" onClick={() => setEditingPayee(true)}>编辑</button>}
        </div>
        {editingPayee ? (
          <div className="space-y-2">
            <textarea rows="4" className="field" value={payee} onChange={e => setPayee(e.target.value)}
              placeholder={'例：\n支付宝：xxx@example.com（张三）\n工商银行：6222 0000 0000 0000 蓝鲸跨境'} />
            <div className="flex gap-2 justify-end">
              <button className="btn btn-ghost py-1" onClick={() => { setPayee(data.payee_info || ''); setEditingPayee(false); }}>取消</button>
              <button className="btn btn-primary py-1" onClick={savePayee}>保存</button>
            </div>
          </div>
        ) : (
          <div className="whitespace-pre-wrap text-gray-700">{data.payee_info || <span className="text-gray-400">未设置</span>}</div>
        )}
      </div>

      <div className="flex gap-1 border-b overflow-x-auto whitespace-nowrap">
        {TABS.map(([k, label]) => (
          <button key={k} onClick={() => setStatus(k)}
            className={`px-3 py-2 text-sm ${status === k ? 'border-b-2 border-blue-600 font-medium text-blue-700' : 'text-gray-500'}`}>
            {label}
            {k === 'pending' && data.pending > 0 && <span className="ml-1 bg-red-500 text-white text-xs rounded-full px-1.5">{data.pending}</span>}
          </button>
        ))}
      </div>

      {/* 手机端：卡片视图 */}
      <div className="md:hidden space-y-2">
        {data.rows.map(r => (
          <div key={r.id} className="bg-white rounded-lg shadow p-3 text-sm space-y-1">
            <div className="flex justify-between gap-2">
              <span className="font-medium truncate">{uname(r)}</span>
              <span className="font-semibold">{money(r.amount)}</span>
            </div>
            <div className="text-xs text-gray-600">#{r.id} · {r.method}{r.payer_note ? ` · ${r.payer_note}` : ''}</div>
            <div className="text-xs text-gray-400">{r.created_at}</div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <button className="text-blue-600 text-xs" onClick={() => openReceipt(r.id)}>🖼 查看凭证</button>
              {r.status === 'pending' ? (
                <span className="flex gap-2">
                  <button className="btn btn-success py-1 px-3 text-xs" onClick={() => setDialog({ row: r, kind: 'approve' })}>通过</button>
                  <button className="btn btn-danger py-1 px-3 text-xs" onClick={() => setDialog({ row: r, kind: 'reject' })}>驳回</button>
                </span>
              ) : <TopupStatus r={r} />}
            </div>
          </div>
        ))}
        {data.rows.length === 0 && <div className="p-8 text-center text-gray-400 bg-white rounded-lg">暂无记录</div>}
      </div>

      {/* 桌面端：表格 */}
      <div className="bg-white rounded-xl shadow overflow-x-auto hidden md:block">
        <table className="w-full text-sm">
          <thead className="text-gray-500 bg-gray-50">
            <tr>
              <th className="px-3 py-2 text-left">编号</th>
              <th className="px-3 py-2 text-left">用户</th>
              <th className="px-3 py-2 text-right">申请金额</th>
              <th className="px-3 py-2 text-left">方式 / 备注</th>
              <th className="px-3 py-2 text-left">凭证</th>
              <th className="px-3 py-2 text-left">提交时间</th>
              <th className="px-3 py-2 text-left">状态 / 操作</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map(r => (
              <tr key={r.id} className="border-t hover:bg-gray-50 align-top">
                <td className="px-3 py-2 font-mono">#{r.id}</td>
                <td className="px-3 py-2">{uname(r)}</td>
                <td className="px-3 py-2 text-right font-semibold">{money(r.amount)}</td>
                <td className="px-3 py-2"><div>{r.method}</div><div className="text-xs text-gray-500">{r.payer_note}</div></td>
                <td className="px-3 py-2"><button className="text-blue-600 hover:underline" onClick={() => openReceipt(r.id)}>🖼 查看</button></td>
                <td className="px-3 py-2 whitespace-nowrap">{r.created_at}</td>
                <td className="px-3 py-2 whitespace-nowrap">
                  {r.status === 'pending' ? (
                    <span className="flex gap-2">
                      <button className="btn btn-success py-1 px-3 text-xs" onClick={() => setDialog({ row: r, kind: 'approve' })}>通过</button>
                      <button className="btn btn-danger py-1 px-3 text-xs" onClick={() => setDialog({ row: r, kind: 'reject' })}>驳回</button>
                    </span>
                  ) : <TopupStatus r={r} />}
                </td>
              </tr>
            ))}
            {data.rows.length === 0 && <tr><td colSpan="7" className="p-8 text-center text-gray-400">暂无记录</td></tr>}
          </tbody>
        </table>
      </div>

      {dialog && <ReviewDialog {...dialog} onClose={() => setDialog(null)} onDone={() => { setDialog(null); load(); }} />}
    </div>
  );
}

function ReviewDialog({ row, kind, onClose, onDone }) {
  const approve = kind === 'approve';
  const [amount, setAmount] = useState(String(row.amount));
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (approve && !(Number(amount) > 0)) return setErr('请输入有效的入账金额');
    if (!approve && !note.trim()) return setErr('请填写驳回原因');
    setBusy(true); setErr('');
    try {
      if (approve) await api.post(`/admin/topups/${row.id}/approve`, { approved_amount: Number(amount), review_note: note });
      else await api.post(`/admin/topups/${row.id}/reject`, { review_note: note });
      onDone();
    } catch (e) {
      setErr(e.response?.data?.error || '操作失败');
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-start justify-center p-4 overflow-y-auto" onClick={onClose}>
      <div className="bg-white rounded-xl w-full max-w-sm p-5 space-y-3 mt-16" onClick={e => e.stopPropagation()}>
        <h2 className="font-bold text-lg">{approve ? '通过充值申请' : '驳回充值申请'} #{row.id}</h2>
        <div className="text-sm text-gray-600">
          {row.display_name || row.username} · 申请 {money(row.amount)} · {row.method}
        </div>
        {approve && (
          <label className="block text-sm text-gray-600">实际入账金额（¥）
            <input type="number" min="0.01" step="0.01" className="field mt-1" value={amount} onChange={e => setAmount(e.target.value)} />
          </label>
        )}
        <label className="block text-sm text-gray-600">{approve ? '备注（可选，分销商可见）' : '驳回原因（必填，分销商可见）'}
          <textarea rows="2" maxLength={200} className="field mt-1" value={note} onChange={e => setNote(e.target.value)} />
        </label>
        {err && <div className="text-sm text-red-600">{err}</div>}
        <div className="flex justify-end gap-2">
          <button className="btn btn-ghost" onClick={onClose}>取消</button>
          <button className={`btn ${approve ? 'btn-success' : 'btn-danger'}`} disabled={busy} onClick={submit}>
            {busy ? '处理中…' : approve ? `确认入账 ${money(amount)}` : '确认驳回'}
          </button>
        </div>
      </div>
    </div>
  );
}
