import { useEffect, useState } from 'react';
import api from '../../api';
import { FX_CURRENCIES, WALLET_CURRENCIES, CURRENCY_LABEL, fmtMoney } from '../../lib/currency';

// 外币余额小字：只列非 0 的币种
const fxLine = (u) => FX_CURRENCIES.filter(c => u.fx_balances?.[c]).map(c => fmtMoney(c, u.fx_balances[c])).join(' · ');

// 账户有效期显示：不限期 / 剩余 N 天 / 已到期
export function expiryInfo(expiresAt) {
  if (!expiresAt) return { text: '不限期', cls: 'text-gray-500' };
  const ms = Date.parse(expiresAt) - Date.now();
  const date = new Date(expiresAt).toLocaleDateString();
  if (ms <= 0) return { text: `已到期（${date}）`, cls: 'text-red-600 font-semibold' };
  const days = Math.ceil(ms / 86400000);
  return { text: `剩余 ${days} 天（${date}）`, cls: days <= 7 ? 'text-orange-600 font-semibold' : 'text-green-700' };
}

export default function AdminUsers() {
  const [users, setUsers] = useState([]);
  const [me, setMe] = useState(null);
  const [showCreate, setShowCreate] = useState(false);
  const [balanceUser, setBalanceUser] = useState(null);
  const [editUser, setEditUser] = useState(null);
  const [expiryUser, setExpiryUser] = useState(null);
  const [markupUser, setMarkupUser] = useState(null);

  const load = () => api.get('/admin/users').then(r => setUsers(r.data));
  useEffect(() => { load(); api.get('/auth/me').then(r => setMe(r.data)); }, []);
  const isOwner = !!me?.is_owner;
  // 用户加价开关（管理员可操作）；加价% 只有 BOSS 能设
  const toggleMarkup = async (u) => {
    try { await api.put(`/admin/users/${u.id}/markup-enabled`, { enabled: !u.user_markup_enabled }); load(); }
    catch (e) { alert(e.response?.data?.error || '操作失败'); }
  };
  const markupCell = (u) => (
    <UserMarkupCell u={u} isOwner={isOwner} onToggle={() => toggleMarkup(u)} onEdit={() => setMarkupUser(u)} />
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-2">
        <h1 className="text-2xl font-bold">👥 用户管理</h1>
        <button onClick={() => setShowCreate(true)} className="btn btn-primary">+ 创建分销商账户</button>
      </div>

      {/* 手机端：卡片视图 */}
      <div className="md:hidden space-y-2">
        {users.map(u => (
          <div key={u.id} className="bg-white rounded-lg shadow p-3 text-sm">
            <div className="flex justify-between items-start gap-2 mb-1">
              <div className="min-w-0">
                <div className="font-mono text-xs">{u.username}</div>
                <div className="font-semibold truncate">{u.display_name || '-'}</div>
                <div className="text-xs text-gray-500 truncate">{u.email || '-'}</div>
              </div>
              <div className="text-right">
                <div className={`font-semibold whitespace-nowrap ${u.balance < 0 ? 'text-red-600' : 'text-green-600'}`}>¥{(u.balance || 0).toFixed(2)}</div>
                {fxLine(u) && <div className="text-xs text-gray-500 whitespace-nowrap">{fxLine(u)}</div>}
              </div>
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-600 mb-2">
              <span>等级：{u.member_level}</span>
              <span>SKU：{u.sku_limit}</span>
              <span className={expiryInfo(u.expires_at).cls}>有效期：{expiryInfo(u.expires_at).text}</span>
              <span className="inline-flex items-center gap-1">用户加价：{markupCell(u)}</span>
              <span className="text-gray-400">{(u.created_at || '').slice(0, 10)}</span>
            </div>
            <div className="flex gap-3 text-xs">
              {isOwner && <button onClick={() => setBalanceUser(u)} className="text-brand hover:underline">充值/扣款</button>}
              {isOwner && <button onClick={() => setExpiryUser(u)} className="text-brand hover:underline">有效期</button>}
              <button onClick={() => setEditUser(u)} className="text-gray-700 hover:underline">编辑</button>
              {isOwner && (
                <button onClick={async () => {
                  if (!confirm(`确认删除分销商 ${u.display_name || ''}(${u.username})？`)) return;
                  try { await api.delete(`/admin/users/${u.id}`); load(); } catch (e) { alert(e.response?.data?.error || '删除失败'); }
                }} className="text-red-500 hover:underline">🗑️ 删除</button>
              )}
            </div>
          </div>
        ))}
        {users.length === 0 && <div className="text-center text-gray-400 p-6 bg-white rounded-lg shadow">暂无用户</div>}
      </div>

      <div className="bg-white rounded-xl shadow overflow-x-auto hidden md:block">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-gray-600">
            <tr>
              <th className="px-3 py-2 text-left">ID</th>
              <th className="px-3 py-2 text-left">用户名</th>
              <th className="px-3 py-2 text-left">姓名</th>
              <th className="px-3 py-2 text-left">邮箱</th>
              <th className="px-3 py-2 text-left">会员等级</th>
              <th className="px-3 py-2 text-right">SKU限制</th>
              <th className="px-3 py-2 text-right">余额</th>
              <th className="px-3 py-2 text-left">账户有效期</th>
              <th className="px-3 py-2 text-left">用户加价</th>
              <th className="px-3 py-2 text-left">注册时间</th>
              <th className="px-3 py-2"></th>
            </tr>
          </thead>
          <tbody>
            {users.map(u => (
              <tr key={u.id} className="border-t hover:bg-gray-50">
                <td className="px-3 py-2">{u.id}</td>
                <td className="px-3 py-2 font-mono">{u.username}</td>
                <td className="px-3 py-2">{u.display_name || '-'}</td>
                <td className="px-3 py-2">{u.email || '-'}</td>
                <td className="px-3 py-2">{u.member_level}</td>
                <td className="px-3 py-2 text-right">{u.sku_limit}</td>
                <td className="px-3 py-2 text-right">
                  <div className={`font-semibold ${u.balance < 0 ? 'text-red-600' : 'text-green-600'}`}>¥{(u.balance || 0).toFixed(2)}</div>
                  {fxLine(u) && <div className="text-xs text-gray-500 whitespace-nowrap">{fxLine(u)}</div>}
                </td>
                <td className={`px-3 py-2 text-xs whitespace-nowrap ${expiryInfo(u.expires_at).cls}`}>{expiryInfo(u.expires_at).text}</td>
                <td className="px-3 py-2 text-xs whitespace-nowrap">{markupCell(u)}</td>
                <td className="px-3 py-2 text-xs">{u.created_at}</td>
                <td className="px-3 py-2 text-right whitespace-nowrap">
                  {isOwner && <button onClick={() => setBalanceUser(u)} className="text-brand text-xs mr-2 hover:underline">充值/扣款</button>}
                  {isOwner && <button onClick={() => setExpiryUser(u)} className="text-brand text-xs mr-2 hover:underline">有效期</button>}
                  <button onClick={() => setEditUser(u)} className="text-gray-600 text-xs mr-2 hover:underline">编辑</button>
                  {isOwner && (
                    <button
                      onClick={async () => {
                        if (!confirm(`确认删除分销商 ${u.display_name || ''}(${u.username})？\n该操作不可恢复，且要求该用户名下无订单/工单。`)) return;
                        try {
                          await api.delete(`/admin/users/${u.id}`);
                          load();
                        } catch (e) {
                          alert(e.response?.data?.error || '删除失败');
                        }
                      }}
                      className="text-red-500 text-xs hover:underline"
                    >🗑️ 删除</button>
                  )}
                </td>
              </tr>
            ))}
            {users.length === 0 && <tr><td colSpan={11} className="p-6 text-center text-gray-400">暂无用户</td></tr>}
          </tbody>
        </table>
      </div>

      {showCreate && <CreateModal onClose={() => setShowCreate(false)} onDone={() => { setShowCreate(false); load(); }} />}
      {balanceUser && <BalanceModal user={balanceUser} onClose={() => setBalanceUser(null)} onDone={() => { setBalanceUser(null); load(); }} />}
      {editUser && <EditModal user={editUser} onClose={() => setEditUser(null)} onDone={() => { setEditUser(null); load(); }} />}
      {expiryUser && <ExpiryModal user={expiryUser} onClose={() => setExpiryUser(null)} onDone={() => { setExpiryUser(null); load(); }} />}
      {markupUser && <MarkupModal user={markupUser} onClose={() => setMarkupUser(null)} onDone={() => { setMarkupUser(null); load(); }} />}
    </div>
  );
}

function CreateModal({ onClose, onDone }) {
  const [f, setF] = useState({ username: '', password: '', display_name: '', email: '', member_level: '一级分销', sku_limit: 100 });
  const submit = async () => {
    try { await api.post('/admin/users', f); onDone(); }
    catch (e) { alert(e.response?.data?.error || '创建失败'); }
  };
  return (
    <Modal title="创建分销商账户" onClose={onClose}>
      <input className="field mb-2" placeholder="用户名" value={f.username} onChange={e => setF({ ...f, username: e.target.value })} />
      <input className="field mb-2" type="password" placeholder="密码" value={f.password} onChange={e => setF({ ...f, password: e.target.value })} />
      <input className="field mb-2" placeholder="姓名" value={f.display_name} onChange={e => setF({ ...f, display_name: e.target.value })} />
      <input className="field mb-2" placeholder="邮箱" value={f.email} onChange={e => setF({ ...f, email: e.target.value })} />
      <select className="field mb-2" value={f.member_level} onChange={e => setF({ ...f, member_level: e.target.value })}>
        <option>一级分销</option><option>二级分销</option><option>三级分销</option><option>VIP分销</option>
      </select>
      <input className="field mb-4" type="number" placeholder="SKU限制" value={f.sku_limit} onChange={e => setF({ ...f, sku_limit: e.target.value })} />
      <div className="flex justify-end gap-2">
        <button className="btn btn-ghost" onClick={onClose}>取消</button>
        <button className="btn btn-primary" onClick={submit}>创建</button>
      </div>
    </Modal>
  );
}

function BalanceModal({ user, onClose, onDone }) {
  const [amount, setAmount] = useState('');
  const [type, setType] = useState('充值');
  const [desc, setDesc] = useState('');
  const [currency, setCurrency] = useState('CNY');
  const cur = currency === 'CNY' ? (user.balance || 0) : (user.fx_balances?.[currency] || 0);
  // 余额调整：按输入的正负号直接加减（正数增加、负数减少）；充值 / 退款恒为增加，扣除恒为减少
  const signed = type === '余额调整' ? Number(amount) : Math.abs(Number(amount)) * (type === '扣除' ? -1 : 1);
  const submit = async () => {
    if (!signed || !isFinite(signed)) return alert('请输入有效金额');
    try {
      await api.post(`/admin/users/${user.id}/balance`, { amount: signed, type, description: desc, currency });
      onDone();
    } catch (e) { alert(e.response?.data?.error || '操作失败'); }
  };
  return (
    <Modal title={`余额操作 - ${user.username}`} onClose={onClose}>
      <label className="text-sm">币种（各币种余额独立，不可互换）</label>
      <select className="field mb-2" value={currency} onChange={e => setCurrency(e.target.value)}>
        {WALLET_CURRENCIES.map(c => <option key={c} value={c}>{CURRENCY_LABEL[c]} ({c})</option>)}
      </select>
      <div className="bg-blue-50 rounded p-3 mb-3 text-sm">
        当前{currency}余额: <b className="text-blue-600 text-lg">{fmtMoney(currency, cur)}</b>
      </div>
      <label className="text-sm">操作类型</label>
      <select className="field mb-2" value={type} onChange={e => setType(e.target.value)}>
        <option value="充值">充值（增加余额）</option>
        <option value="扣除">扣除（减少余额）</option>
        <option value="退款">售后退款（增加余额）</option>
        <option value="余额调整">余额调整（正数增加，负数减少）</option>
      </select>
      <label className="text-sm">金额 ({currency}){type === '余额调整' && <span className="text-xs text-gray-500 ml-1">可填负数，如 -50</span>}</label>
      <input className="field mb-1" type="number" step="0.01" value={amount} onChange={e => setAmount(e.target.value)}
        placeholder={type === '余额调整' ? '例：100 或 -100' : ''} />
      {signed !== 0 && isFinite(signed) && (
        <div className={`text-xs mb-2 ${signed > 0 ? 'text-green-600' : 'text-red-600'}`}>
          {fmtMoney(currency, signed, true)}，操作后余额 {fmtMoney(currency, cur + signed)}
        </div>
      )}
      <label className="text-sm">描述</label>
      <input className="field mb-4" value={desc} onChange={e => setDesc(e.target.value)} placeholder="例：线下转账充值" />
      <div className="flex justify-end gap-2">
        <button className="btn btn-ghost" onClick={onClose}>取消</button>
        <button className="btn btn-primary" onClick={submit}>提交</button>
      </div>
    </Modal>
  );
}

// 用户加价列：开关（管理员可点）+ 加价%（BOSS / 有成本权限的管理员可见数值，BOSS 可设置）
function UserMarkupCell({ u, isOwner, onToggle, onEdit }) {
  const pctText = !u.user_markup_set ? '未设置' : (u.user_markup_pct != null ? `${u.user_markup_pct}%` : '已设置');
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={onToggle}
        title={u.user_markup_enabled ? '点击关闭：按普通国家价格' : '点击开启：在国家价格上再加该用户的加价%'}
        className={`px-2 py-0.5 rounded-full border text-xs ${u.user_markup_enabled ? 'bg-green-50 text-green-700 border-green-300' : 'bg-gray-50 text-gray-500 border-gray-300'}`}
      >{u.user_markup_enabled ? '已开启' : '已关闭'}</button>
      <span className={u.user_markup_set ? 'text-gray-700' : 'text-gray-400'}>{pctText}</span>
      {isOwner && <button type="button" onClick={onEdit} className="text-brand hover:underline">设置</button>}
    </span>
  );
}

// 设置用户加价%（仅 BOSS）：叠加在国家加价之上；分销商任何界面都看不到这个数
function MarkupModal({ user, onClose, onDone }) {
  const [pct, setPct] = useState(user.user_markup_pct != null ? String(user.user_markup_pct) : '');
  const save = async (value) => {
    if (value !== null && (value === '' || !(Number(value) >= 0))) return alert('请输入有效的加价%');
    try {
      await api.put(`/admin/users/${user.id}/markup`, { pct: value === null ? null : Number(value) });
      onDone();
    } catch (e) { alert(e.response?.data?.error || '保存失败'); }
  };
  const p = Number(pct);
  return (
    <Modal title={`用户加价% - ${user.username}`} onClose={onClose}>
      <div className="bg-blue-50 rounded p-3 mb-3 text-sm space-y-1">
        <div>该用户价格 = 原价 × (1+增值税%) × (1+国家加价%) × <b>(1+用户加价%)</b></div>
        <div>开关：<b className={user.user_markup_enabled ? 'text-green-700' : 'text-gray-500'}>{user.user_markup_enabled ? '已开启' : '已关闭'}</b>（管理员可在列表里开关；关闭时按普通国家价）</div>
        <div className="text-xs text-gray-500">只影响之后的报价和新订单，已下的订单不变。分销商看不到这个百分比。</div>
      </div>
      <label className="text-sm">用户加价%</label>
      <input className="field mb-2" type="number" min="0" step="0.01" value={pct} onChange={e => setPct(e.target.value)} placeholder="例：5" autoFocus />
      {pct !== '' && p >= 0 && <div className="text-xs text-gray-600 mb-2">例：国家价 100 → 该用户 {(100 * (1 + p / 100)).toFixed(2)}</div>}
      <div className="flex justify-between gap-2 mt-4">
        <button className="btn btn-ghost border text-sm" onClick={() => save(null)}>清除（不设）</button>
        <div className="flex gap-2">
          <button className="btn btn-ghost" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={() => save(pct)}>保存</button>
        </div>
      </div>
    </Modal>
  );
}

// 设置账户有效期（仅 BOSS）：续期 = 在现在的到期时间上再加 N 天（已到期 / 不限期的从现在起算），
// 或者从现在起有效 N 天；自动算出新的到期时间。到期未续期则无法登录。也可设为不限期
function ExpiryModal({ user, onClose, onDone }) {
  const [days, setDays] = useState('');
  const active = !!user.expires_at && Date.parse(user.expires_at) > Date.now();
  const [mode, setMode] = useState(active ? 'extend' : 'from_now');
  const save = async (value) => {
    if (value !== null && (value === '' || !(Number(value) >= 0))) return alert('请输入有效天数');
    try {
      await api.put(`/admin/users/${user.id}/expiry`, { days: value === null ? null : Number(value), mode });
      onDone();
    } catch (e) { alert(e.response?.data?.error || '保存失败'); }
  };
  const cur = expiryInfo(user.expires_at);
  // 和服务端同一个算法：续期从现在的到期时间起加，已到期 / 不限期从现在起加
  const base = mode === 'extend' && active ? Date.parse(user.expires_at) : Date.now();
  const preview = days !== '' && Number(days) >= 0 ? new Date(base + Number(days) * 86400000) : null;
  const left = preview ? Math.ceil((preview.getTime() - Date.now()) / 86400000) : null;
  return (
    <Modal title={`账户有效期 - ${user.username}`} onClose={onClose}>
      <div className="bg-blue-50 rounded p-3 mb-3 text-sm">当前：<b className={cur.cls}>{cur.text}</b></div>
      <div className="flex gap-4 mb-2 text-sm">
        <label className="inline-flex items-center gap-1 cursor-pointer">
          <input type="radio" name="expiry-mode" checked={mode === 'extend'} onChange={() => setMode('extend')} />
          续期：在{active ? '现在的到期日' : '今天'}上延长
        </label>
        <label className="inline-flex items-center gap-1 cursor-pointer">
          <input type="radio" name="expiry-mode" checked={mode === 'from_now'} onChange={() => setMode('from_now')} />
          从今天起重新计算
        </label>
      </div>
      <label className="text-sm">{mode === 'extend' ? '延长天数' : '有效天数（从现在起计算）'}</label>
      <input className="field mb-2" type="number" min="0" step="1" value={days} onChange={e => setDays(e.target.value)} placeholder="例：30" autoFocus />
      <div className="flex flex-wrap gap-2 mb-2">
        {[30, 90, 180, 365].map(d => (
          <button key={d} type="button" onClick={() => setDays(String(d))} className="btn btn-ghost border text-xs py-1 px-2">{d} 天</button>
        ))}
      </div>
      {preview && (
        <div className="text-xs text-gray-600 mb-2">
          新的到期时间：<b>{preview.toLocaleString()}</b>（{left > 0 ? `保存后剩余 ${left} 天` : '保存后立即到期'}；到期后未续期将无法登录）
        </div>
      )}
      <div className="flex justify-between gap-2 mt-4">
        <button className="btn btn-ghost border text-sm" onClick={() => save(null)}>设为不限期</button>
        <div className="flex gap-2">
          <button className="btn btn-ghost" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={() => save(days)}>保存</button>
        </div>
      </div>
    </Modal>
  );
}

function EditModal({ user, onClose, onDone }) {
  const [f, setF] = useState({
    display_name: user.display_name || '', email: user.email || '', phone: user.phone || '',
    company: user.company || '', member_level: user.member_level, sku_limit: user.sku_limit,
  });
  const [newPass, setNewPass] = useState('');
  const submit = async () => {
    const payload = { ...f };
    await api.put(`/admin/users/${user.id}`, payload);
    if (newPass) await api.post(`/admin/users/${user.id}/reset-password`, { password: newPass });
    onDone();
  };
  return (
    <Modal title={`编辑用户 - ${user.username}`} onClose={onClose}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input className="field" placeholder="姓名" value={f.display_name} onChange={e => setF({ ...f, display_name: e.target.value })} />
        <input className="field" placeholder="邮箱" value={f.email} onChange={e => setF({ ...f, email: e.target.value })} />
        <input className="field" placeholder="电话" value={f.phone} onChange={e => setF({ ...f, phone: e.target.value })} />
        <input className="field" placeholder="公司" value={f.company} onChange={e => setF({ ...f, company: e.target.value })} />
        <select className="field" value={f.member_level} onChange={e => setF({ ...f, member_level: e.target.value })}>
          <option>一级分销</option><option>二级分销</option><option>三级分销</option><option>VIP分销</option>
        </select>
        <input className="field" type="number" placeholder="SKU限制" value={f.sku_limit} onChange={e => setF({ ...f, sku_limit: e.target.value })} />
        <input className="field" type="password" placeholder="重置密码(留空不改)" value={newPass} onChange={e => setNewPass(e.target.value)} />
      </div>
      <div className="flex justify-end gap-2 mt-4">
        <button className="btn btn-ghost" onClick={onClose}>取消</button>
        <button className="btn btn-primary" onClick={submit}>保存</button>
      </div>
    </Modal>
  );
}

function Modal({ title, children, onClose }) {
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl p-6 w-full max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="font-semibold text-lg mb-4 flex justify-between">
          {title}
          <button onClick={onClose} className="text-gray-400">×</button>
        </div>
        {children}
      </div>
    </div>
  );
}
