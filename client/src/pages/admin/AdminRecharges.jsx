import { useEffect, useState } from 'react';
import api from '../../api';
import { fmtMoney } from '../../lib/currency';

// 充值审核（仅 BOSS）：分销商转账后提交电子回单（人民币=银行卡，外币=万里汇），核对到账后通过即入账对应币种余额
const STATUS = {
  pending: ['待审核', 'bg-yellow-100 text-yellow-700'],
  approved: ['已入账', 'bg-green-100 text-green-700'],
  rejected: ['已驳回', 'bg-red-100 text-red-700'],
};

async function openReceipt(id) {
  try {
    const { data } = await api.post(`/balance/recharges/${id}/ticket`);
    window.open(`/api/balance/recharges/${id}/receipt?ticket=${encodeURIComponent(data.ticket)}`, '_blank');
  } catch (e) { alert(e.response?.data?.error || '打开失败'); }
}

export default function AdminRecharges() {
  const [status, setStatus] = useState('pending');
  const [data, setData] = useState({ rows: [], total: 0, pending: 0 });
  const load = () => api.get('/admin/recharges', { params: { status } }).then(r => setData(r.data));
  useEffect(() => { load(); }, [status]);

  const approve = async (r) => {
    const v = prompt(`通过充值申请 #${r.id}：${r.display_name || r.username} ${fmtMoney(r.currency, r.amount)}\n请先核对${r.currency === 'CNY' ? '银行卡' : '万里汇'}实际到账。\n入账金额（${r.currency}，实收与申请不符时请改为实收）：`, r.amount);
    if (v === null) return;
    try { await api.post(`/admin/recharges/${r.id}/approve`, { amount: v }); load(); }
    catch (e) { alert(e.response?.data?.error || '操作失败'); }
  };
  const reject = async (r) => {
    const reason = prompt(`驳回充值申请 #${r.id}，请填写原因（分销商可见）：`);
    if (!reason) return;
    try { await api.post(`/admin/recharges/${r.id}/reject`, { reason }); load(); }
    catch (e) { alert(e.response?.data?.error || '操作失败'); }
  };

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold">🧾 充值审核</h1>
        <p className="text-gray-500 text-sm mt-1">人民币充值核对个人银行卡到账，外币（USD/GBP/EUR）核对万里汇 B 端账户到账；通过后入账到对应币种余额。</p>
      </div>
      <div className="flex gap-2">
        {['pending', 'approved', 'rejected', 'all'].map(s => (
          <button key={s} onClick={() => setStatus(s)} className={`btn ${status === s ? 'btn-primary' : 'btn-ghost'}`}>
            {s === 'all' ? '全部' : STATUS[s][0]}{s === 'pending' && data.pending > 0 ? ` (${data.pending})` : ''}
          </button>
        ))}
      </div>
      <div className="bg-white rounded-xl shadow overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-gray-500 bg-gray-50">
            <tr>
              <th className="px-3 py-2 text-left">#</th>
              <th className="px-3 py-2 text-left">提交时间</th>
              <th className="px-3 py-2 text-left">分销商</th>
              <th className="px-3 py-2 text-left">渠道</th>
              <th className="px-3 py-2 text-right">金额</th>
              <th className="px-3 py-2 text-left">流水号 / 备注</th>
              <th className="px-3 py-2 text-left">回单</th>
              <th className="px-3 py-2 text-left">状态</th>
              <th className="px-3 py-2"></th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map(r => (
              <tr key={r.id} className="border-t hover:bg-gray-50">
                <td className="px-3 py-2">{r.id}</td>
                <td className="px-3 py-2 whitespace-nowrap">{r.created_at}</td>
                <td className="px-3 py-2">{r.display_name || r.username} <span className="text-xs text-gray-400">@{r.username}</span></td>
                <td className="px-3 py-2 whitespace-nowrap">{r.currency === 'CNY' ? '银行卡' : '万里汇'}</td>
                <td className="px-3 py-2 text-right font-semibold whitespace-nowrap">{fmtMoney(r.currency, r.amount)} <span className="text-xs text-gray-400">{r.currency}</span></td>
                <td className="px-3 py-2">
                  <div className="font-mono">{r.txn_ref || '-'}</div>
                  {r.note && <div className="text-xs text-gray-500">{r.note}</div>}
                </td>
                <td className="px-3 py-2"><button className="text-blue-600 hover:underline" onClick={() => openReceipt(r.id)}>查看</button></td>
                <td className="px-3 py-2">
                  <span className={`badge ${STATUS[r.status]?.[1] || 'bg-gray-100'}`}>{STATUS[r.status]?.[0] || r.status}</span>
                  {r.status !== 'pending' && <div className="text-xs text-gray-500 mt-0.5">{r.reviewer_name || ''} {r.reviewed_at || ''}{r.review_note ? ` · ${r.review_note}` : ''}</div>}
                </td>
                <td className="px-3 py-2 text-right whitespace-nowrap">
                  {r.status === 'pending' && <>
                    <button className="text-green-600 hover:underline mr-3" onClick={() => approve(r)}>通过入账</button>
                    <button className="text-red-600 hover:underline" onClick={() => reject(r)}>驳回</button>
                  </>}
                </td>
              </tr>
            ))}
            {data.rows.length === 0 && <tr><td colSpan="9" className="p-8 text-center text-gray-400">暂无记录</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
