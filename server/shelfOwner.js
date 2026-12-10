// 选品数据归属：被 BOSS 授予「代我选品」的管理员，产品展示 / 选品码用 BOSS 的数据
// （店铺上架状态、只看未上架、我的选品码），生成的选品码也记在 BOSS 名下，BOSS 的 AI 工具可直接用。
const db = require('./db');
const { getUserPermissions } = require('./middleware/auth');

const Q_BOSS = db.prepare('SELECT id, display_name, username FROM users WHERE is_owner = 1 ORDER BY id LIMIT 1');

// 返回 { id, proxyFor }：id = 选品数据归属用户；proxyFor = 代谁选品（本人则为 null）
function shelfOwner(user) {
  if (user?.is_admin && !user.is_owner && getUserPermissions(user.id).includes('shelf_proxy')) {
    const boss = Q_BOSS.get();
    if (boss) return { id: boss.id, proxyFor: boss.display_name || boss.username };
  }
  return { id: user.id, proxyFor: null };
}

module.exports = { shelfOwner };
