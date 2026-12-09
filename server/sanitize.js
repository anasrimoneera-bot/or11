// 报错信息里一律去掉供应商品牌字样 vidaXL（供应商返回的报错常带商品名，如 "Product vidaXL Door ... is not available"）。
// 只处理报错类字段，商品名等正常数据不动。
const BRAND_RE = /vida\s*-?\s*xl/gi;

function stripBrand(s) {
  if (typeof s !== 'string' || !BRAND_RE.test(s)) return s;
  BRAND_RE.lastIndex = 0;
  return s.replace(BRAND_RE, '').replace(/[ \t]{2,}/g, ' ').replace(/ +([,.:;)）])/g, '$1').trim();
}

// 报错类字段名：error / errors / dropxl_push_error / reason / message / msg ...
const ERROR_KEY_RE = /err|reason|message|msg/i;

// 深度遍历响应体，只清理报错类字段（含其下的数组/对象里的字符串）
function scrubErrors(body, inError = false, depth = 0) {
  if (depth > 8 || body == null) return body;
  if (typeof body === 'string') return inError ? stripBrand(body) : body;
  if (Array.isArray(body)) {
    for (let i = 0; i < body.length; i++) body[i] = scrubErrors(body[i], inError, depth + 1);
    return body;
  }
  if (typeof body === 'object') {
    for (const k of Object.keys(body)) body[k] = scrubErrors(body[k], inError || ERROR_KEY_RE.test(k), depth + 1);
  }
  return body;
}

module.exports = { stripBrand, scrubErrors };
