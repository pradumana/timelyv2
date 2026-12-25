import { useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import styles from './Layout.module.css';

const NAV = [
  { to: '/',           label: 'Dashboard',  icon: '📊' },
  { to: '/trainers',   label: 'Trainers',   icon: '👤' },
  { to: '/batches',    label: 'Batches',    icon: '📚' },
  { to: '/attendance', label: 'Attendance', icon: '✅' },
  { to: '/sync',       label: 'Sync',       icon: '🔄' },
];

export default function Layout() {
  const { user, logout } = useAuth();
  const nav = useNavigate();
  const [open, setOpen] = useState(false);

  const initials = user?.fullName.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase() ?? '?';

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
          <span className={styles.sidebarLogoText}>Timely Admin</span>
        </div>
        <nav className={styles.sidebarNav}>
          {NAV.map(({ to, label, icon }) => (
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
            <span className={styles.userName}>{user?.fullName}</span>
            <button className={styles.logoutBtn} onClick={handleLogout} title="Log out">⏻</button>
          </div>
        </div>
      </aside>

      <main className={styles.main}>
        <div className={styles.topBar}>
          <button className={styles.hamburger} onClick={() => setOpen(o => !o)}>☰</button>
          <Outlet context={{ pageTitle: true }} />
        </div>
      </main>
    </div>
  );
}

// Separate shell that renders page content (not the topBar)
export function AppShell() {
  const { user, logout } = useAuth();
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('Dashboard');

  const initials = user?.fullName.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase() ?? '?';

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
          <span className={styles.sidebarLogoText}>Timely Admin</span>
        </div>
        <nav className={styles.sidebarNav}>
          {NAV.map(({ to, label, icon }) => (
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
            <span className={styles.userName}>{user?.fullName}</span>
            <button className={styles.logoutBtn} onClick={handleLogout} title="Log out">⏻</button>
          </div>
        </div>
      </aside>

      <main className={styles.main}>
        <div className={styles.topBar}>
          <button className={styles.hamburger} onClick={() => setOpen(o => !o)}>☰</button>
          {title}
        </div>
        <div className={styles.content}>
          <Outlet context={{ setTitle }} />
        </div>
      </main>
    </div>
  );
}
