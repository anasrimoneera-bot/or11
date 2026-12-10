import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import api from '../api';

// BOSS 充值审核强制提醒：
//  · 有待审核的充值申请时，除「充值审核」页外整个后台被弹窗挡住，只能点「去审核」
//  · 没开浏览器 / 手机推送时顶部常驻提示开启（手机 Chrome 关着网页也能收到，由 /sw.js 显示）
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
      {perm !== 'granted' && (
        <div className="bg-amber-50 border-b border-amber-200 text-amber-800 text-sm px-3 md:px-6 py-2 flex items-center gap-2 flex-wrap">
          <span>🔔 {perm === 'unsupported'
            ? '当前浏览器不支持推送通知，充值审核提醒只能在打开后台时看到。手机请用 Chrome 打开（iPhone 需先「添加到主屏幕」）。'
            : perm === 'denied'
              ? '通知已被浏览器禁止，收不到充值审核提醒。请在地址栏左侧「网站设置」里允许通知后刷新页面。'
              : '开启通知后，有充值申请时手机 / 电脑会立即提醒（网页关着也能收到）。'}</span>
          {perm === 'default' && (
            <button onClick={enable} disabled={busy} className="btn btn-primary text-xs py-1 px-2 disabled:opacity-50">
              {busy ? '开启中…' : '开启通知'}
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
