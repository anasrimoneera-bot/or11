import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import api from '../api';

// BOSS 充值审核强制提醒：
//  · 有待审核的充值申请时，除「充值审核」页外整个后台被弹窗挡住，只能点「去审核」
//  · 手机提醒靠邮件（国内手机 Chrome 连不上谷歌推送）：邮箱 / SMTP 没配好时顶部常驻提示
//  · 电脑浏览器可另外开启推送通知（由 /sw.js 显示）
const POLL_MS = 30000;
const supported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function urlB64ToUint8(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

// 注册 Service Worker + 订阅推送 + 交给服务器（已授权时静默同步，换了订阅也能更新）
async function subscribePush() {
  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    const { data } = await api.get('/admin/push/key');
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(data.publicKey) });
  }
  await api.post('/admin/push/subscribe', { subscription: sub.toJSON() });
}

export default function RechargeAlert() {
  const nav = useNavigate();
  const { pathname } = useLocation();
  const [pending, setPending] = useState(0);
  const [perm, setPerm] = useState(() => (supported() ? Notification.permission : 'unsupported'));
  const [busy, setBusy] = useState(false);
  const [mail, setMail] = useState(null);
  const [testing, setTesting] = useState(false);
  useEffect(() => { api.get('/admin/recharges/alert-status').then(r => setMail(r.data)).catch(() => {}); }, [pathname]);
  const testMail = async () => {
    setTesting(true);
    try {
      const { data } = await api.post('/admin/recharges/alert-test');
      alert(`测试邮件已发出（${data.mailed} 个邮箱），请在手机邮箱 App 里查收`);
    } catch (e) {
      alert(e.response?.data?.error || '发送失败');
    } finally {
      setTesting(false);
    }
  };

  useEffect(() => {
    let stop = false;
    const load = () => api.get('/admin/recharges/pending-count')
      .then(r => { if (!stop) setPending(r.data.pending || 0); }).catch(() => {});
    load();
    const t = setInterval(load, POLL_MS);
    const onVis = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { stop = true; clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  }, [pathname]);

  // 已授权：每次打开静默同步订阅
  useEffect(() => { if (perm === 'granted') subscribePush().catch(() => {}); }, [perm]);

  const enable = async () => {
    setBusy(true);
    try {
      const p = await Notification.requestPermission();
      setPerm(p);
      if (p !== 'granted') return alert('通知被拒绝了。请在浏览器地址栏左侧的「网站设置」里把「通知」改成允许，再回来点「开启通知」。');
      await subscribePush();
      const { data } = await api.post('/admin/push/test');
      alert(data.sent ? '已开启。应该马上会收到一条测试通知' : '已开启，但测试通知没发出去，请稍后重试');
    } catch (e) {
      const msg = e.response?.data?.error || e.message || '';
      if (/push service|AbortError|Registration failed/i.test(msg) || e.name === 'AbortError') {
        alert('开启失败：手机连不上谷歌推送服务。\n\nChrome 的推送通知要经过谷歌服务器，国内网络连不上，或者手机没有谷歌服务（华为 / 小米 / OPPO / vivo 等国行手机）都会这样，网站这边修不了。\n\n电脑上的 Chrome 一般可以；手机请改用其它提醒方式。');
      } else {
        alert('开启失败：' + msg);
      }
    } finally {
      setBusy(false);
    }
  };

  const onReviewPage = pathname.startsWith('/admin/recharges');
  return (
    <>
      {mail && (!mail.smtp || !mail.emails.length) && (
        <div className="bg-amber-50 border-b border-amber-200 text-amber-800 text-sm px-3 md:px-6 py-2">
          📧 充值审核的手机提醒走邮件，现在还发不出去：
          {!mail.emails.length && <> 请在 <Link to="/profile" className="underline font-medium">个人资料</Link> 填写邮箱</>}
          {!mail.emails.length && !mail.smtp && '；'}
          {!mail.smtp && <> 请在 <Link to="/admin/settings" className="underline font-medium">系统设置</Link> 配置 SMTP 邮件</>}
          。手机装 QQ 邮箱等 App 并打开新邮件通知即可收到提醒。
          {perm === 'default' && (
            <button onClick={enable} disabled={busy} className="ml-2 btn btn-ghost border text-xs py-1 px-2 disabled:opacity-50">
              {busy ? '开启中…' : '🔔 开启电脑浏览器通知'}
            </button>
          )}
        </div>
      )}
      {mail?.smtp && mail.emails.length > 0 && onReviewPage && (
        <div className="bg-green-50 border-b border-green-200 text-green-800 text-sm px-3 md:px-6 py-2 flex items-center gap-2 flex-wrap">
          <span>📧 有充值申请时会发邮件到 {mail.emails.join('、')}（待审核期间每 30 分钟一次）</span>
          <button onClick={testMail} disabled={testing} className="btn btn-ghost border text-xs py-1 px-2 disabled:opacity-50">
            {testing ? '发送中…' : '发测试邮件'}
          </button>
          {perm === 'default' && (
            <button onClick={enable} disabled={busy} className="btn btn-ghost border text-xs py-1 px-2 disabled:opacity-50"
              title="电脑上的 Chrome 可以开启；国内手机一般连不上谷歌推送服务">
              {busy ? '开启中…' : '🔔 开启电脑浏览器通知'}
            </button>
          )}
        </div>
      )}
      {pending > 0 && !onReviewPage && (
        <div className="fixed inset-0 z-[100] bg-black/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl p-6 w-full max-w-sm text-center space-y-4">
            <div className="text-5xl">🧾</div>
            <div className="text-lg font-bold">有 {pending} 条充值申请待审核</div>
            <div className="text-sm text-gray-500">审核完所有充值申请后才能继续使用其它功能</div>
            <button className="btn btn-primary w-full py-2" onClick={() => nav('/admin/recharges')}>去审核</button>
          </div>
        </div>
      )}
    </>
  );
}
