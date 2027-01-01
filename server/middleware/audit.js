const db = require('../db');

const ACTIONS = [
  // 用户管理
  { re: /^POST \/users$/, action: '创建分销商', target: 'user' },
  { re: /^PUT \/users\/(\d+)$/, action: '编辑分销商资料', target: 'user' },
  { re: /^POST \/users\/(\d+)\/reset-password$/, action: '重置分销商密码', target: 'user' },
  { re: /^PUT \/users\/(\d+)\/expiry$/, action: '设置账户有效期', target: 'user' },
  { re: /^PUT \/users\/(\d+)\/markup$/, action: '设置用户加价%', target: 'user' },
  { re: /^PUT \/users\/(\d+)\/markup-enabled$/, action: '开关用户加价', target: 'user' },
  { re: /^POST \/users\/(\d+)\/balance$/, action: '调整分销商余额', target: 'user' },
  { re: /^POST \/recharges\/\d+\/approve$/, action: '通过充值申请', target: 'user' },
  { re: /^POST \/recharges\/\d+\/reject$/, action: '驳回充值申请', target: 'user' },
  // 订单
  { re: /^POST \/orders\/(\d+)\/confirm$/, action: '确认采购订单（扣款）', target: 'order' },
  { re: /^POST \/orders\/manual$/, action: '手工新增订单', target: 'order' },
  { re: /^DELETE \/orders\/(\d+)$/, action: '删除订单', target: 'order' },
  { re: /^PUT \/orders\/(\d+)\/shipping$/, action: '修改收货地址', target: 'order' },
  { re: /^POST \/orders\/(\d+)\/push-dropxl$/, action: '重试推送供应商', target: 'order' },
  { re: /^POST \/orders\/(\d+)\/reject$/, action: '驳回订单', target: 'order' },
  { re: /^PUT \/orders\/(\d+)$/, action: '编辑订单', target: 'order' },
  { re: /^POST \/orders\/(\d+)\/recompute-cny$/, action: '按当前汇率重算采购¥', target: 'order' },
  { re: /^POST \/orders\/recompute-cny-missing$/, action: '一键补算采购¥(零值单)', target: 'order' },
  { re: /^PUT \/orders\/(\d+)\/paypal-rate$/, action: '设置订单PayPal汇率', target: 'order' },
  { re: /^PUT \/orders\/(\d+)\/real-price$/, action: '修改订单真实成本', target: 'order' },
  { re: /^PUT \/orders\/(\d+)\/purchase-cny$/, action: '修改订单采购¥', target: 'order' },
  { re: /^POST \/orders\/sync$/, action: '从DropXL同步订单状态' },
  // 售后
  { re: /^POST \/aftersales$/, action: '代用户提交售后工单', target: 'ticket' },
  { re: /^PUT \/aftersales\/(\d+)$/, action: '更新售后工单', target: 'ticket' },
  { re: /^POST \/aftersales\/(\d+)\/reply$/, action: '回复售后工单', target: 'ticket' },
  { re: /^POST \/aftersales\/(\d+)\/messages\/\d+\/recall$/, action: '撤回售后工单消息', target: 'ticket' },
  { re: /^POST \/aftersales\/(\d+)\/refund$/, action: '售后退款给用户', target: 'ticket' },
  // 员工
  { re: /^POST \/staff$/, action: '创建员工账号', target: 'staff' },
  { re: /^DELETE \/staff\/(\d+)$/, action: '删除员工账号', target: 'staff' },
  { re: /^POST \/staff\/(\d+)\/reset-password$/, action: '重置员工密码', target: 'staff' },
  { re: /^PUT \/staff\/(\d+)\/permissions$/, action: '设置管理员功能权限', target: 'staff' },
  // 系统设置
  { re: /^PUT \/settings$/, action: '修改系统设置', target: 'settings' },
  // 导出 DropXL 采购模板
  { re: /^POST \/orders\/dropxl-template-export$/, action: '导出 DropXL 采购模板' },
  { re: /^POST \/orders\/export$/, action: '导出订单列表' },
  // 商品库存上传与国家加价
  { re: /^POST \/products\/inventory-upload\/[^/]+$/, action: '上传国家库存文件', target: 'inventory' },
  { re: /^POST \/products\/sync-all$/, action: '一键同步全部国家库存', target: 'inventory' },
  { re: /^POST \/products\/sync-country\/[^/]+$/, action: '从 DropXL API 同步国家库存', target: 'inventory' },
  { re: /^PUT \/products\/country-markup\/[^/]+$/, action: '修改国家加价百分比', target: 'country_markup' },
  { re: /^PUT \/products\/country-vat\/[^/]+$/, action: '修改国家增值税率', target: 'country_vat' },
  { re: /^POST \/products\/master-delete\/[^/]+$/, action: '从销售总表删除商品', target: 'master' },
  { re: /^PUT \/products\/category-zh\/[^/]+$/, action: '设置分类中文名', target: 'category' },
  // 蓝海关键词（/api/keywords/…，系统设置部分在 /api/keywords/admin/…）
  { re: /^POST \/api\/keywords\/run$/, action: '蓝海关键词研究（花西柚额度）', target: 'keywords' },
  { re: /^PUT \/xydc-config$/, action: '修改西柚洞察设置', target: 'settings' },
  // DropHR（/api/homeroots/admin/…）
  { re: /^POST \/delete-products$/, action: '删除 DropHR 产品', target: 'drophr' },
  { re: /^POST \/restore-products$/, action: '恢复已删除的 DropHR 产品', target: 'drophr' },
];

function describe(method, path) {
  const key = `${method} ${path}`;
  for (const a of ACTIONS) {
    const m = key.match(a.re);
    if (m) return { action: a.action, target_type: a.target || null, target_id: m[1] || null };
  }
  return null;
}

function safePayload(body) {
  if (!body || typeof body !== 'object') return null;
  const { password, password_hash, ...rest } = body;
  try { return JSON.stringify(rest); } catch { return null; }
}

// 字段中文映射
const FIELD_NAMES = {
  sku_limit: 'SKU限制',
  member_level: '会员等级',
  member_days: '会员天数',
  markup_pct: '加价百分比(%)',
  display_name: '姓名',
  email: '邮箱',
  phone: '电话',
  company: '公司',
  balance: '余额',
  status: '状态',
  tracking_no: '跟踪号',
  shipping_carrier: '承运人',
  refund_amount: '退款金额',
  admin_note: '管理员备注',
  priority: '优先级',
  real_amount_usd: '真实采购价(USD)',
  exchange_rate: '汇率',
  distributor_refund: '分销补款',
};

function fmtVal(v) {
  if (v === null || v === undefined || v === '') return '空';
  if (typeof v === 'number') return v.toString();
  return String(v);
}

function buildChanges(before, after) {
  if (!before || !after) return null;
  const items = [];
  for (const key of Object.keys(after)) {
    if (key in before && before[key] !== after[key]) {
      const name = FIELD_NAMES[key] || key;
      const oldV = fmtVal(before[key]);
      const newV = fmtVal(after[key]);
      let delta = '';
      if (typeof before[key] === 'number' && typeof after[key] === 'number') {
        const d = after[key] - before[key];
        delta = d > 0 ? ` (+${d})` : ` (${d})`;
      }
      items.push(`${name}: ${oldV} → ${newV}${delta}`);
    }
  }
  return items.length ? items.join('；') : null;
}

function buildSummary(action, body, extra) {
  if (extra?.summary) return extra.summary;
  const parts = [action];
  if (extra?.target_name) parts.push(`针对 "${extra.target_name}"`);
  if (extra?.changes) parts.push(extra.changes);
  else if (body && typeof body === 'object') {
    if (body.amount !== undefined) parts.push(`金额=${body.amount}`);
    if (body.type) parts.push(`类型=${body.type}`);
    if (body.status) parts.push(`状态=${body.status}`);
  }
  return parts.join(' - ');
}

function audit(req, res, next) {
  if (!['POST', 'PUT', 'DELETE'].includes(req.method)) return next();
  // 防止当一个请求被多个挂载在 /api/admin/* 上的子 router 重复触发 audit 时，
  // 'finish' 监听器被装多次导致重复写入审计日志
  if (res.locals.__auditInstalled) return next();
  res.locals.__auditInstalled = true;

  res.on('finish', () => {
    if (!req.user) return;
    const url = (req.originalUrl || '').replace(/^.*\/admin/, '').split('?')[0];
    const desc = describe(req.method, url);
    if (!desc) return;
    if (res.statusCode >= 400) return; // 失败的操作不记录

    const extra = res.locals.audit || {};
    const changes = buildChanges(extra.before, extra.after);
    const summary = buildSummary(desc.action, req.body, { ...extra, changes });

    try {
      db.prepare(`
        INSERT INTO audit_logs (user_id, username, display_name, is_owner, method, path, action,
                                target_type, target_id, target_name, summary, changes, payload, ip, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        req.user.id, req.user.username, req.user.display_name || null, req.user.is_owner ? 1 : 0,
        req.method, url, desc.action, desc.target_type, extra.target_id || desc.target_id,
        extra.target_name || null, summary, changes, safePayload(req.body), req.ip, res.statusCode,
      );
    } catch (e) {
      console.error('audit log error:', e.message);
    }
  });
  next();
}

// 路由 handler 通过此函数附加详细变更信息
function setAudit(res, payload) {
  res.locals.audit = { ...(res.locals.audit || {}), ...payload };
}

module.exports = { audit, setAudit };
