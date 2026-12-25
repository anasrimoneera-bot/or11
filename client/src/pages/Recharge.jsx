import { useEffect, useRef, useState } from 'react';
import api from '../api';
import { WALLET_CURRENCIES, CURRENCY_LABEL, fmtMoney } from '../lib/currency';

// 余额充值：人民币转账到 BOSS 个人银行卡，外币（USD/GBP/EUR）从万里汇转账到 BOSS 万里汇 B 端账户；
// 转账后上传电子回单提交申请，BOSS 核对到账后入账到对应币种余额（各币种独立，不可互换）
const CARD_BG = { CNY: 'bg-red-500', USD: 'bg-emerald-600', GBP: 'bg-sky-600', EUR: 'bg-amber-600' };
const STATUS = {
  pending: ['待审核', 'bg-yellow-100 text-yellow-700'],
  approved: ['已入账', 'bg-green-100 text-green-700'],
  rejected: ['已驳回', 'bg-red-100 text-red-700'],
};
const EMPTY = { currency: 'CNY', amount: '', txn_ref: '', note: '' };

// 回单查看：先换短期票据再新开标签页（<a> 无法带 Authorization 头）
async function openReceipt(id) {
  try {
    const { data } = await api.post(`/balance/recharges/${id}/ticket`);
    window.open(`/api/balance/recharges/${id}/receipt?ticket=${encodeURIComponent(data.ticket)}`, '_blank');
  } catch (e) { alert(e.response?.data?.error || '打开失败'); }
}

export default function Recharge() {
  const [balances, setBalances] = useState({});
  const [list, setList] = useState([]);
  const [form, setForm] = useState(EMPTY);
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);

  const load = () => {
    api.get('/balance', { params: { limit: 1 } }).then(r => setBalances(r.data.balances || {}));
    api.get('/balance/recharges').then(r => setList(r.data));
  };
  useEffect(load, []);

  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const fx = form.currency !== 'CNY';

  const submit = async () => {
    if (!(Number(form.amount) > 0)) return alert('请输入有效的充值金额');
    if (!file) return alert('请上传转账电子回单');
    const fd = new FormData();
    Object.entries(form).forEach(([k, v]) => fd.append(k, v));
    fd.append('receipt', file);
    setBusy(true);
    try {
      await api.post('/balance/recharges', fd);
      alert('已提交，BOSS 核对到账后会入账到对应币种余额');
      setForm(EMPTY); setFile(null);
      if (fileRef.current) fileRef.current.value = '';
      load();
    } catch (e) { alert(e.response?.data?.error || '提交失败'); }
    finally { setBusy(false); }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">💳 余额充值</h1>
        <p className="text-gray-500 text-sm mt-1">转账后上传电子回单提交充值申请，BOSS 核对到账后入账。各币种余额独立，不可互相兑换。</p>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {WALLET_CURRENCIES.map(c => (
          <div key={c} className="bg-white rounded-xl shadow p-4">
            <div className="flex items-center gap-2 text-sm text-gray-500"><span className={`w-2 h-2 rounded-full ${CARD_BG[c]}`} />{CURRENCY_LABEL[c]}余额 ({c})</div>
            <div className="text-2xl font-bold text-gray-900 mt-1 tabular-nums">{fmtMoney(c, balances[c])}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        <div className="lg:col-span-2 bg-white rounded-xl shadow p-5 space-y-3">
          <div className="font-semibold text-green-700">➕ 提交充值申请</div>
          <ol className="text-xs text-gray-600 bg-gray-50 rounded p-3 list-decimal list-inside space-y-1">
            <li>{fx ? `${form.currency}：从万里汇转账到 BOSS 万里汇 B 端账户` : '人民币：转账到 BOSS 银行卡'}</li>
            <li>保存本次转账的电子回单（截图或 PDF）</li>
            <li>填写下方信息并上传回单，审核通过后入账到 {form.currency} 余额</li>
          </ol>
          <label className="block text-sm">币种
            <select className="field mt-1" value={form.currency} onChange={set('currency')}>
              {WALLET_CURRENCIES.map(c => <option key={c} value={c}>{CURRENCY_LABEL[c]} ({c}) · {c === 'CNY' ? '银行卡' : '万里汇'}</option>)}
            </select>
          </label>
          <label className="block text-sm">转账金额 *
            <input className="field mt-1" type="number" step="0.01" min="0" value={form.amount} onChange={set('amount')} placeholder={`以 ${form.currency} 计`} />
          </label>
          <label className="block text-sm">转账流水号（选填，填写可防止重复提交）
            <input className="field mt-1" value={form.txn_ref} onChange={set('txn_ref')} />
          </label>
          <label className="block text-sm">电子回单 *（图片或 PDF，≤10MB）
            <input ref={fileRef} className="field mt-1" type="file" accept="image/*,application/pdf" onChange={e => setFile(e.target.files[0] || null)} />
          </label>
          <label className="block text-sm">备注（选填）
            <input className="field mt-1" value={form.note} onChange={set('note')} />
          </label>
          <button className="btn btn-primary w-full justify-center" disabled={busy} onClick={submit}>{busy ? '提交中…' : '提交充值申请'}</button>
        </div>

        <div className="lg:col-span-3 bg-white rounded-xl shadow overflow-hidden">
          <div className="p-4 font-semibold border-b">🧾 我的充值申请</div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-gray-500 bg-gray-50">
                <tr>
                  <th className="px-3 py-2 text-left">提交时间</th>
                  <th className="px-3 py-2 text-right">金额</th>
                  <th className="px-3 py-2 text-left">流水号</th>
                  <th className="px-3 py-2 text-left">回单</th>
                  <th className="px-3 py-2 text-left">状态</th>
                  <th className="px-3 py-2 text-left">审核说明</th>
                </tr>
              </thead>
              <tbody>
                {list.map(r => (
                  <tr key={r.id} className="border-t">
                    <td className="px-3 py-2 whitespace-nowrap">{r.created_at}</td>
                    <td className="px-3 py-2 text-right font-semibold whitespace-nowrap">{fmtMoney(r.currency, r.amount)} <span className="text-xs text-gray-400">{r.currency}</span></td>
                    <td className="px-3 py-2 font-mono">{r.txn_ref || '-'}</td>
                    <td className="px-3 py-2"><button className="text-brand hover:underline" onClick={() => openReceipt(r.id)}>查看</button></td>
                    <td className="px-3 py-2"><span className={`badge ${STATUS[r.status]?.[1] || 'bg-gray-100'}`}>{STATUS[r.status]?.[0] || r.status}</span></td>
                    <td className="px-3 py-2 text-gray-600">{r.review_note || '-'}</td>
                  </tr>
                ))}
                {list.length === 0 && <tr><td colSpan="6" className="p-8 text-center text-gray-400">暂无充值申请</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
