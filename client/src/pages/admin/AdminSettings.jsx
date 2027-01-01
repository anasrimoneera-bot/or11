import { useEffect, useState } from 'react';
import api from '../../api';

export default function AdminSettings({ user }) {

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h1 className="text-2xl font-bold">⚙️ 系统设置</h1>
        <p className="text-gray-500 text-sm mt-1">这里维护的参数对所有分销商生效。</p>
      </div>

      <AutoSyncCard />
      <AmazonRatesCard />
      <DropxlAccountsCard />
      <HomerootsCard />
      <PatentApiCard />
      {user?.is_owner && <SmtpCard />}
      {user?.is_owner && <AftersalesMailCard />}
    </div>
  );
}

// SMTP 邮件设置（仅 BOSS 可见/可改）：用于登录页 BOSS 账号忘记密码时发邮箱验证码
function SmtpCard() {
  const [f, setF] = useState({ smtp_host: '', smtp_port: 465, smtp_secure: true, smtp_user: '', smtp_pass: '', smtp_from: '' });
  const [passSet, setPassSet] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    api.get('/admin/settings/smtp').then(r => {
      const d = r.data;
      setF({ smtp_host: d.smtp_host || '', smtp_port: d.smtp_port || 465, smtp_secure: !!d.smtp_secure, smtp_user: d.smtp_user || '', smtp_pass: '', smtp_from: d.smtp_from || '' });
      setPassSet(!!d.smtp_pass_set);
    });
  }, []);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));

  const save = async () => {
    setSaving(true); setMsg('');
    try {
      await api.put('/admin/settings/smtp', { ...f, smtp_port: Number(f.smtp_port) });
      if (f.smtp_pass) setPassSet(true);
      setF(p => ({ ...p, smtp_pass: '' }));
      setMsg('✓ 已保存');
    } catch (e) {
      alert(e.response?.data?.error || '保存失败');
    } finally { setSaving(false); }
  };

  const test = async () => {
    setTesting(true); setMsg('');
    try {
      const { data } = await api.post('/admin/settings/smtp-test');
      setMsg('✓ ' + data.message);
    } catch (e) {
      alert(e.response?.data?.error || '测试失败');
    } finally { setTesting(false); }
  };

  return (
    <div className="bg-white rounded-xl shadow p-5 space-y-3">
      <div className="border-b pb-3">
        <div className="font-semibold">📧 邮件(SMTP)设置 <span className="badge bg-red-100 text-red-700 ml-1">仅 BOSS</span></div>
        <div className="text-xs text-gray-500 mt-1">
          用于 <b>管理员账号忘记密码时通过邮箱验证码自助找回</b>（登录页「忘记密码（仅管理员）」入口）。
          配置好后请在 个人资料 中确认已填写你的邮箱，并点「发送测试邮件」验证可用。
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
        <label className="block">
          <span className="text-xs text-gray-500">SMTP 服务器</span>
          <input className="field w-full" placeholder="如 smtp.qq.com / smtp.163.com" value={f.smtp_host} onChange={e => set('smtp_host', e.target.value)} />
        </label>
        <label className="block">
          <span className="text-xs text-gray-500">端口</span>
          <input type="number" className="field w-full" value={f.smtp_port} onChange={e => set('smtp_port', e.target.value)} />
        </label>
        <label className="block">
          <span className="text-xs text-gray-500">发信账号</span>
          <input className="field w-full" placeholder="邮箱地址" value={f.smtp_user} onChange={e => set('smtp_user', e.target.value)} />
        </label>
        <label className="block">
          <span className="text-xs text-gray-500">密码 / 授权码 {passSet && <span className="text-green-600">（已配置，留空=不修改）</span>}</span>
          <input type="password" className="field w-full" placeholder={passSet ? '留空保持不变' : 'QQ/163 邮箱需用授权码'} value={f.smtp_pass} onChange={e => set('smtp_pass', e.target.value)} autoComplete="new-password" />
        </label>
        <label className="block">
          <span className="text-xs text-gray-500">发件人显示（可选）</span>
          <input className="field w-full" placeholder="留空=发信账号" value={f.smtp_from} onChange={e => set('smtp_from', e.target.value)} />
        </label>
        <label className="flex items-center gap-2 mt-4 cursor-pointer">
          <input type="checkbox" checked={f.smtp_secure} onChange={e => set('smtp_secure', e.target.checked)} />
          <span>SSL 加密（465 端口勾选；587 STARTTLS 不勾选）</span>
        </label>
      </div>
      <div className="flex items-center gap-2 pt-1">
        <button onClick={save} disabled={saving} className="btn btn-primary text-sm">{saving ? '保存中...' : '保存'}</button>
        <button onClick={test} disabled={testing} className="btn btn-ghost border text-sm">{testing ? '发送中...' : '📨 发送测试邮件'}</button>
        {msg && <span className="text-sm text-green-600">{msg}</span>}
      </div>
    </div>
  );
}

// 售后邮箱（仅 BOSS）：售后工单「一键发给供应商」用的发件邮箱 + 收供应商回信的 IMAP，
// 以及各国家供应商售后邮箱（只写不读：保存后任何人都看不到地址，只显示「已配置」）
function AftersalesMailCard() {
  const [f, setF] = useState(null);
  const [sup, setSup] = useState({});
  const [cleared, setCleared] = useState([]);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [msg, setMsg] = useState('');
  const apply = (d) => {
    setF({ address: d.address || '', user: d.user || '', pass: '', pass_set: !!d.pass_set,
      smtp_host: d.smtp_host || '', smtp_port: d.smtp_port || 465, smtp_secure: !!d.smtp_secure,
      imap_host: d.imap_host || '', imap_port: d.imap_port || 993, imap_secure: !!d.imap_secure,
      countries: d.countries || [], configured: d.supplier_configured || [], last_run: d.last_run });
    setSup({}); setCleared([]);
  };
  useEffect(() => { api.get('/admin/settings/aftersales-mail').then(r => apply(r.data)); }, []);
  if (!f) return null;
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));

  const save = async () => {
    setSaving(true); setMsg('');
    try {
      const { data } = await api.put('/admin/settings/aftersales-mail', {
        address: f.address, user: f.user, pass: f.pass,
        smtp_host: f.smtp_host, smtp_port: Number(f.smtp_port), smtp_secure: f.smtp_secure,
        imap_host: f.imap_host, imap_port: Number(f.imap_port), imap_secure: f.imap_secure,
        suppliers: {
          ...Object.fromEntries(Object.entries(sup).filter(([, v]) => v.trim())),
          ...Object.fromEntries(cleared.map(c => [c, ''])),
        },
      });
      apply(data); setMsg('✓ 已保存');
    } catch (e) { alert(e.response?.data?.error || '保存失败'); }
    finally { setSaving(false); }
  };
  const clearSupplier = (c) => {
    if (!confirm(`清除「${c}」的供应商售后邮箱？`)) return;
    setCleared(p => [...new Set([...p, c])]);
    setSup(p => ({ ...p, [c]: '' }));
  };
  const test = async () => {
    setTesting(true); setMsg('');
    try {
      const { data } = await api.post('/admin/settings/aftersales-mail/test');
      alert(`发信(SMTP)：${data.smtp === 'ok' ? '✓ 正常' : data.smtp}\n收信(IMAP)：${data.imap === 'ok' ? '✓ 正常' : data.imap}`);
      api.get('/admin/settings/aftersales-mail').then(r => setF(p => ({ ...p, last_run: r.data.last_run })));
    } catch (e) { alert(e.response?.data?.error || '测试失败'); }
    finally { setTesting(false); }
  };
  const lr = f.last_run;

  return (
    <div className="bg-white rounded-xl shadow p-5 space-y-3">
      <div className="border-b pb-3">
        <div className="font-semibold">📮 售后邮箱 <span className="badge bg-red-100 text-red-700 ml-1">仅 BOSS</span></div>
        <div className="text-xs text-gray-500 mt-1">
          售后工单里「一键发给供应商」从这个邮箱发出；服务器每 3 分钟用 IMAP 收一次这个邮箱里供应商的回信，
          挂到对应工单等管理员审核。供应商售后邮箱<b>保存后任何人（包括你）都看不到地址</b>，只显示是否已配置。
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
        <label className="block"><span className="text-xs text-gray-500">我的售后邮箱（发件人）</span>
          <input className="field w-full" value={f.address} onChange={e => set('address', e.target.value)} placeholder="aftersales@example.com" /></label>
        <label className="block"><span className="text-xs text-gray-500">登录账号（留空=同邮箱）</span>
          <input className="field w-full" value={f.user} onChange={e => set('user', e.target.value)} /></label>
        <label className="block sm:col-span-2"><span className="text-xs text-gray-500">密码 / 授权码 {f.pass_set && <span className="text-green-600">（已配置，留空=不修改）</span>}</span>
          <input type="password" className="field w-full" value={f.pass} onChange={e => set('pass', e.target.value)} autoComplete="new-password" placeholder={f.pass_set ? '留空保持不变' : 'QQ/163/Gmail 需用授权码或应用专用密码'} /></label>
        <label className="block"><span className="text-xs text-gray-500">SMTP 服务器（发信）</span>
          <input className="field w-full" value={f.smtp_host} onChange={e => set('smtp_host', e.target.value)} placeholder="smtp.qq.com" /></label>
        <div className="flex gap-2 items-end">
          <label className="block flex-1"><span className="text-xs text-gray-500">端口</span>
            <input type="number" className="field w-full" value={f.smtp_port} onChange={e => set('smtp_port', e.target.value)} /></label>
          <label className="flex items-center gap-1 pb-2 text-xs"><input type="checkbox" checked={f.smtp_secure} onChange={e => set('smtp_secure', e.target.checked)} />SSL</label>
        </div>
        <label className="block"><span className="text-xs text-gray-500">IMAP 服务器（收回信）</span>
          <input className="field w-full" value={f.imap_host} onChange={e => set('imap_host', e.target.value)} placeholder="imap.qq.com" /></label>
        <div className="flex gap-2 items-end">
          <label className="block flex-1"><span className="text-xs text-gray-500">端口</span>
            <input type="number" className="field w-full" value={f.imap_port} onChange={e => set('imap_port', e.target.value)} /></label>
          <label className="flex items-center gap-1 pb-2 text-xs"><input type="checkbox" checked={f.imap_secure} onChange={e => set('imap_secure', e.target.checked)} />SSL</label>
        </div>
      </div>
      <div className="pt-2">
        <div className="text-sm font-medium mb-1">各国家供应商售后邮箱</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm">
          {f.countries.map(c => {
            const has = f.configured.includes(c);
            const v = sup[c];
            return (
              <div key={c} className="flex items-center gap-2">
                <span className="w-12 shrink-0">{c}</span>
                <input type="email" className="field flex-1" value={v || ''} autoComplete="off"
                  placeholder={cleared.includes(c) ? '保存后清除' : (has ? '✓ 已配置（留空=不修改）' : '未配置')}
                  onChange={e => { setCleared(p => p.filter(x => x !== c)); setSup(p => ({ ...p, [c]: e.target.value })); }} />
                {has && <button type="button" className="text-xs text-red-500" onClick={() => clearSupplier(c)}>清除</button>}
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button onClick={save} disabled={saving} className="btn btn-primary text-sm">{saving ? '保存中...' : '保存'}</button>
        <button onClick={test} disabled={testing} className="btn btn-ghost border text-sm">{testing ? '测试中...' : '🔌 测试发信 + 收信'}</button>
        {msg && <span className="text-sm text-green-600">{msg}</span>}
        {lr && <span className="text-xs text-gray-500">上次收信：{new Date(lr.at).toLocaleString('zh-CN', { hour12: false })} {lr.ok ? `✓ 新回信 ${lr.matched || 0}${lr.unmatched ? `，对不上工单 ${lr.unmatched}` : ''}` : `✕ ${lr.error}`}</span>}
      </div>
    </div>
  );
}

function AutoSyncCard() {
  const [status, setStatus] = useState(null);
  const [triggering, setTriggering] = useState(false);
  const load = () => api.get('/admin/auto-sync-status').then(r => setStatus(r.data));
  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, []);
  const trigger = async () => {
    if (status?.busy) return alert('上一轮同步还在跑，请稍后');
    if (!confirm('立即触发一次完整同步（商品 + 订单状态）？\n各国同时同步，供应商限速所有国家合计 1 秒/请求，全部约 2 小时。')) return;
    setTriggering(true);
    try {
      await api.post('/admin/auto-sync-now');
      setTimeout(load, 1000);
    } catch (e) {
      alert(e.response?.data?.error || '触发失败');
    } finally { setTriggering(false); }
  };
  const fmt = (s) => s ? new Date(s).toLocaleString('zh-CN', { hour12: false }) : '从未运行';
  const last = status?.last_run;
  return (
    <div className="bg-white rounded-xl shadow p-5 space-y-3">
      <div className="border-b pb-3 flex items-center justify-between flex-wrap gap-2">
        <div>
          <div className="font-semibold">🔁 自动同步调度</div>
          <div className="text-xs text-gray-500 mt-1">
            服务器每 <b>{status?.interval_hours || 6}</b> 小时自动跑一次：
            ① 已配置凭据的国家做商品库存 API 同步 ② 所有国家订单跟踪号/状态拉取（限 1 秒/请求）。
            <b>纯后台运行，无需登录或打开页面</b>；按真实间隔调度，重启/部署不会重复触发（上次运行时间已持久化）。
          </div>
        </div>
        <button onClick={trigger} disabled={triggering || status?.busy} className="btn btn-primary text-sm whitespace-nowrap">
          {status?.busy ? '⏳ 同步中...' : (triggering ? '触发中...' : '🚀 立即同步一次')}
        </button>
      </div>
      {status && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
          <div>
            <div className="text-xs text-gray-500">状态</div>
            <div className={`font-semibold ${status.busy ? 'text-blue-600' : 'text-gray-700'}`}>
              {status.busy ? '⏳ 同步进行中' : '✓ 空闲'}
            </div>
          </div>
          <div>
            <div className="text-xs text-gray-500">下次自动运行</div>
            <div className="text-gray-700">{fmt(status.next_run_at)}</div>
          </div>
          <div className="col-span-2">
            <div className="text-xs text-gray-500">上次运行</div>
            <div className="text-gray-700">
              {last
                ? `${fmt(last.started_at)} → ${last.finished_at ? fmt(last.finished_at) : '运行中'} （${last.reason}）`
                : (status.last_run_at ? fmt(status.last_run_at) : '从未运行')}
            </div>
          </div>
          {last && (
            <div className="sm:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
              <div className="bg-gray-50 rounded p-2">
                <div className="text-gray-500 mb-1">商品同步结果</div>
                {last.products?.length > 0 ? last.products.map(p => (
                  <div key={p.country} className={p.ok ? 'text-green-700' : 'text-red-600'}>
                    {p.ok ? '✓' : '✗'} {p.country}
                    {p.skipped && <span className="text-gray-400">（跳过：{p.reason}）</span>}
                    {p.ok && !p.skipped && <span className="text-gray-500"> · 抓取 {p.fetched} · 有库存 {p.in_stock}</span>}
                    {p.error && <span className="text-red-500"> · {p.error}</span>}
                  </div>
                )) : <div className="text-gray-400">无</div>}
              </div>
              <div className="bg-gray-50 rounded p-2">
                <div className="text-gray-500 mb-1">订单同步结果</div>
                {last.orders?.length > 0 ? last.orders.map(o => (
                  <div key={o.country} className={o.ok ? 'text-green-700' : 'text-red-600'}>
                    {o.ok ? '✓' : '✗'} {o.country}
                    {o.ok && <span className="text-gray-500"> · 拉取 {o.total} · 更新 {o.updated}</span>}
                    {o.error && <span className="text-red-500"> · {o.error}</span>}
                  </div>
                )) : <div className="text-gray-400">无</div>}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AmazonRatesCard() {
  const [rows, setRows] = useState([]);
  const [edits, setEdits] = useState({});
  const [saving, setSaving] = useState(null);

  // 实时汇率（聚合数据）相关
  const [fxStatus, setFxStatus] = useState(null);
  const [keyInput, setKeyInput] = useState('');
  const [keySet, setKeySet] = useState(false);
  const [keyHint, setKeyHint] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [fxMsg, setFxMsg] = useState('');

  const load = () => { api.get('/admin/country-amazon-rates').then(r => setRows(r.data)); };
  const loadFx = () => {
    api.get('/admin/fx-status').then(r => setFxStatus(r.data));
    api.get('/admin/settings').then(r => {
      setKeySet(!!r.data.juhe_fx_api_key_set);
      setKeyHint(r.data.juhe_fx_api_key_hint || '');
    });
  };
  useEffect(() => { load(); loadFx(); }, []);

  const save = async (country) => {
    const v = Number(edits[country]);
    if (!isFinite(v) || v < 0) return alert('请输入非负数');
    setSaving(country);
    try {
      await api.put(`/admin/country-amazon-rates/${encodeURIComponent(country)}`, { rate: v });
      setEdits(e => { const n = { ...e }; delete n[country]; return n; });
      load();
    } catch (err) {
      alert(err.response?.data?.error || '保存失败');
    } finally { setSaving(null); }
  };

  const saveKey = async () => {
    setSavingKey(true);
    try {
      await api.put('/admin/settings', { juhe_fx_api_key: keyInput.trim() });
      setKeyInput('');
      loadFx();
    } catch (err) {
      alert(err.response?.data?.error || '保存失败');
    } finally { setSavingKey(false); }
  };

  const refreshFx = async () => {
    setRefreshing(true);
    setFxMsg('');
    try {
      const { data } = await api.post('/admin/fx-refresh');
      if (data.ok) {
        setFxMsg('✓ 已更新：' + data.updated.map(u => `${u.currency}=${u.rate}`).join('，'));
      } else {
        const errs = (data.errors || []).map(e => `${e.currency}: ${e.error}`).join('；');
        setFxMsg('✗ ' + (data.error || errs || '拉取失败'));
      }
      load(); loadFx();
    } catch (err) {
      setFxMsg('✗ ' + (err.response?.data?.error || '请求失败'));
    } finally { setRefreshing(false); }
  };

  const fmtTime = (iso) => iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '从未';

  return (
    <div className="bg-white rounded-xl shadow p-5 space-y-4">
      <div className="border-b pb-3">
        <div className="font-semibold">🌐 亚马逊各国汇率（外币 → 人民币）</div>
        <div className="text-xs text-gray-500 mt-1">
          ① 订单管理页计算"亚马逊金额对应的人民币利润"用此汇率。<br/>
          ② <b>分销商采购汇率 = 此汇率 × 1.012</b>（自动加 1.2% 店主汇差），下单时按订单国家自动锁定，不再单独维护采购汇率。<br/>
          店主在订单管理页保存亚马逊金额时，会用<b>当下汇率锁定</b>到该订单；之后改本页汇率不影响已锁定订单。
        </div>
      </div>

      {/* 实时汇率自动拉取（聚合数据，每 6 小时一次） */}
      <div className="border rounded-lg p-3 bg-blue-50 space-y-2">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="text-sm font-medium">
            🔄 实时汇率自动更新
            <span className="text-xs text-gray-500 font-normal ml-2">
              聚合数据 · 每 6 小时自动拉取一次（免费 50 次/天，远够用）
            </span>
          </div>
          <button
            onClick={refreshFx}
            disabled={refreshing || !keySet}
            className={`text-sm px-3 py-1 rounded ${keySet ? 'bg-brand text-white hover:bg-brand-600 shadow-button' : 'bg-gray-200 text-gray-400'} disabled:opacity-60`}
            title={keySet ? '立即拉取最新汇率' : '请先配置 API Key'}
          >
            {refreshing ? '拉取中...' : '立即拉取'}
          </button>
        </div>
        <div className="flex items-end gap-2 flex-wrap">
          <div className="flex-1 min-w-[220px]">
            <label className="text-xs text-gray-500">
              聚合数据 API Key {keySet && <span className="text-green-600">（已配置 {keyHint}）</span>}
            </label>
            <input
              type="password"
              className="field text-sm"
              value={keyInput}
              onChange={e => setKeyInput(e.target.value)}
              placeholder={keySet ? '如需更换请输入新 Key' : '粘贴你申请的 APPKEY'}
              autoComplete="off"
            />
          </div>
          <button
            onClick={saveKey}
            disabled={savingKey || !keyInput.trim()}
            className="text-sm px-3 py-1 rounded bg-gray-700 text-white hover:bg-gray-800 disabled:opacity-50"
          >
            {savingKey ? '保存中...' : '保存 Key'}
          </button>
        </div>
        <div className="text-xs text-gray-500">
          上次更新：{fmtTime(fxStatus?.last_updated_at)}
          {fxStatus && !fxStatus.configured && <span className="text-amber-600 ml-2">· 尚未配置 Key，自动更新未启用</span>}
        </div>
        {fxMsg && <div className={`text-xs ${fxMsg.startsWith('✓') ? 'text-green-600' : 'text-red-600'}`}>{fxMsg}</div>}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {rows.map(r => {
          const isDirty = edits[r.country] !== undefined;
          const display = isDirty ? edits[r.country] : String(r.rate || '');
          return (
            <div key={r.country} className="border rounded p-3 bg-gray-50">
              <div className="text-sm font-medium mb-1">{r.country} <span className="text-xs text-gray-500">({r.currency})</span></div>
              <div className="flex gap-1">
                <input
                  type="number"
                  step="0.0001"
                  min="0"
                  className="field text-sm"
                  value={display}
                  onChange={e => setEdits({ ...edits, [r.country]: e.target.value })}
                  placeholder="未设置"
                />
                <button
                  onClick={() => save(r.country)}
                  disabled={!isDirty || saving === r.country}
                  className={`text-xs px-2 rounded shrink-0 whitespace-nowrap ${isDirty ? 'bg-brand text-white hover:bg-brand-600' : 'bg-gray-200 text-gray-400'}`}
                >
                  {saving === r.country ? '...' : '保存'}
                </button>
              </div>
              {r.rate > 0 && (
                <div className="text-xs text-gray-500 mt-1">
                  1 {r.currency} = {r.rate} CNY<br/>
                  采购 ×1.012 = <b>{(r.rate * 1.012).toFixed(4)}</b>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DropxlAccountsCard() {
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);

  const load = () => {
    setLoading(true);
    api.get('/admin/products/dropxl-accounts')
      .then(r => setAccounts(r.data))
      .finally(() => setLoading(false));
  };
  useEffect(load, []);

  return (
    <div className="bg-white rounded-xl shadow p-5 space-y-4">
      <div className="border-b pb-3">
        <div className="font-semibold">🔑 供应商多国账户</div>
        <div className="text-xs text-gray-500 mt-1">
          供应商每个国家独立账户独立 API Token。配置后可在「商品库存价格管理」用 API 同步按钮拉取该国商品。
          目前已开通的国家填入凭据；未开通的国家留空，开通后再补即可。
        </div>
      </div>
      {loading ? (
        <div className="text-gray-400 text-sm">加载中...</div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {accounts.map(a => (
            <div key={a.country} className={`border rounded p-3 ${a.has_token ? 'border-green-200 bg-green-50/30' : 'border-gray-200'}`}>
              <div className="flex justify-between items-center mb-1">
                <div className="font-medium">🌐 {a.country}</div>
                {a.has_token ? (
                  <span className="badge bg-green-100 text-green-700">已配置</span>
                ) : (
                  <span className="badge bg-gray-100 text-gray-500">未配置</span>
                )}
              </div>
              <div className="text-xs text-gray-600 mb-2 truncate">
                {a.email || '邮箱：—'}
              </div>
              {a.last_test_at && (
                <div className={`text-xs mb-2 ${a.last_test_ok ? 'text-green-600' : 'text-red-500'}`}>
                  {a.last_test_ok ? '✓ 上次验证通过' : '✗ ' + (a.last_test_error || '验证失败')}
                  <span className="text-gray-400 ml-1">{new Date(a.last_test_at).toLocaleString()}</span>
                </div>
              )}
              <button onClick={() => setEditing(a)} className="btn btn-ghost border text-xs py-1">
                {a.has_token ? '编辑 / 重置' : '配置凭据'}
              </button>
            </div>
          ))}
        </div>
      )}
      {editing && <AccountEditor account={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}

function AccountEditor({ account, onClose, onSaved }) {
  const [email, setEmail] = useState(account.email || '');
  const [token, setToken] = useState('');
  const [baseUrl, setBaseUrl] = useState(account.base_url || '');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);

  const save = async () => {
    if (!email || !token) return alert('邮箱和 token 必填');
    setSaving(true);
    try {
      await api.put(`/admin/products/dropxl-accounts/${encodeURIComponent(account.country)}`, {
        email, token, base_url: baseUrl || undefined, enabled: true,
      });
      onSaved();
    } catch (e) {
      alert(e.response?.data?.error || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    // 先保存再测试（因为测试用 DB 里的凭据）
    if (!email || !token) return alert('请先填好邮箱和 token');
    setTesting(true);
    setTestResult(null);
    try {
      await api.put(`/admin/products/dropxl-accounts/${encodeURIComponent(account.country)}`, {
        email, token, base_url: baseUrl || undefined, enabled: true,
      });
      const r = await api.post(`/admin/products/dropxl-accounts/${encodeURIComponent(account.country)}/test`);
      setTestResult(r.data);
    } catch (e) {
      setTestResult({ ok: false, error: e.response?.data?.error || e.message });
    } finally {
      setTesting(false);
    }
  };

  const remove = async () => {
    if (!confirm(`确认删除 ${account.country} 的供应商凭据？`)) return;
    await api.delete(`/admin/products/dropxl-accounts/${encodeURIComponent(account.country)}`);
    onSaved();
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl w-full max-w-md">
        <div className="border-b p-4 flex justify-between items-center">
          <div className="font-semibold">配置 {account.country} 供应商凭据</div>
          <button onClick={onClose} className="text-gray-400 text-xl leading-none">×</button>
        </div>
        <div className="p-5 space-y-3 text-sm">
          <div>
            <label className="text-xs text-gray-500">客户邮箱（供应商登录邮箱）</label>
            <input className="field" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" />
          </div>
          <div>
            <label className="text-xs text-gray-500">API Token</label>
            <input className="field" type="password" value={token} onChange={e => setToken(e.target.value)} placeholder={account.has_token ? '已有 token，留空则保留原值；填入新值会覆盖' : '从供应商后台复制'} />
          </div>
          <div>
            <label className="text-xs text-gray-500">Base URL（可选，留空使用默认）</label>
            <input className="field" value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="留空使用默认" />
          </div>
          {testResult && (
            <div className={`text-xs p-2 rounded ${testResult.ok ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-700'}`}>
              {testResult.ok
                ? `✓ 验证通过：拉取到 ${testResult.sample_count} 条样本商品`
                : `✗ 验证失败：${testResult.error || '未知错误'}${testResult.status ? ` (HTTP ${testResult.status})` : ''}`}
            </div>
          )}
        </div>
        <div className="border-t p-4 flex justify-between gap-2">
          {account.has_token ? (
            <button onClick={remove} className="text-red-500 text-sm">删除</button>
          ) : <div />}
          <div className="flex gap-2">
            <button onClick={test} disabled={testing} className="btn btn-ghost border text-sm">
              {testing ? '测试中...' : '🧪 测试连接'}
            </button>
            <button onClick={save} disabled={saving} className="btn btn-primary text-sm">
              {saving ? '保存中...' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// DropHR（HomeRoots）API：Personal Access Token 只写不读（只显示末 4 位）；产品 + 订单状态自动同步
function HomerootsCard() {
  const [cfg, setCfg] = useState(null);
  const [f, setF] = useState({ token: '', base_url: '', category_ids: '', statuses: '', enabled: false });
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);
  const load = () => api.get('/homeroots/admin/config').then(r => {
    setCfg(r.data);
    setF(p => ({ ...p, base_url: r.data.base_url, category_ids: r.data.category_ids, statuses: r.data.statuses, enabled: r.data.enabled }));
  }).catch(e => setMsg({ ok: false, text: e.response?.data?.error || '读取配置失败' }));
  useEffect(() => { load(); }, []);
  // 同步进行中每 5 秒刷新一次进度
  useEffect(() => {
    if (!cfg?.sync?.running) return;
    const t = setTimeout(() => api.get('/homeroots/admin/config').then(r => setCfg(r.data)).catch(() => {}), 5000);
    return () => clearTimeout(t);
  }, [cfg]);

  const run = async (kind, fn) => {
    setBusy(kind); setMsg(null);
    try { await fn(); } catch (e) { setMsg({ ok: false, text: e.response?.data?.error || '操作失败' }); } finally { setBusy(''); }
  };
  const save = () => run('save', async () => {
    const { data } = await api.put('/homeroots/admin/config', { ...f, token: f.token.trim() || undefined });
    setF(p => ({ ...p, token: '' }));
    setCfg(c => ({ ...c, ...data }));
    setMsg({ ok: true, text: '已保存' });
  });
  const test = () => run('test', async () => {
    const { data } = await api.post('/homeroots/admin/test');
    setMsg(data.ok
      ? { ok: true, text: `✓ 连接成功：要同步 ${data.categories} 个分类；分类「${data.category?.name || data.category?.id}」${data.status} 等级有 ${data.total ?? '?'} 个产品${data.sample ? `，例如「${data.sample}」` : ''}` }
      : { ok: false, text: `✗ ${data.error}` });
  });
  const sync = () => run('sync', async () => { await api.post('/homeroots/admin/sync'); await load(); setMsg({ ok: true, text: '已开始同步' }); });

  if (!cfg) return <div className="bg-white rounded-xl shadow p-5 text-sm text-gray-400">{msg ? msg.text : '加载中...'}</div>;
  const s = cfg.sync || {};
  const last = s.last;
  return (
    <div className="bg-white rounded-xl shadow p-5 space-y-4">
      <div className="border-b pb-3">
        <div className="font-semibold">🏠 DropHR（HomeRoots）API</div>
        <div className="text-xs text-gray-500 mt-1">
          填 HomeRoots 给的 Personal Access Token 后，产品会同步到「产品展示 → DropHR」（只有美国）。
          分销商下单时 SKU 填 HR 开头的编号；确认采购时订单自动推送到 HomeRoots，之后自动同步发货状态和跟踪号。
        </div>
      </div>
      <div className="grid sm:grid-cols-2 gap-3 text-sm">
        <label className="space-y-1 sm:col-span-2">
          <span className="text-xs text-gray-500">Personal Access Token {cfg.has_token ? `（已配置，尾号 ${cfg.token_tail}；留空不修改）` : '（未配置）'}</span>
          <input type="password" autoComplete="new-password" className="field" value={f.token} onChange={e => setF({ ...f, token: e.target.value })}
            placeholder={cfg.has_token ? '••••••••' : '粘贴 Token'} />
        </label>
        <label className="space-y-1">
          <span className="text-xs text-gray-500">API 地址</span>
          <input className="field" value={f.base_url} onChange={e => setF({ ...f, base_url: e.target.value })} placeholder={cfg.default_base_url} />
        </label>
        <label className="space-y-1">
          <span className="text-xs text-gray-500">只同步这些分类 ID（可空 = HomeRoots 全部分类；多个用逗号隔开）</span>
          <input className="field" value={f.category_ids} onChange={e => setF({ ...f, category_ids: e.target.value })} placeholder="空 = 全部" />
        </label>
        <label className="space-y-1">
          <span className="text-xs text-gray-500">只同步这些产品等级（可空：basic / bronze / silver / gold / platinum / diamond）</span>
          <input className="field" value={f.statuses} onChange={e => setF({ ...f, statuses: e.target.value })} placeholder="空 = 全部" />
        </label>
        <label className="flex items-center gap-2 self-end pb-2 cursor-pointer">
          <input type="checkbox" checked={f.enabled} onChange={e => setF({ ...f, enabled: e.target.checked })} />
          <span>自动同步（每次跑完隔 30 分钟再跑）</span>
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button onClick={save} disabled={!!busy} className="btn btn-primary text-sm">{busy === 'save' ? '保存中...' : '保存'}</button>
        <button onClick={test} disabled={!!busy || !cfg.has_token} className="btn btn-secondary text-sm">{busy === 'test' ? '测试中...' : '测试连接'}</button>
        <button onClick={sync} disabled={!!busy || !cfg.has_token || !!s.running} className="btn btn-secondary text-sm">
          {s.running ? '同步中...' : '立即同步'}
        </button>
      </div>
      {msg && <div className={`text-sm ${msg.ok ? 'text-green-700' : 'text-red-600'}`}>{msg.text}</div>}
      <div className="text-xs text-gray-500 space-y-1 border-t pt-3">
        <div>已同步产品 {s.total || 0} 个，有库存 {s.in_stock || 0} 个</div>
        {s.running && <HrRunning r={s.running} />}
        {last && (
          <div className={last.ok ? '' : 'text-red-600'}>
            上次同步 {new Date(last.finished_at).toLocaleString()}：
            {last.ok ? hrSyncSummary(last) : `失败：${last.error}`}
            {last.orders?.checked ? `；订单状态 ${last.orders.checked} 单` : ''}
          </div>
        )}
        <div className="text-gray-400">
          价格库存按需更新：有库存的每 2 小时、缺货的每天、HomeRoots 查不到的每 3 天查一次，没到期的不重复查；产品列表每 24 小时翻一轮，和价格库存同时进行。
          每次同步最多 1.5 小时，没做完的下次接着做（第一次要补查的多，会分几次做完）。
        </div>
      </div>
    </div>
  );
}

// DropHR 同步中：产品列表和价格库存同时跑，各自的进度 + 速度（homerootsJobs.js 的 job）
function HrRunning({ r }) {
  const l = r.list;
  const inv = r.inventory;
  return (
    <div className="text-brand space-y-0.5">
      {!l && !inv && <div>同步中：准备中…</div>}
      {l && (
        <div>
          同步中 · 产品列表：{l.finished ? '这次的已翻完' : `已翻完 ${l.done} / ${l.combos ?? '?'} 组分类 × 等级`}（这次取了 {l.seen} 个）
        </div>
      )}
      {inv && (
        <div>
          同步中 · 价格库存：已更新 {inv.checked} 个{inv.missing ? `（${inv.missing} 个 HomeRoots 查不到）` : ''}
          {inv.due != null ? `，还有 ${inv.due} 个该更新` : ''}{inv.failed ? `，失败 ${inv.failed} 个` : ''}
        </div>
      )}
      {r.rate != null && (
        <div className="text-gray-500">速度 {r.rate} 次/分钟 · 平均每次 {r.avg_ms != null ? (r.avg_ms / 1000).toFixed(1) : '?'} 秒 · 同时 {r.concurrency} 个请求</div>
      )}
    </div>
  );
}

// DropHR 上次同步结果（server/workers/homerootsSync.js 的 done 结果）
function hrSyncSummary(last) {
  const parts = [];
  if (last.list_skipped) {
    const hours = Math.max(1, Math.round((Date.now() - Date.parse(last.list_done_at)) / 3600000));
    parts.push(`产品列表 ${hours} 小时前刚翻完一轮，这次没重翻`);
  } else {
    let t = `产品列表这次取了 ${last.products} 个，分类 × 等级 已翻完 ${last.combos_done ?? '?'} / ${last.combos} 组`;
    if (last.list_closed) t += last.complete ? '（这一轮全部翻完）' : `（这一轮结束，${last.gave_up} 组多次失败已放弃）`;
    else if (last.combos_done != null) t += '（下次接着翻）';
    if (last.list_failed) t += `，${last.list_failed} 组这次失败、下次再试`;
    parts.push(t);
  }
  let inv = `价格库存更新了 ${last.checked} 个`;
  if (last.missing) inv += `，${last.missing} 个 HomeRoots 查不到（按缺货）`;
  if (last.failed) inv += `，失败 ${last.failed} 个`;
  inv += last.remaining ? `，还有 ${last.remaining} 个下次接着查` : '，到期的都更新完了';
  parts.push(inv);
  if (last.zeroed) parts.push(`${last.zeroed} 个已下架清 0`);
  if (last.minutes != null) {
    parts.push(`用时 ${last.minutes} 分钟，${last.requests} 次请求（平均每次 ${last.avg_ms != null ? (last.avg_ms / 1000).toFixed(1) : '?'} 秒，`
      + `最多同时 ${last.max_concurrency} 个${last.throttled ? `，被限速 ${last.throttled} 次` : ''}）`);
  }
  return parts.join('；');
}

// 外观专利检测（月亮树）API Key：只写不读，接口只返回末 4 位
function PatentApiCard() {
  const [cfg, setCfg] = useState(null);
  const [f, setF] = useState({ key: '', base_url: '' });
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);
  useEffect(() => {
    api.get('/patent/admin/config').then(r => { setCfg(r.data); setF(p => ({ ...p, base_url: r.data.base_url })); })
      .catch(e => setMsg({ ok: false, text: e.response?.data?.error || '读取配置失败' }));
  }, []);

  const run = async (kind, fn) => {
    setBusy(kind); setMsg(null);
    try { await fn(); } catch (e) { setMsg({ ok: false, text: e.response?.data?.error || '操作失败' }); } finally { setBusy(''); }
  };
  const save = () => run('save', async () => {
    const { data } = await api.put('/patent/admin/config', { base_url: f.base_url, key: f.key.trim() || undefined });
    setF(p => ({ ...p, key: '' }));
    setCfg(data);
    setMsg({ ok: true, text: '已保存' });
  });
  const test = () => run('test', async () => {
    const { data } = await api.post('/patent/admin/test');
    setMsg(data.ok
      ? { ok: true, text: `✓ 连接成功：积分余额 ${data.balance ?? '?'}${data.today?.remaining != null ? `，今天还能用 ${data.today.remaining}` : ''}` }
      : { ok: false, text: `✗ ${data.error}` });
  });

  if (!cfg) return <div className="bg-white rounded-xl shadow p-5 text-sm text-gray-400">{msg ? msg.text : '加载中...'}</div>;
  return (
    <div className="bg-white rounded-xl shadow p-5 space-y-4">
      <div className="border-b pb-3">
        <div className="font-semibold">🛡️ 外观专利检测（月亮树）</div>
        <div className="text-xs text-gray-500 mt-1">
          填月亮树的 API Key 后，管理员可以在 DropLJ / DropHR 商品详情页用主图检索该国家的外观专利（每次扣月亮树 200 积分）。
          结果按商品保存，分销商打开详情页也能看到。
        </div>
      </div>
      <div className="grid sm:grid-cols-2 gap-3 text-sm">
        <label className="space-y-1">
          <span className="text-xs text-gray-500">API Key {cfg.has_key ? `（已配置，尾号 ${cfg.key_tail}；留空不修改）` : '（未配置）'}</span>
          <input type="password" autoComplete="new-password" className="field" value={f.key} onChange={e => setF({ ...f, key: e.target.value })}
            placeholder={cfg.has_key ? '••••••••' : '粘贴 API Key'} />
        </label>
        <label className="space-y-1">
          <span className="text-xs text-gray-500">API 地址</span>
          <input className="field" value={f.base_url} onChange={e => setF({ ...f, base_url: e.target.value })} placeholder={cfg.default_base_url} />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button onClick={save} disabled={!!busy} className="btn btn-primary text-sm">{busy === 'save' ? '保存中...' : '保存'}</button>
        <button onClick={test} disabled={!!busy || !cfg.has_key} className="btn btn-secondary text-sm">{busy === 'test' ? '测试中...' : '测试连接'}</button>
      </div>
      {msg && <div className={`text-sm ${msg.ok ? 'text-green-700' : 'text-red-600'}`}>{msg.text}</div>}
      <div className="text-xs text-gray-500 border-t pt-3">已检测 {cfg.checks?.total || 0} 个商品（已出结果 {cfg.checks?.done || 0} 个）</div>
    </div>
  );
}
