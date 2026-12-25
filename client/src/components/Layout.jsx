import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom';
import ErrorBoundary from './ErrorBoundary.jsx';
import RechargeAlert from './RechargeAlert.jsx';
import NavIcon from './NavIcon.jsx';

const userMenu = [
  { to: '/dashboard', icon: 'dashboard', label: '仪表板' },
  { to: '/orders', icon: 'orders', label: '订单管理' },
  { to: '/after-sales', icon: 'wrench', label: '售后工单' },
  { to: '/products', icon: 'cart', label: '采购商品' },
  { icon: 'bag', label: '产品展示', children: [
    { to: '/catalog', label: '亚马逊产品' },
    { to: '/catalog/phone-cases', label: '定制手机壳' },
  ] },
  { to: '/downloads', icon: 'download', label: 'AI工具安装包' },
  { to: '/recharge', icon: 'card', label: '余额充值' },
  { to: '/balance', icon: 'wallet', label: '我的余额记录' },
  { to: '/accounts', icon: 'users', label: '账户管理' },
  { to: '/profile', icon: 'user', label: '个人资料' },
];

const adminMenu = [
  { to: '/admin', icon: 'home', label: '管理控制台' },
  { to: '/admin/users', icon: 'users', label: '用户管理', perm: 'users' },
  { to: '/admin/orders', icon: 'orders', label: '订单管理', perm: 'orders' },
  { to: '/admin/aftersales', icon: 'wrench', label: '售后管理', perm: 'aftersales' },
  { to: '/admin/purchase', icon: 'cart', label: '采购商品', perm: 'purchase' },
  { icon: 'bag', label: '产品展示', children: [
    { to: '/admin/catalog', label: '亚马逊产品' },
    { to: '/admin/catalog/phone-cases', label: '定制手机壳' },
  ] },
  { to: '/admin/downloads', icon: 'download', label: 'AI工具安装包', perm: 'downloads' },
  { to: '/admin/staff', icon: 'shield', label: '管理员', ownerOnly: true },
  { to: '/admin/products', icon: 'package', label: '商品库存价格管理', perm: 'products' },
  { to: '/admin/finance', icon: 'banknote', label: '财务管理', perm: 'finance' },
  { to: '/admin/recharges', icon: 'fileCheck', label: '充值审核', ownerOnly: true },
  { to: '/admin/settings', icon: 'settings', label: '系统设置', perm: 'settings' },
  { to: '/profile', icon: 'user', label: '个人资料' },
];

const itemBase = 'flex items-center gap-3 mx-3 px-3 py-2 my-0.5 rounded-lg text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40';
const itemIdle = 'text-gray-600 hover:bg-gray-100 hover:text-gray-900';
const itemActive = 'bg-brand-50 text-brand';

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
          fixed md:static inset-y-0 left-0 z-40 w-60 bg-white border-r border-gray-200 flex flex-col
          transform transition-transform duration-200 ease-out
          ${drawerOpen ? 'translate-x-0' : '-translate-x-full'} md:translate-x-0
        `}
      >
        <div className="h-14 md:h-16 shrink-0 px-5 border-b border-gray-200 flex items-center gap-3">
          <img src="/logo.png" alt="" className="w-8 h-8 shrink-0 rounded-lg" />
          <div className="min-w-0 leading-tight">
            <div className="font-semibold text-gray-900 truncate">B2BSXLJ</div>
            <div className="text-xs text-gray-500">{user?.is_admin ? '管理后台' : '分销平台'}</div>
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
              className={({ isActive }) => `group ${itemBase} ${isActive ? itemActive : itemIdle}`}
            >
              {({ isActive }) => (
                <>
                  <span className={isActive ? 'text-brand' : 'text-gray-400 group-hover:text-gray-600'}><NavIcon name={m.icon} /></span>
                  <span className="truncate">{m.label}</span>
                </>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="border-t border-gray-200 py-3">
          <button onClick={logout} className={`group w-[calc(100%-1.5rem)] ${itemBase} ${itemIdle}`}>
            <span className="text-gray-400 group-hover:text-gray-600"><NavIcon name="logout" /></span>
            <span>退出登录</span>
          </button>
        </div>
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
        className={`group w-[calc(100%-1.5rem)] ${itemBase} ${active ? 'text-gray-900 hover:bg-gray-100' : itemIdle}`}
      >
        <span className={active ? 'text-brand' : 'text-gray-400 group-hover:text-gray-600'}><NavIcon name={group.icon} /></span>
        <span className="flex-1 text-left truncate">{group.label}</span>
        <span className={`text-gray-400 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}><NavIcon name="chevron" className="w-4 h-4" /></span>
      </button>
      {open && (
        <div className="ml-[1.9rem] mr-3 pl-3 border-l border-gray-200">
          {group.children.map(c => (
            <Link
              key={c.to}
              to={c.to}
              aria-current={c === active ? 'page' : undefined}
              className={`block px-3 py-1.5 my-0.5 rounded-lg text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 ${c === active ? 'bg-brand-50 text-brand font-medium' : 'text-gray-500 hover:bg-gray-100 hover:text-gray-900'}`}
            >
              {c.label}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
