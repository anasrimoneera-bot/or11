import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom';
import ErrorBoundary from './ErrorBoundary.jsx';
import RechargeAlert from './RechargeAlert.jsx';

const userMenu = [
  { to: '/dashboard', icon: '📊', label: '仪表板' },
  { to: '/orders', icon: '📋', label: '订单管理' },
  { to: '/after-sales', icon: '🔧', label: '售后工单' },
  { to: '/products', icon: '📦', label: '采购商品' },
  { icon: '🛍️', label: '产品展示', children: [
    { to: '/catalog', label: '亚马逊产品' },
    { to: '/catalog/phone-cases', label: '定制手机壳' },
  ] },
  { to: '/downloads', icon: '⬇️', label: 'AI工具安装包' },
  { to: '/recharge', icon: '💳', label: '余额充值' },
  { to: '/balance', icon: '💰', label: '我的余额记录' },
  { to: '/accounts', icon: '👥', label: '账户管理' },
  { to: '/profile', icon: '👤', label: '个人资料' },
];

const adminMenu = [
  { to: '/admin', icon: '🏠', label: '管理控制台' },
  { to: '/admin/users', icon: '👥', label: '用户管理', perm: 'users' },
  { to: '/admin/orders', icon: '📋', label: '订单管理', perm: 'orders' },
  { to: '/admin/aftersales', icon: '🔧', label: '售后管理', perm: 'aftersales' },
  { to: '/admin/purchase', icon: '🛒', label: '采购商品', perm: 'purchase' },
  { icon: '🛍️', label: '产品展示', children: [
    { to: '/admin/catalog', label: '亚马逊产品' },
    { to: '/admin/catalog/phone-cases', label: '定制手机壳' },
  ] },
  { to: '/admin/downloads', icon: '⬇️', label: 'AI工具安装包', perm: 'downloads' },
  { to: '/admin/staff', icon: '🛡️', label: '管理员', ownerOnly: true },
  { to: '/admin/products', icon: '📦', label: '商品库存价格管理', perm: 'products' },
  { to: '/admin/finance', icon: '💰', label: '财务管理', perm: 'finance' },
  { to: '/admin/recharges', icon: '🧾', label: '充值审核', ownerOnly: true },
  { to: '/admin/settings', icon: '⚙️', label: '系统设置', perm: 'settings' },
  { to: '/profile', icon: '👤', label: '个人资料' },
];

export default function Layout({ user, setUser }) {
  const nav = useNavigate();
  const location = useLocation();
  const [drawerOpen, setDrawerOpen] = useState(false);
  // ownerOnly: 仅 BOSS；perm: BOSS 或被分配了该功能的管理员；其余: 所有管理员
  const perms = user?.permissions || [];
  const canSee = (m) => {
    if (m.ownerOnly) return !!user?.is_owner;
    if (m.perm) return !!user?.is_owner || perms.includes(m.perm);
    return true;
  };
  const menu = (user?.is_admin ? adminMenu : userMenu).filter(canSee);
  const logout = () => {
    localStorage.removeItem('token');
    setUser(null);
    nav('/login');
  };

  // 路由变化时收起抽屉，并锁定 body 滚动（抽屉打开时）
  useEffect(() => { setDrawerOpen(false); }, [location.pathname]);
  useEffect(() => {
    if (drawerOpen) {
      const prev = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => { document.body.style.overflow = prev; };
    }
  }, [drawerOpen]);

  return (
    <div className="flex h-screen bg-haze">
      {/* 移动端抽屉打开时的半透明遮罩；点击关闭 */}
      {drawerOpen && (
        <div
          className="fixed inset-0 bg-navy/60 z-30 md:hidden"
          onClick={() => setDrawerOpen(false)}
          aria-hidden
        />
      )}

      <aside
        className={`
          fixed md:static inset-y-0 left-0 z-40 w-60 bg-navy text-white flex flex-col
          transform transition-transform duration-200 ease-out
          ${drawerOpen ? 'translate-x-0' : '-translate-x-full'} md:translate-x-0
        `}
      >
        <div className="px-6 py-5 border-b border-white/10 flex items-center gap-3">
          <img src="/logo.png" alt="" className="w-10 h-10 shrink-0 rounded-lg" />
          <div className="min-w-0">
            <div className="font-semibold tracking-wide truncate">B2BSXLJ</div>
            <div className="text-xs text-gray-400">{user?.is_admin ? '管理后台' : '分销平台'}</div>
          </div>
        </div>
        <nav className="flex-1 py-3 overflow-y-auto">
          {menu.map(m => m.children ? (
            <NavGroup key={m.label} group={m} pathname={location.pathname} />
          ) : (
            <NavLink
              key={m.to}
              to={m.to}
              end={m.to === '/admin'}
              className={({ isActive }) =>
                `flex items-center gap-3 mx-3 px-3 py-2.5 my-0.5 rounded-lg text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400 ${isActive ? 'bg-brand text-white shadow-button' : 'text-gray-300 hover:bg-white/5 hover:text-white'}`
              }
            >
              <span className="text-lg">{m.icon}</span>
              <span>{m.label}</span>
            </NavLink>
          ))}
        </nav>
        <button onClick={logout} className="mx-4 mb-4 mt-2 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-sm text-gray-300 hover:text-white transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400">
          ⎋ 退出登录
        </button>
      </aside>

      <div className="flex-1 flex flex-col overflow-hidden min-w-0">
        <header className="h-14 md:h-16 bg-white/80 backdrop-blur-md border-b border-gray-200 flex items-center justify-between px-3 md:px-8 gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="md:hidden inline-flex items-center justify-center w-10 h-10 -ml-2 rounded-md hover:bg-gray-100 text-xl"
              aria-label="打开菜单"
            >
              ☰
            </button>
            <img src="/logo.png" alt="" className="w-7 h-7 md:w-8 md:h-8 shrink-0 rounded-md" />
            <span className="font-semibold truncate hidden sm:inline">B2BSXLJ分销订单管理系统</span>
            <span className="font-semibold truncate sm:hidden text-sm">B2BSXLJ</span>
          </div>
          <div className="flex items-center gap-2 md:gap-3 text-sm">
            <span className="text-gray-500 hidden md:inline">欢迎，</span>
            <div className={`w-8 h-8 md:w-9 md:h-9 rounded-full text-white flex items-center justify-center font-semibold ${user?.is_admin ? 'bg-brand' : 'bg-navy-700'}`}>
              {(user?.display_name || user?.username || '?').slice(0, 1)}
            </div>
            <span className="font-medium truncate max-w-[6rem] md:max-w-none hidden sm:inline">{user?.display_name || user?.username}</span>
            {user?.is_owner
              ? <span className="badge bg-red-100 text-red-700">👑 BOSS</span>
              : user?.is_admin
                ? <span className="badge bg-purple-100 text-purple-700">管理员</span>
                : <span className="badge bg-orange-100 text-orange-600">分销商</span>}
          </div>
        </header>
        {user?.is_owner && <RechargeAlert />}
        <main className="grid-backdrop flex-1 overflow-y-auto p-3 md:px-8 md:py-7">
          <ErrorBoundary key={location.pathname}>
            <Outlet />
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}

// 子页面路径互为前缀（/catalog 与 /catalog/phone-cases），取匹配最长的那个作为当前项
function matchChild(children, pathname) {
  return children
    .filter(c => pathname === c.to || pathname.startsWith(c.to + '/'))
    .sort((a, b) => b.to.length - a.to.length)[0] || null;
}

function NavGroup({ group, pathname }) {
  const active = matchChild(group.children, pathname);
  const [open, setOpen] = useState(!!active);
  useEffect(() => { if (active) setOpen(true); }, [active?.to]);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        className={`w-[calc(100%-1.5rem)] flex items-center gap-3 mx-3 px-3 py-2.5 my-0.5 rounded-lg text-sm transition-colors hover:bg-white/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400 ${active ? 'text-white' : 'text-gray-300 hover:text-white'}`}
      >
        <span className="text-lg">{group.icon}</span>
        <span className="flex-1 text-left">{group.label}</span>
        <span className="text-xs text-gray-400">{open ? '▾' : '▸'}</span>
      </button>
      {open && group.children.map(c => (
        <Link
          key={c.to}
          to={c.to}
          aria-current={c === active ? 'page' : undefined}
          className={`block mx-3 pl-11 pr-3 py-2 my-0.5 rounded-lg text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400 ${c === active ? 'bg-brand text-white shadow-button' : 'text-gray-400 hover:bg-white/5 hover:text-white'}`}
        >
          {c.label}
        </Link>
      ))}
    </div>
  );
}
