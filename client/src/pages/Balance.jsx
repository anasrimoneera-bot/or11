import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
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

export default function Balance() {
  const [data, setData] = useState({ rows: [], balance: 0, balances: {} });
  const [user, setUser] = useState(null);
  const [currency, setCurrency] = useState('all');

  const load = () => {
    api.get('/balance', { params: { currency } }).then(r => setData(r.data));
  };
  useEffect(load, [currency]);
  useEffect(() => { api.get('/auth/me').then(r => setUser(r.data)); }, []);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">💼 我的余额记录</h1>
        <Link to="/recharge" className="btn btn-primary">💳 去充值</Link>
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

      <div className="rounded-xl shadow overflow-hidden">
        <div className="bg-white border-b p-4 font-semibold text-gray-900 flex flex-wrap items-center justify-between gap-2">
          <span>📓 余额变动记录</span>
          <div className="flex gap-1 text-sm">
            {['all', ...WALLET_CURRENCIES].map(c => (
              <button key={c} onClick={() => setCurrency(c)}
                className={`px-2.5 py-0.5 rounded-md font-medium transition-colors ${currency === c ? 'bg-brand text-white shadow-button' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}>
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
                    {r.related_order ? <button className="text-brand hover:underline">{r.related_order}</button> : '-'}
                  </td>
                </tr>
              ))}
              {data.rows.length === 0 && <tr><td colSpan="7" className="p-8 text-center text-gray-400">暂无变动记录</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

    </div>
  );
}

function BigStat({ title, value, icon, bg }) {
  return (
    <div className="bg-white rounded-xl shadow p-5 flex items-center gap-4">
      <div className={`w-12 h-12 shrink-0 rounded-[10px] ${bg} text-white flex items-center justify-center text-xl font-bold shadow-solid`}>{icon}</div>
      <div className="min-w-0">
        <div className="text-sm text-gray-500">{title}</div>
        <div className="text-2xl font-bold text-gray-900 tabular-nums">{value}</div>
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
