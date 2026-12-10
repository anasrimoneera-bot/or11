// BOSS 强制提醒：充值申请待审核时推送到 BOSS 已开启通知的浏览器 / 手机（Web Push，Chrome 手机端也能收到）。
//  · 分销商提交充值申请时立即推送一次
//  · 还有待审核的申请时，每 30 分钟再推送一次，直到全部审核完
// VAPID 密钥首次使用时自动生成，存 settings 表；推送是异步网络请求，不阻塞主进程。
const webpush = require('web-push');
const db = require('./db');

const REMIND_MS = 30 * 60 * 1000;
const Q_SET = db.prepare('SELECT value FROM settings WHERE key = ?');
const PUT_SET = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');

let vapid = null;
function getVapid() {
  if (vapid) return vapid;
  let pub = Q_SET.get('vapid_public')?.value;
  let priv = Q_SET.get('vapid_private')?.value;
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    pub = k.publicKey; priv = k.privateKey;
    PUT_SET.run('vapid_public', pub);
    PUT_SET.run('vapid_private', priv);
  }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://erp.b2bsxlj.com', pub, priv);
  vapid = { publicKey: pub };
  return vapid;
}

const Q_PENDING = db.prepare("SELECT COUNT(*) AS c, SUM(amount) AS s FROM recharge_requests WHERE status = 'pending'");
const pendingRecharges = () => Q_PENDING.get().c;

const Q_OWNER_SUBS = db.prepare(`SELECT s.id, s.endpoint, s.p256dh, s.auth FROM push_subscriptions s
  JOIN users u ON u.id = s.user_id WHERE u.is_owner = 1`);
const DEL_SUB = db.prepare('DELETE FROM push_subscriptions WHERE id = ?');

async function pushToOwners(payload) {
  getVapid();
  const subs = Q_OWNER_SUBS.all();
  const body = JSON.stringify(payload);
  let sent = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body,
        { TTL: 24 * 3600, urgency: 'high', topic: payload.tag || undefined });
      sent++;
    } catch (e) {
      // 404 / 410：用户取消了通知或换了浏览器，订阅作废
      if (e.statusCode === 404 || e.statusCode === 410) DEL_SUB.run(s.id);
      else console.error('[push] 发送失败', e.statusCode || '', e.body || e.message);
    }
  }));
  return { subs: subs.length, sent };
}

// 有待审核的充值申请就推送；extra = 刚提交的那条申请的说明
function notifyRecharges(extra = '') {
  const n = pendingRecharges();
  if (!n) return Promise.resolve({ subs: 0, sent: 0 });
  return pushToOwners({
    title: `🧾 ${n} 条充值申请待审核`,
    body: extra ? `${extra}\n请尽快到「充值审核」处理` : '请尽快到「充值审核」处理',
    url: '/admin/recharges',
    tag: 'recharge-pending',
  }).catch(e => { console.error('[push] 推送失败', e.message); return { subs: 0, sent: 0 }; });
}

let timer = null;
function startReminder() {
  if (timer) return;
  timer = setInterval(() => { notifyRecharges(); }, REMIND_MS);
  timer.unref?.();
}

module.exports = { getVapid, pushToOwners, notifyRecharges, pendingRecharges, startReminder };
