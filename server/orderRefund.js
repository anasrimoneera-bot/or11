// 订单取消 / 删除时把该订单在余额里的「净扣款」退回给下单用户。
// 净扣款 = balance_records 里 related_order 为该订单号的所有记录之和（采购扣款为负、售后退款等为正），
// 按币种分别计算（人民币 / 外币各自原路退回），所以已部分退过的只退剩余部分；重复调用不会重复退款。
const db = require('./db');
const { changeBalance } = require('./wallet');

const Q_NET = db.prepare(`
  SELECT currency, IFNULL(SUM(amount), 0) AS s FROM balance_records
  WHERE related_order = ? GROUP BY currency
`);

// order 需含 user_id、order_no；返回 { 币种: 退回金额 }（无需退款时为空对象）
const refundOrderBalance = db.transaction((order, reason) => {
  const refunded = {};
  for (const { currency, s } of Q_NET.all(order.order_no)) {
    const refund = s < 0 ? Math.round(-s * 100) / 100 : 0;
    if (refund <= 0) continue;
    changeBalance(order.user_id, currency, refund, '退款', `${reason} - ${order.order_no}`, order.order_no);
    refunded[currency] = refund;
  }
  return refunded;
});

module.exports = { refundOrderBalance };
