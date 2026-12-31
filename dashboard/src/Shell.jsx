import React, { useEffect, useState } from 'react';
import LiveScreen from './LiveScreen';
import { AuthProvider } from './pos-shims/AuthContext';
import { POSProvider } from './pos-shims/POSContext';
import { setMenuBranch, setStockBranch } from './pos-shims/api';
import { SettingsProvider } from '@/lib/SettingsContext';

// The POS's own screens, rendered here rather than reimplemented. See
// vite.config.js for how their three environment-specific imports are replaced.
import Reports from '@/pages/Reports';
import ExpensesScreen from '@/pages/ExpensesScreen';
import ShiftsScreen from './ShiftsScreen';
import Cashier from '@/pages/Cashier';
import InventoryScreen from '@/pages/InventoryScreen';
import MenuManagement from '@/pages/MenuManagement';
import Deals from '@/pages/Deals';
import SettingsScreen from './SettingsScreen';
import OrdersScreen from './OrdersScreen';
import CustomersScreen from './CustomersScreen';
import PayrollScreen from './PayrollScreen';
import BackupsScreen from './BackupsScreen';

/**
 * The signed-in frame.
 *
 * Live leads because it answers the question nothing else can — what is
 * happening in the shops right now. Everything after it is the till's own
 * screen, reading the branches' synced data.
 */
const TABS = [
  { key: 'live', label: 'Live', Screen: null },
  { key: 'reports', label: 'Reports', Screen: Reports },
  { key: 'orders', label: 'Orders', Screen: OrdersScreen },
  { key: 'customers', label: 'Customers', Screen: CustomersScreen },
  { key: 'expenses', label: 'Expenses', Screen: ExpensesScreen },
  { key: 'shifts', label: 'Shifts', Screen: ShiftsScreen },
  { key: 'staff', label: 'Staff', Screen: Cashier },
  // Wages live only here. Nothing on this tab is ever sent to a till.
  { key: 'payroll', label: 'Payroll', Screen: PayrollScreen },
  { key: 'inventory', label: 'Inventory', Screen: InventoryScreen },
  // The only two the dashboard can change. Everything above is recorded at a
  // till and travels upward; the menu is the one thing that travels down.
  { key: 'menu', label: 'Menu', Screen: MenuManagement },
  { key: 'deals', label: 'Deals', Screen: Deals },
  { key: 'backups', label: 'Backups', Screen: BackupsScreen },
  { key: 'settings', label: 'Settings', Screen: SettingsScreen },
];

/** Edited here, and pulled by every till on its next heartbeat. */
const CLOUD_OWNED = new Set(['menu', 'deals', 'settings', 'staff']);

/**
 * The two tabs whose content is now per branch.
 *
 * Each shop has its own menu and its own deals, so these tabs edit one branch at
 * a time and show a picker to choose which. Everything else is either shared by
 * the whole business (settings, staff) or recorded at the till and read-only.
 */
const PER_BRANCH_MENU = new Set(['menu', 'deals']);

/**
 * Which tabs show only what the branches have sent, and cannot change it.
 *
 * Said once, plainly, rather than leaving someone to discover it by pressing a
 * button and getting an error. These things are recorded at the till and there
 * is no downlink for them — only the menu travels the other way.
 */
const READ_ONLY = new Set(['expenses', 'shifts', 'inventory']);

export default function Shell({ user, onSignOut }) {
  const [tab, setTab] = useState('live');
  const active = TABS.find(t => t.key === tab) || TABS[0];

  // The branches, for the Menu and Deals pickers. Loaded once; the menu tab
  // defaults to the first so the owner lands on a real shop rather than an empty
  // "choose a branch" state.
  const [branches, setBranches] = useState([]);
  const [menuBranch, setMenuBranchId] = useState(null);
  /*
   * The Inventory tab's branch, kept apart from the menu's on purpose:
   * someone editing the E-18 menu may well want to read Lehtrar Road's
   * shelves, and tying the two would move one when they chose the other.
   */
  const [stockBranch, setStockBranchId] = useState(null);

  useEffect(() => {
    fetch('/api/branches', { credentials: 'include' })
      .then(r => (r.ok ? r.json() : []))
      .catch(() => [])
      .then(rows => {
        const list = Array.isArray(rows) ? rows : [];
        setBranches(list);
        setMenuBranchId(prev => (prev != null ? prev : (list[0] ? list[0].id : null)));
        setStockBranchId(prev => (prev != null ? prev : (list[0] ? list[0].id : null)));
      });
  }, []);

  // Set before the menu/deals screens render, so their first read asks for the
  // right shop. Done in the body (not an effect) because a child's effects run
  // before the parent's, and the children are what read this.
  setMenuBranch(menuBranch);
  setStockBranch(stockBranch);

  const onBranchTab = PER_BRANCH_MENU.has(tab);

  const tabStyle = (isActive) => ({
    padding: '7px 14px', borderRadius: 8, fontSize: 14, fontWeight: 600,
    cursor: 'pointer', border: 'none', whiteSpace: 'nowrap',
    background: isActive ? '#111827' : 'transparent',
    color: isActive ? '#FFFFFF' : '#6B7280',
  });

  return (
    <AuthProvider user={user} onSignOut={onSignOut}>
      <SettingsProvider>
        <POSProvider branchId={menuBranch}>
          <div style={{ minHeight: '100vh', background: '#F5F5F0' }}>
            <header style={{
              background: '#FFFFFF', borderBottom: '1px solid #E5E7EB',
              padding: '10px 20px', display: 'flex', alignItems: 'center',
              justifyContent: 'space-between', gap: 16, flexWrap: 'wrap',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 16, minWidth: 0 }}>
                <span style={{ fontSize: 17, fontWeight: 800, color: '#111827' }}>Blaze</span>
                <nav style={{
                  display: 'flex', gap: 2, background: '#F3F4F6', padding: 3,
                  borderRadius: 10, overflowX: 'auto',
                }}>
                  {TABS.map(t => (
                    <button key={t.key} onClick={() => setTab(t.key)} style={tabStyle(tab === t.key)}>
                      {t.label}
                    </button>
                  ))}
                </nav>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <span style={{ fontSize: 13, color: '#6B7280' }}>{user.email}</span>
                <button onClick={onSignOut} style={{
                  border: '1px solid #E5E7EB', background: '#FFFFFF', borderRadius: 8,
                  padding: '6px 13px', fontSize: 13, fontWeight: 600, cursor: 'pointer', color: '#374151',
                }}>
                  Sign out
                </button>
              </div>
            </header>

            {onBranchTab && (
              <div style={{
                background: '#F0FDF4', borderBottom: '1px solid #BBF7D0',
                color: '#166534', padding: '9px 20px', fontSize: 13,
                display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
              }}>
                {/* One picker, only when there is more than one shop to choose. */}
                {branches.length > 1 && (
                  <select
                    value={menuBranch ?? ''}
                    onChange={e => setMenuBranchId(Number(e.target.value))}
                    style={{
                      padding: '5px 10px', borderRadius: 8, fontSize: 13,
                      fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit',
                      background: '#111827', color: '#FFFFFF', border: '1px solid #111827',
                    }}
                  >
                    {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                )}
                <span>
                  {(() => {
                    const name = (branches.find(b => b.id === menuBranch) || {}).name;
                    const where = name ? `the ${name} till` : 'that branch’s till';
                    return `Each branch has its own ${active.label.toLowerCase()}.
                      Changes here reach only ${where} on its next sync, and the
                      till cannot change it itself.`;
                  })()}
                </span>
              </div>
            )}

            {CLOUD_OWNED.has(tab) && tab !== 'settings' && !onBranchTab && (
              <div style={{
                background: '#F0FDF4', borderBottom: '1px solid #BBF7D0',
                color: '#166534', padding: '9px 20px', fontSize: 13,
              }}>
                {tab === 'staff'
                  ? `This is where staff are added and their PINs are set. A new
                     manager can sign in once their branch's till has synced —
                     usually within a minute — and the tills cannot change the
                     roster themselves.`
                  : `This is where the ${active.label.toLowerCase()} is edited.
                     Changes reach every branch on its next sync, and the tills
                     cannot change it themselves.`}
              </div>
            )}

            {/*
              Payroll is neither of the two categories above: it does not come
              up from the branches and it never goes down to them. Saying so is
              worth a line, because "why can't the manager see this" and "when
              does this reach the till" are both reasonable questions with the
              same answer.
            */}
            {tab === 'payroll' && (
              <div style={{
                background: '#FAF5FF', borderBottom: '1px solid #E9D5FF',
                color: '#6B21A8', padding: '9px 20px', fontSize: 13,
              }}>
                Wages stay here. Salaries are never sent to a till, so nobody
                signing in at a branch can see what anyone earns.
              </div>
            )}

            {READ_ONLY.has(tab) && (
              <div style={{
                background: '#EFF6FF', borderBottom: '1px solid #BFDBFE',
                color: '#1E40AF', padding: '9px 20px', fontSize: 13,
                display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
              }}>
                {/*
                  Inventory alone gets a picker. Expenses and shifts carry the
                  branch on every row and read sensibly together; stock does
                  not — two shops' ingredient lists interleaved look like one
                  list with everything duplicated.
                */}
                {tab === 'inventory' && branches.length > 1 && (
                  <select
                    value={stockBranch ?? ''}
                    onChange={e => setStockBranchId(Number(e.target.value))}
                    style={{
                      padding: '5px 10px', borderRadius: 8, fontSize: 13,
                      fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit',
                      background: '#1E40AF', color: '#FFFFFF', border: '1px solid #1E40AF',
                    }}
                  >
                    {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                )}
                <span>
                  {tab === 'inventory'
                    ? (() => {
                        const name = (branches.find(b => b.id === stockBranch) || {}).name;
                        return `Showing the ${name || 'branch'} kitchen's shelves, as
                          that till last sent them. Stock is counted at the till,
                          so it cannot be changed from here.`;
                      })()
                    : `Showing what the branches have sent up. ${active.label} is
                       recorded at the till, so it cannot be changed from here.`}
                </span>
              </div>
            )}

            {tab === 'live'
              ? <LiveScreen user={user} onSignOut={onSignOut} embedded />
              : onBranchTab && menuBranch == null
              ? (
                <div style={{ padding: '24px 20px', color: '#6B7280', fontSize: 14 }}>
                  Loading branches…
                </div>
              )
              : (
                /*
                 * `pos-screen` unclamps the till's full-viewport shell. Several
                 * of these screens set `height: 100vh; overflow: hidden` inline,
                 * which is right beside a sidebar in Electron and wrong below a
                 * header in a browser — it puts the bottom of every report off
                 * the screen with no way to scroll to it. See styles.css.
                 *
                 * Keyed by the branch on the two per-branch tabs, so switching
                 * shops remounts the screen and it reloads that branch's menu or
                 * deals rather than showing the previous one's.
                 */
                <div
                  className="pos-screen"
                  key={onBranchTab ? `${tab}:${menuBranch}`
                    : tab === 'inventory' ? `inventory:${stockBranch}`
                    : tab}
                >
                  <active.Screen />
                </div>
              )}

            {/*
              Attribution, on every page.
              
              Outside the screen switch so it sits below whichever tab is open,
              and outside `pos-screen` so the till screens' own full-height
              styling cannot push it off the bottom.
            */}
            <footer style={{
              padding: '18px 20px 24px', textAlign: 'center',
              fontSize: 12, color: '#9CA3AF',
            }}>
              Powered by{' '}
              <a
                href="https://www.virtiqo.com"
                target="_blank"
                // noopener because the opened page gets a handle on this one
                // otherwise; noreferrer so the dashboard's address is not sent
                // along with the click.
                rel="noopener noreferrer"
                style={{ color: '#6B7280', textDecoration: 'underline' }}
              >
                Virtiqo (Private) Limited
              </a>
            </footer>
          </div>
        </POSProvider>
      </SettingsProvider>
    </AuthProvider>
  );
}
