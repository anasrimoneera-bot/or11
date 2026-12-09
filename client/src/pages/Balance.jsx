import { useEffect, useState } from 'react';
import api from '../api';
import { WALLET_CURRENCIES, CURRENCY_LABEL, fmtMoney } from '../lib/currency';

const typeColor = {
  '充值': 'bg-green-100 text-green-700',
  '余额调整': 'bg-green-100 text-green-700',
  '扣除': 'bg-red-100 text-red-700',
  '退款': 'bg-blue-100 text-blue-700',
  'purchase_undo': 'bg-purple-100 text-purple-700',
};

const BALANCE_CARDS = [
  { cur: 'CNY', icon: '¥', bg: 'bg-red-500' },
  { cur: 'USD', icon: '$', bg: 'bg-emerald-600' },
  { cur: 'GBP', icon: '£', bg: 'bg-sky-600' },
  { cur: 'EUR', icon: '€', bg: 'bg-amber-600' },
];
const rechargeStatus = {
  pending: ['待审核', 'bg-yellow-100 text-yellow-700'],
  approved: ['已入账', 'bg-green-100 text-green-700'],
  rejected: ['已驳回', 'bg-red-100 text-red-700'],
};

export default function Balance() {
  const [data, setData] = useState({ rows: [], balance: 0, balances: {} });
  const [user, setUser] = useState(null);
  const [currency, setCurrency] = useState('all');
  const [recharges, setRecharges] = useState([]);
  const [showRecharge, setShowRecharge] = useState(false);

  const load = () => {
    api.get('/balance', { params: { currency } }).then(r => setData(r.data));
    api.get('/balance/recharges').then(r => setRecharges(r.data));
  };
  useEffect(load, [currency]);
  useEffect(() => { api.get('/auth/me').then(r => setUser(r.data)); }, []);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">💼 我的余额记录</h1>
        <button className="btn btn-success" onClick={() => setShowRecharge(true)}>＋ 提交充值</button>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {BALANCE_CARDS.map(c => (
          <BigStat key={c.cur} title={`${CURRENCY_LABEL[c.cur]}余额 (${c.cur})`} value={fmtMoney(c.cur, data.balances?.[c.cur])} icon={c.icon} bg={c.bg} />
        ))}
      </div>
      <div className="text-xs text-gray-500 -mt-3">各币种余额独立，不可互相兑换。外币订单可选用人民币或订单原币付款。</div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <BigStat title="会员等级" value={user?.member_level || '一级分销'} icon="V" bg="bg-orange-500" />
        <BigStat title="账户有效期" value={accountValidity(user?.expires_at)} icon="D" bg="bg-indigo-500" />
      </div>

      {recharges.length > 0 && (
        <div className="rounded-xl shadow overflow-hidden bg-white">
          <div className="bg-green-600 text-white p-4 font-medium">🧾 我的充值申请</div>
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
                {recharges.map(r => (
                  <tr key={r.id} className="border-t">
                    <td className="px-3 py-2 whitespace-nowrap">{r.created_at}</td>
                    <td className="px-3 py-2 text-right font-semibold whitespace-nowrap">{fmtMoney(r.currency, r.amount)}</td>
                    <td className="px-3 py-2 font-mono">{r.txn_ref || '-'}</td>
                    <td className="px-3 py-2"><button className="text-blue-600 hover:underline" onClick={() => openReceipt(r.id)}>查看</button></td>
                    <td className="px-3 py-2"><span className={`badge ${rechargeStatus[r.status]?.[1] || 'bg-gray-100'}`}>{rechargeStatus[r.status]?.[0] || r.status}</span></td>
                    <td className="px-3 py-2 text-gray-600">{r.review_note || '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="rounded-xl shadow overflow-hidden">
        <div className="bg-purple-600 text-white p-4 font-medium flex flex-wrap items-center justify-between gap-2">
          <span>📓 余额变动记录</span>
          <div className="flex gap-1 text-sm">
            {['all', ...WALLET_CURRENCIES].map(c => (
              <button key={c} onClick={() => setCurrency(c)}
                className={`px-2 py-0.5 rounded ${currency === c ? 'bg-white text-purple-700' : 'bg-white/20 hover:bg-white/30'}`}>
                {c === 'all' ? '全部' : c}
              </button>
            ))}
          </div>
        </div>
        <div className="bg-white">
          {/* 手机端：卡片视图 */}
          <div className="md:hidden divide-y">
            {data.rows.map(r => (
              <div key={r.id} className="p-3">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <span className={`badge ${typeColor[r.type] || 'bg-gray-100'}`}>{r.type}</span>
                  <span className={`font-semibold ${r.amount < 0 ? 'text-red-600' : 'text-green-600'}`}>
                    {fmtMoney(r.currency, r.amount, true)}
                  </span>
                </div>
                <div className="text-xs text-gray-700 mb-0.5">{r.description}</div>
                <div className="text-[11px] text-gray-400 flex justify-between gap-2">
                  <span>{r.created_at}</span>
                  <span>{r.currency}余额：{fmtMoney(r.currency, r.balance_after)}</span>
                </div>
                {r.related_order && <div className="text-[11px] text-blue-600 font-mono mt-0.5">关联：{r.related_order}</div>}
              </div>
            ))}
            {data.rows.length === 0 && <div className="p-8 text-center text-gray-400">暂无变动记录</div>}
          </div>
          {/* 桌面端：表格 */}
          <table className="w-full text-sm hidden md:table">
            <thead className="text-gray-500 bg-gray-50">
              <tr>
                <th className="px-3 py-2 text-left">时间</th>
                <th className="px-3 py-2 text-left">用户</th>
                <th className="px-3 py-2 text-left">类型</th>
                <th className="px-3 py-2 text-right">金额</th>
                <th className="px-3 py-2 text-right">当前余额</th>
                <th className="px-3 py-2 text-left">描述</th>
                <th className="px-3 py-2 text-left">关联订单</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map(r => (
                <tr key={r.id} className="border-t hover:bg-gray-50">
                  <td className="px-3 py-2">{r.created_at}</td>
                  <td className="px-3 py-2">{user?.display_name || user?.username}</td>
                  <td className="px-3 py-2"><span className={`badge ${typeColor[r.type] || 'bg-gray-100'}`}>{r.type}</span></td>
                  <td className={`px-3 py-2 text-right font-semibold ${r.amount < 0 ? 'text-red-600' : 'text-green-600'}`}>
                    {fmtMoney(r.currency, r.amount, true)}
                  </td>
                  <td className="px-3 py-2 text-right">{fmtMoney(r.currency, r.balance_after)} <span className="text-xs text-gray-400">{r.currency}</span></td>
                  <td className="px-3 py-2">{r.description}</td>
                  <td className="px-3 py-2 font-mono">
                    {r.related_order ? <button className="text-blue-600 hover:underline">{r.related_order}</button> : '-'}
                  </td>
                </tr>
              ))}
              {data.rows.length === 0 && <tr><td colSpan="7" className="p-8 text-center text-gray-400">暂无变动记录</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {showRecharge && <RechargeModal onClose={() => setShowRecharge(false)} onDone={() => { setShowRecharge(false); load(); }} />}
    </div>
  );
}

// 回单查看：先换短期票据再新开标签页（<a> 无法带 Authorization 头）
async function openReceipt(id) {
  try {
    const { data } = await api.post(`/balance/recharges/${id}/ticket`);
    window.open(`/api/balance/recharges/${id}/receipt?ticket=${encodeURIComponent(data.ticket)}`, '_blank');
  } catch (e) { alert(e.response?.data?.error || '打开失败'); }
}

// 提交充值申请：人民币转账到 BOSS 银行卡，外币（USD/GBP/EUR）转账到万里汇账户；转账后上传电子回单，BOSS 审核入账
function RechargeModal({ onClose, onDone }) {
  const [form, setForm] = useState({ currency: 'CNY', amount: '', txn_ref: '', note: '' });
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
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
      onDone();
    } catch (e) { alert(e.response?.data?.error || '提交失败'); setBusy(false); }
  };
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl w-full max-w-md p-5 space-y-3" onClick={e => e.stopPropagation()}>
        <div className="font-bold">提交充值</div>
        <div className="text-xs text-gray-500 bg-gray-50 rounded p-2">
          {form.currency === 'CNY' ? '人民币：转账到 BOSS 银行卡后提交。' : `${form.currency}：从万里汇转账到 BOSS 万里汇 B 端账户后提交。`}
          请上传每笔转账的电子回单，审核通过后入账到 {form.currency} 余额。
        </div>
        <label className="block text-sm">币种
          <select className="field mt-1" value={form.currency} onChange={set('currency')}>
            {WALLET_CURRENCIES.map(c => <option key={c} value={c}>{CURRENCY_LABEL[c]} ({c})</option>)}
          </select>
        </label>
        <label className="block text-sm">转账金额
          <input className="field mt-1" type="number" step="0.01" min="0" value={form.amount} onChange={set('amount')} placeholder={`以 ${form.currency} 计`} />
        </label>
        <label className="block text-sm">转账流水号（选填，填写可防止重复提交）
          <input className="field mt-1" value={form.txn_ref} onChange={set('txn_ref')} />
        </label>
        <label className="block text-sm">电子回单（图片或 PDF，≤10MB）
          <input className="field mt-1" type="file" accept="image/*,application/pdf" onChange={e => setFile(e.target.files[0] || null)} />
        </label>
        <label className="block text-sm">备注（选填）
          <input className="field mt-1" value={form.note} onChange={set('note')} />
        </label>
        <div className="flex justify-end gap-2 pt-2">
          <button className="btn btn-ghost" onClick={onClose}>取消</button>
          <button className="btn btn-primary" disabled={busy} onClick={submit}>{busy ? '提交中…' : '提交'}</button>
        </div>
      </div>
    </div>
  );
}

function BigStat({ title, value, icon, bg }) {
  return (
    <div className={`${bg} text-white rounded-xl p-5 flex items-center gap-4`}>
      <div className="w-12 h-12 rounded-full bg-white/30 flex items-center justify-center text-2xl font-bold">{icon}</div>
      <div>
        <div className="text-sm opacity-90">{title}</div>
        <div className="text-2xl font-bold">{value}</div>
      </div>
    </div>
  );
}

// 账户有效期：不限期 / 剩余 N 天（到期日）/ 已到期
function accountValidity(expiresAt) {
  if (!expiresAt) return '不限期';
  const ms = Date.parse(expiresAt) - Date.now();
  if (ms <= 0) return '已到期';
  return `剩余 ${Math.ceil(ms / 86400000)} 天（${new Date(expiresAt).toLocaleDateString()}）`;
}
