import { useEffect, useState } from 'react';
import api from '../api';

export const TOPUP_STATUS = {
  pending: ['待审核', 'bg-yellow-100 text-yellow-800'],
  approved: ['已到账', 'bg-green-100 text-green-700'],
  rejected: ['已驳回', 'bg-red-100 text-red-700'],
  cancelled: ['已撤回', 'bg-gray-100 text-gray-600'],
};

export const money = (n) => `¥${(Number(n) || 0).toFixed(2)}`;

// 凭证直链无法带 Authorization 头，先换票据再打开。先同步开空白标签页避免被拦截弹窗。
export async function openReceipt(id) {
  const w = window.open('', '_blank');
  try {
    const { data } = await api.post(`/topup/${id}/ticket`);
    const url = `/api/topup/${id}/receipt?ticket=${encodeURIComponent(data.ticket)}`;
    if (w) w.location = url; else window.location = url;
  } catch (e) {
    if (w) w.close();
    alert(e.response?.data?.error || '打开凭证失败');
  }
}

export function TopupStatus({ r }) {
  const [label, cls] = TOPUP_STATUS[r.status] || [r.status, 'bg-gray-100'];
  return (
    <div>
      <span className={`badge ${cls}`}>{label}</span>
      {r.status === 'approved' && r.approved_amount != null && r.approved_amount !== r.amount && (
        <div className="text-xs text-green-700 mt-0.5">实到 {money(r.approved_amount)}</div>
      )}
      {r.review_note && r.status !== 'pending' && (
        <div className={`text-xs mt-0.5 ${r.status === 'rejected' ? 'text-red-600' : 'text-gray-500'}`}>
          {r.status === 'rejected' ? '原因：' : '备注：'}{r.review_note}
        </div>
      )}
    </div>
  );
}

// 分销商：充值申请弹窗 + 审核结果通知 + 申请记录
export default function TopupRequests({ onChanged }) {
  const [data, setData] = useState({ rows: [], unread: [], payee_info: '', methods: [] });
  const [open, setOpen] = useState(false);

  const load = () => api.get('/topup').then(r => setData(r.data));
  useEffect(() => { load(); }, []);

  const cancel = async (id) => {
    if (!confirm('确认撤回该充值申请？')) return;
    try { await api.post(`/topup/${id}/cancel`); load(); }
    catch (e) { alert(e.response?.data?.error || '撤回失败'); }
  };
  const dismiss = async () => {
    await api.post('/topup/seen');
    load();
    onChanged?.();
  };

  return (
    <>
      {data.unread.length > 0 && (
        <div className="space-y-2">
          {data.unread.map(r => (
            <div key={r.id} className={`rounded-xl p-4 border flex items-start gap-3 ${r.status === 'approved' ? 'bg-green-50 border-green-200' : 'bg-red-50 border-red-200'}`}>
              <div className="text-2xl">{r.status === 'approved' ? '✅' : '❌'}</div>
              <div className="flex-1 text-sm">
                {r.status === 'approved' ? (
                  <div className="font-medium text-green-800">
                    充值申请 #{r.id} 已审核通过，{money(r.approved_amount)} 已到账
                    {r.approved_amount !== r.amount && <span className="font-normal">（申请 {money(r.amount)}）</span>}
                  </div>
                ) : (
                  <div className="font-medium text-red-800">充值申请 #{r.id}（{money(r.amount)}）已被驳回</div>
                )}
                {r.review_note && <div className="text-gray-600 mt-0.5">{r.status === 'rejected' ? '原因：' : '备注：'}{r.review_note}</div>}
                <div className="text-xs text-gray-400 mt-0.5">审核时间：{r.reviewed_at}</div>
              </div>
            </div>
          ))}
          <div className="text-right">
            <button className="btn btn-ghost text-sm py-1" onClick={dismiss}>知道了</button>
          </div>
        </div>
      )}

      <div className="rounded-xl shadow overflow-hidden">
        <div className="bg-purple-600 text-white p-4 font-medium flex items-center justify-between gap-2">
          <span>🧾 充值申请记录</span>
          <button className="btn bg-green-500 hover:bg-green-600 text-white text-sm py-1.5" onClick={() => setOpen(true)}>➕ 申请充值</button>
        </div>
        <div className="bg-white">
          {/* 手机端：卡片视图 */}
          <div className="md:hidden divide-y">
            {data.rows.map(r => (
              <div key={r.id} className={`p-3 ${r.user_unread ? 'bg-yellow-50' : ''}`}>
                <div className="flex items-start justify-between gap-2 mb-1">
                  <TopupStatus r={r} />
                  <span className="font-semibold">{money(r.amount)}</span>
                </div>
                <div className="text-xs text-gray-700">#{r.id} · {r.method}{r.payer_note ? ` · ${r.payer_note}` : ''}</div>
                <div className="text-[11px] text-gray-400 flex justify-between gap-2 mt-0.5">
                  <span>{r.created_at}</span>
                  <span className="flex gap-3">
                    <button className="text-blue-600" onClick={() => openReceipt(r.id)}>查看凭证</button>
                    {r.status === 'pending' && <button className="text-red-600" onClick={() => cancel(r.id)}>撤回</button>}
                  </span>
                </div>
              </div>
            ))}
            {data.rows.length === 0 && <div className="p-8 text-center text-gray-400">暂无充值申请</div>}
          </div>
          {/* 桌面端：表格 */}
          <table className="w-full text-sm hidden md:table">
            <thead className="text-gray-500 bg-gray-50">
              <tr>
                <th className="px-3 py-2 text-left">编号</th>
                <th className="px-3 py-2 text-left">提交时间</th>
                <th className="px-3 py-2 text-right">金额</th>
                <th className="px-3 py-2 text-left">方式</th>
                <th className="px-3 py-2 text-left">备注</th>
                <th className="px-3 py-2 text-left">状态</th>
                <th className="px-3 py-2 text-left">操作</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map(r => (
                <tr key={r.id} className={`border-t hover:bg-gray-50 ${r.user_unread ? 'bg-yellow-50' : ''}`}>
                  <td className="px-3 py-2 font-mono">#{r.id}</td>
                  <td className="px-3 py-2">{r.created_at}</td>
                  <td className="px-3 py-2 text-right font-semibold">{money(r.amount)}</td>
                  <td className="px-3 py-2">{r.method}</td>
                  <td className="px-3 py-2 text-gray-600">{r.payer_note || '-'}</td>
                  <td className="px-3 py-2"><TopupStatus r={r} /></td>
                  <td className="px-3 py-2 whitespace-nowrap space-x-3">
                    <button className="text-blue-600 hover:underline" onClick={() => openReceipt(r.id)}>查看凭证</button>
                    {r.status === 'pending' && <button className="text-red-600 hover:underline" onClick={() => cancel(r.id)}>撤回</button>}
                  </td>
                </tr>
              ))}
              {data.rows.length === 0 && <tr><td colSpan="7" className="p-8 text-center text-gray-400">暂无充值申请</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {open && <TopupModal data={data} onClose={() => setOpen(false)} onDone={() => { setOpen(false); load(); }} />}
    </>
  );
}

function TopupModal({ data, onClose, onDone }) {
  const methods = data.methods.length ? data.methods : ['支付宝', '微信', '银行转账', '其他'];
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState(methods[0]);
  const [note, setNote] = useState('');
  const [file, setFile] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const amt = Number(amount);
    if (!(amt > 0)) return setErr('请输入有效金额');
    if (!file) return setErr('请上传转账凭证');
    if (file.size > 10 * 1024 * 1024) return setErr('凭证文件不能超过 10MB');
    const fd = new FormData();
    fd.append('amount', String(amt));
    fd.append('method', method);
    fd.append('payer_note', note);
    fd.append('receipt', file);
    setBusy(true); setErr('');
    try { await api.post('/topup', fd); onDone(); }
    catch (e) { setErr(e.response?.data?.error || '提交失败'); }
    finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-start justify-center p-4 overflow-y-auto" onClick={onClose}>
      <div className="bg-white rounded-xl w-full max-w-md p-5 space-y-3 mt-10" onClick={e => e.stopPropagation()}>
        <div className="flex justify-between items-center">
          <h2 className="font-bold text-lg">申请充值</h2>
          <button className="text-gray-400 hover:text-gray-600" onClick={onClose}>✕</button>
        </div>
        <div className="rounded-lg bg-yellow-50 border border-yellow-200 p-3 text-sm">
          <div className="font-medium mb-1">收款信息</div>
          <div className="whitespace-pre-wrap text-gray-700">{data.payee_info || '请联系管理员获取收款账户'}</div>
          <div className="text-xs text-gray-500 mt-1">转账后上传凭证截图，BOSS 审核通过后自动到账。</div>
        </div>
        <label className="block text-sm text-gray-600">充值金额（¥）
          <input type="number" min="0.01" step="0.01" className="field mt-1" value={amount} onChange={e => setAmount(e.target.value)} />
        </label>
        <div className="text-sm text-gray-600">支付方式
          <div className="mt-1 grid grid-cols-4 gap-1">
            {methods.map(m => (
              <button key={m} type="button" onClick={() => setMethod(m)}
                className={`py-1.5 rounded-md border text-xs ${m === method ? 'bg-blue-600 border-blue-600 text-white' : 'border-gray-300 text-gray-700'}`}>{m}</button>
            ))}
          </div>
        </div>
        <label className="block border-2 border-dashed border-gray-300 rounded-lg p-4 text-center text-sm text-gray-500 cursor-pointer hover:border-blue-400">
          <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" className="hidden" onChange={e => setFile(e.target.files[0] || null)} />
          {file ? `✅ ${file.name}` : '📎 点击上传转账凭证（jpg/png/webp/pdf，≤10MB）'}
        </label>
        <label className="block text-sm text-gray-600">备注（付款人 / 流水号）
          <textarea rows="2" maxLength={200} className="field mt-1" value={note} onChange={e => setNote(e.target.value)} />
        </label>
        {err && <div className="text-sm text-red-600">{err}</div>}
        <div className="flex justify-end gap-2">
          <button className="btn btn-ghost" onClick={onClose}>取消</button>
          <button className="btn btn-primary" disabled={busy} onClick={submit}>{busy ? '提交中…' : '提交申请'}</button>
        </div>
      </div>
    </div>
  );
}
