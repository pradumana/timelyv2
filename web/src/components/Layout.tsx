import { useState } from 'react';
import { NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import styles from './Layout.module.css';

const ADMIN_NAV = [
  { to: '/',            label: 'Dashboard',      icon: '📊' },
  { to: '/trainers',    label: 'Trainers',        icon: '👤' },
  { to: '/batches',     label: 'Batches',         icon: '📚' },
  { to: '/centers',     label: 'Centers',         icon: '🏢' },
  { to: '/attendance',  label: 'Attendance',      icon: '✅' },
  { to: '/tracker',     label: 'Batch Tracker',   icon: '📈' },
  { to: '/sync',        label: 'Sync',            icon: '🔄' },
];

const TRAINER_NAV = [
  { to: '/tracker', label: 'Batch Tracker', icon: '📈' },
];

const ROUTE_TITLES: Record<string, string> = {
  '/':           'Dashboard',
  '/trainers':   'Trainers',
  '/batches':    'Batches',
  '/centers':    'Centers',
  '/attendance': 'Attendance',
  '/tracker':    'Batch Tracker',
  '/sync':       'Sync',
};

export function AppShell() {
  const { user, logout } = useAuth();
  const nav = useNavigate();
  const location = useLocation();
  const [open, setOpen] = useState(false);

  const isAdmin   = user?.role === 'admin';
  const navItems  = isAdmin ? ADMIN_NAV : TRAINER_NAV;
  const initials  = user?.fullName.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase() ?? '?';
  const pageTitle = ROUTE_TITLES[location.pathname] ?? 'Timely';

  async function handleLogout() {
    await logout();
    nav('/login', { replace: true });
  }

  return (
    <div className={styles.shell}>
      {open && <div className={styles.overlay} onClick={() => setOpen(false)} />}

      <aside className={`${styles.sidebar} ${open ? styles.open : ''}`}>
        <div className={styles.sidebarLogo}>
          <div className={styles.sidebarLogoIcon}>T</div>
          <span className={styles.sidebarLogoText}>Timely{isAdmin ? ' Admin' : ''}</span>
        </div>
        <nav className={styles.sidebarNav}>
          {navItems.map(({ to, label, icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) => `${styles.navLink}${isActive ? ' ' + styles.active : ''}`}
              onClick={() => setOpen(false)}
            >
              <span className={styles.navIcon}>{icon}</span>
              {label}
            </NavLink>
          ))}
        </nav>
        <div className={styles.sidebarFooter}>
          <div className={styles.userRow}>
            <div className={styles.userAvatar}>{initials}</div>
            <div className={styles.userInfo}>
              <span className={styles.userName}>{user?.fullName}</span>
              <span className={styles.userRole}>{user?.role}</span>
            </div>
            <button className={styles.logoutBtn} onClick={handleLogout} title="Log out">⏻</button>
          </div>
        </div>
      </aside>

      <main className={styles.main}>
        <div className={styles.topBar}>
          <button className={styles.hamburger} onClick={() => setOpen(o => !o)}>☰</button>
          <span className={styles.topBarTitle}>{pageTitle}</span>
        </div>
        <div className={styles.content}>
          <Outlet />
        </div>
      </main>
    </div>
  );
}
