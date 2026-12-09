// 多币种钱包：人民币余额在 user_balance（沿用旧表），外币 USD/GBP/EUR 在 user_fx_balance。
// 各币种余额独立、不可互换；每次变动都在 balance_records 记一笔（带 currency）。
// 调用方负责把 changeBalance 放进 db.transaction，保证余额与流水一致。
const db = require('./db');

const FX_CURRENCIES = ['USD', 'GBP', 'EUR'];
const WALLET_CURRENCIES = ['CNY', ...FX_CURRENCIES];
const SYMBOL = { CNY: '¥', USD: '$', GBP: '£', EUR: '€' };

const Q_CNY = db.prepare('SELECT balance FROM user_balance WHERE user_id = ?');
const INS_CNY = db.prepare('INSERT OR IGNORE INTO user_balance (user_id, balance) VALUES (?, 0)');
const UPD_CNY = db.prepare('UPDATE user_balance SET balance = ? WHERE user_id = ?');
const Q_FX = db.prepare('SELECT balance FROM user_fx_balance WHERE user_id = ? AND currency = ?');
const UPSERT_FX = db.prepare(`
  INSERT INTO user_fx_balance (user_id, currency, balance) VALUES (?, ?, ?)
  ON CONFLICT(user_id, currency) DO UPDATE SET balance = excluded.balance
`);
const Q_FX_ALL = db.prepare('SELECT currency, balance FROM user_fx_balance WHERE user_id = ?');
const INS_REC = db.prepare(`
  INSERT INTO balance_records (user_id, type, amount, balance_after, description, related_order, currency)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const Q_COUNTRY_CUR = db.prepare('SELECT currency FROM country_amazon_rate WHERE country = ?');

function getBalance(userId, currency) {
  if (currency === 'CNY') return Q_CNY.get(userId)?.balance || 0;
  return Q_FX.get(userId, currency)?.balance || 0;
}

// { CNY, USD, GBP, EUR }
function getBalances(userId) {
  const out = { CNY: Q_CNY.get(userId)?.balance || 0, USD: 0, GBP: 0, EUR: 0 };
  for (const r of Q_FX_ALL.all(userId)) if (FX_CURRENCIES.includes(r.currency)) out[r.currency] = r.balance;
  return out;
}

// amount 正数=入账、负数=扣款；返回变动后余额
function changeBalance(userId, currency, amount, type, description, relatedOrder = null) {
  if (!WALLET_CURRENCIES.includes(currency)) throw Object.assign(new Error(`不支持的币种: ${currency}`), { status: 400 });
  const newBal = getBalance(userId, currency) + amount;
  if (currency === 'CNY') { INS_CNY.run(userId); UPD_CNY.run(newBal, userId); }
  else UPSERT_FX.run(userId, currency, newBal);
  INS_REC.run(userId, type, amount, newBal, description, relatedOrder, currency);
  return newBal;
}

// 订单国家对应的原币；只有 USD/GBP/EUR 可用外币支付（如波兰 PLN 只能人民币付）
function orderCurrency(country) {
  return Q_COUNTRY_CUR.get(country)?.currency || null;
}

// 校验付款币种：CNY 或该订单国家的原币（须为支持的外币）
function resolvePayCurrency(country, payCurrency) {
  const cur = String(payCurrency || 'CNY').toUpperCase();
  if (cur === 'CNY') return 'CNY';
  const native = orderCurrency(country);
  if (!FX_CURRENCIES.includes(cur) || cur !== native) {
    throw Object.assign(new Error(`该订单只能用人民币或订单原币（${FX_CURRENCIES.includes(native) ? native : '无可用外币'}）支付`), { status: 400 });
  }
  return cur;
}

const fmt = (currency, amount) => `${SYMBOL[currency] || ''}${Math.abs(amount).toFixed(2)}`;
// refundOrderBalance 的返回值 { CNY: 12, USD: 3 } → '¥12.00、$3.00'（无退款为空串）
const fmtMulti = (byCurrency) => Object.entries(byCurrency || {}).map(([c, a]) => fmt(c, a)).join('、');

module.exports = {
  FX_CURRENCIES, WALLET_CURRENCIES, SYMBOL,
  getBalance, getBalances, changeBalance, orderCurrency, resolvePayCurrency, fmt, fmtMulti,
};
