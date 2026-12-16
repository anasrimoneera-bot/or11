// 用户单独加价：分销商价格 = 原价 × (1+增值税%) × (1+国家加价%) × (1+用户加价%)。
// 用户加价% 只有 BOSS 能设、管理员可开关；没设或没开 = 0。只在服务端用于算价，绝不返回给分销商。
const db = require('./db');

const Q_USER_MARKUP = db.prepare('SELECT user_markup_pct, user_markup_enabled FROM users WHERE id = ?');

// 该用户当前生效的加价%（没开 / 没设 → 0）
function userMarkupPct(userId) {
  if (!userId) return 0;
  const r = Q_USER_MARKUP.get(userId);
  if (!r || !r.user_markup_enabled) return 0;
  const v = Number(r.user_markup_pct);
  return isFinite(v) && v > 0 ? v : 0;
}

function userMarkupFactor(userId) {
  return 1 + userMarkupPct(userId) / 100;
}

// 国家加价% 与用户加价% 合成一个订单上记的加价%：(1+c)(1+u)-1。
// 订单的 markup_pct 存合成值，管理员确认 / 改价时按它重算，与分销商当时看到的价格一致。
function combinedMarkupPct(countryPct, userPct) {
  const v = ((1 + (Number(countryPct) || 0) / 100) * (1 + (Number(userPct) || 0) / 100) - 1) * 100;
  return Math.round(v * 1e4) / 1e4;
}

module.exports = { userMarkupPct, userMarkupFactor, combinedMarkupPct };
