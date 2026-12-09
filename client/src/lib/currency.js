// 钱包币种：人民币 + 外币 USD/GBP/EUR（各币种余额独立，不可互换）
export const WALLET_CURRENCIES = ['CNY', 'USD', 'GBP', 'EUR'];
export const FX_CURRENCIES = ['USD', 'GBP', 'EUR'];
export const CURRENCY_SYMBOL = { CNY: '¥', USD: '$', GBP: '£', EUR: '€', PLN: 'zł' };
export const CURRENCY_LABEL = { CNY: '人民币', USD: '美元', GBP: '英镑', EUR: '欧元' };
// fmtMoney('USD', -3.5) → '-$3.50'；signed=true 时正数带 '+'
export function fmtMoney(currency, amount, signed = false) {
  const n = Number(amount) || 0;
  const sign = n < 0 ? '-' : (signed && n > 0 ? '+' : '');
  return `${sign}${CURRENCY_SYMBOL[currency || 'CNY'] || ''}${Math.abs(n).toFixed(2)}`;
}
