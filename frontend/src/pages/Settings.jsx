// @ts-nocheck
import React, { useState, useEffect, useRef } from 'react';
import { Store, Percent, Receipt, Printer, Clock, Database, Download, Send, Cloud } from 'lucide-react';
import PageHeader from '@/components/pos-ui/PageHeader';
import Toggle from '@/components/pos-ui/Toggle';
import Toast from '@/components/pos-ui/Toast';
import Modal from '@/components/pos-ui/Modal';
import { settingsAPI, reportsAPI, shiftsAPI, syncAPI } from '@/api/index';
import { useAuth } from '@/context/AuthContext';
import { useSettings } from '@/lib/SettingsContext';
import useConfirm from '@/components/pos/useConfirm';
import { localDay } from '@/lib/local-date';

const NAV_ITEMS = [
  { id: 'restaurant', label: 'Restaurant', icon: Store },
  { id: 'tax', label: 'Tax & Pricing', icon: Percent },
  { id: 'receipt', label: 'Receipt', icon: Receipt },
  { id: 'printer', label: 'Printer', icon: Printer },
  { id: 'shift', label: 'Shift', icon: Clock },
  { id: 'branch', label: 'Branch & Cloud', icon: Cloud },
  { id: 'backup', label: 'Data & Backup', icon: Database },
  { id: 'reports', label: 'Reports', icon: Send },
];

const CARD_STYLE = {
  background: '#FFFFFF',
  border: '1px solid #E5E7EB',
  borderRadius: 12,
  boxShadow: '0 1px 3px rgba(0,0,0,0.06)',
};

const INPUT_STYLE = {
  height: 40,
  border: '1px solid #E5E7EB',
  borderRadius: 8,
  padding: '0 12px',
  fontSize: 14,
  width: '100%',
  outline: 'none',
  fontFamily: "'Inter', sans-serif",
};

function SegmentedButton({ options, value, onChange }) {
  return (
    <div style={{ display: 'flex', gap: 6 }}>
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            onClick={() => onChange(opt.value)}
            style={{
              padding: '8px 16px',
              borderRadius: 8,
              fontSize: 14,
              fontWeight: 500,
              cursor: 'pointer',
              background: active ? '#DC2626' : '#FFFFFF',
              color: active ? '#FFFFFF' : '#374151',
              border: active ? '1px solid #DC2626' : '1px solid #E5E7EB',
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

function FieldLabel({ label, helper }) {
  return (
    <div style={{ marginBottom: 6 }}>
      <label style={{ fontSize: 14, fontWeight: 600, color: '#111827' }}>{label}</label>
      {helper && <div style={{ fontSize: 12, color: '#6B7280', marginTop: 2 }}>{helper}</div>}
    </div>
  );
}

export default function Settings() {
  // Saved settings are read back through the shared provider so this screen
  // renders money the same way the rest of the app does. `refreshSettings` is
  // called after a save so the change reaches the sale screen immediately.
  const { formatMoney, currencySymbol, refresh: refreshSettings } = useSettings();
  const { currentUser, isAdmin } = useAuth();

  /*
   * What a manager may change on their own till.
   *
   * They are the person standing in front of the printer when it jams, so the
   * printer and receipt options are theirs. Prices, tax, the shop's identity,
   * backups and sending the day's figures out of the building stay with the
   * owner — enforced by the server, not just hidden here; see the allow-list in
   * backend/server.js.
   *
   * The rest is shown to them rather than hidden. Knowing what the till is
   * configured with is useful even when changing it is not yours to do, and a
   * screen that silently omits half its sections is more confusing than one
   * that greys them.
   */
  /*
   * What a manager may change on the till they are standing at.
   *
   * Receipt and printer are how this machine behaves. Branch & Cloud and Data
   * & Backup were the owner's until it became clear the owner is never in the
   * shop — a till that needs pairing or restoring needs the person who is
   * there, and waiting for somebody to drive over is not a recovery plan.
   *
   * Restaurant, tax and reports stay with the owner: those are the shop's
   * identity, its prices and sending the day's figures out of the building,
   * and all three are set from the dashboard now anyway. Within Data & Backup
   * the download button and the factory reset stay owner-only too — see the
   * section itself.
   */
  const MANAGER_EDITABLE = new Set(['receipt', 'printer', 'branch', 'backup']);
  const OWNER_ONLY = new Set(['reports']);
  const canEditSection = (id) => isAdmin || MANAGER_EDITABLE.has(id);
  /*
   * The one section that is partly theirs.
   *
   * The shop's name, tagline and footer are the brand and stay with the
   * owner; the address and phone are this branch's own — no two shops share
   * them and the cloud never sets them — so the manager who works there keeps
   * them right. The server allows exactly those two keys (backend/server.js).
   */
  const canEditField = (field) => isAdmin || field === 'address' || field === 'phone';
  const [activeSection, setActiveSection] = useState('restaurant');
  const [toast, setToast] = useState(null);

  // The running app build, shown at the foot of the nav. Asked of the Electron
  // shell (see electron/preload.js); null in a plain browser, where there is no
  // shell to answer, so the line simply does not appear.
  const [appVersion, setAppVersion] = useState(null);
  useEffect(() => {
    try {
      window.blazePOS?.getAppVersion?.()
        .then(v => setAppVersion(v))
        .catch(() => {});
    } catch { /* not in the Electron shell */ }
  }, []);
  const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);

  const [profile, setProfile] = useState({
    name: 'Al-Madina Fast Food', tagline: '', address: '', phone: '', footerMessage: 'Thank you for visiting!',
  });
  const [profileOriginal, setProfileOriginal] = useState(null);
  const [logoPreview, setLogoPreview] = useState(null);
  const fileInputRef = useRef(null);

  const [tax, setTax] = useState({ rate: 0, currency: 'Rs.', position: 'before', enableTax: false, deliveryPrice: 0, employeeRate: 20 });
  const [taxOriginal, setTaxOriginal] = useState(null);

  const [receiptSettings, setReceiptSettings] = useState({
    autoPrint: true, showTax: true, showCashier: true, showOrderNumber: true, showPayment: true, paperSize: '80mm', printerName: '', printMode: 'escpos',
  });

  const [printerType, setPrinterType] = useState('USB');
  const [printerIP, setPrinterIP] = useState('');

  /**
   * FIX (Bug 5): shift state used to be pure fiction — `shiftOrders = 23`,
   * `shiftRevenue = 12400` and three invented history rows that lived only in
   * React state and vanished on refresh. Everything below now comes from
   * /api/shifts, where totals are computed from real orders.
   */
  const [currentShift, setCurrentShift] = useState(null);
  const [shiftHistory, setShiftHistory] = useState([]);
  const [shiftLoading, setShiftLoading] = useState(true);
  const [shiftBusy, setShiftBusy] = useState(false);
  const [openShiftModal, setOpenShiftModal] = useState(false);
  const [closeShiftModal, setCloseShiftModal] = useState(false);
  const [openingCash, setOpeningCash] = useState('');
  const [actualCash, setActualCash] = useState('');
  const [duration, setDuration] = useState('0h 0m');

  const shiftOpen = !!currentShift;
  const shiftStart = currentShift?.opened_at
    ? new Date(currentShift.opened_at.replace(' ', 'T') + 'Z').getTime()
    : null;
  const shiftOrders = Number(currentShift?.total_orders || 0);
  const shiftRevenue = Number(currentShift?.total_revenue || 0);
  const shiftCashRevenue = Number(currentShift?.cash_revenue || 0);
  const shiftDiscounts = Number(currentShift?.total_discounts || 0);

  const { confirm, dialog: confirmDialog } = useConfirm();
  // The printers Windows knows about. Only reachable inside the Electron
  // shell; in a browser this stays empty and the picker is not offered.
  const [printers, setPrinters] = useState([]);
  const [lastBackup, setLastBackup] = useState('Never');
  // Which branch this machine reports as. Read from the backend rather than
  // stored here: the identity lives in a file beside the database, and the API
  // deliberately never returns the key itself.
  const [pairing, setPairing] = useState(null);
  const [pairForm, setPairForm] = useState({ cloud_url: '', code: '' });
  const [pairBusy, setPairBusy] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [resetModal, setResetModal] = useState(false);
  const [resetConfirm, setResetConfirm] = useState('');
  const [resetPin, setResetPin] = useState('');
  const [resetBusy, setResetBusy] = useState(false);

  /**
   * Wipe the till's trading history, keeping its set-up.
   *
   * The server takes a copy first and refuses while a shift is open or while
   * sales are still unsent; the latter comes back here as a question, since
   * "the cloud never got these" is a fact the owner may already know.
   */
  const handleReset = async (force = false) => {
    setResetBusy(true);
    try {
      const r = await settingsAPI.reset(resetPin, force);
      setResetModal(false);
      setResetConfirm('');
      setResetPin('');
      const n = Object.values(r.deleted || {}).reduce((a, b) => a + b, 0);
      setToast({ message: `Cleared ${n} record${n === 1 ? '' : 's'}. Copy saved as ${r.safety_copy}.`, type: 'success' });
      refreshSettings();
    } catch (err) {
      if (err.code === 'UNSYNCED') {
        const anyway = await confirm({
          title: 'Some records never reached the dashboard',
          message: err.message + ' If you delete now they are gone from the reports for good.',
          note: 'Pair the till or get it back online and try again to keep them.',
          confirmLabel: 'Delete anyway',
          tone: 'danger',
        });
        if (anyway) { await handleReset(true); return; }
      } else {
        setToast({ message: err.message || 'Could not reset', type: 'error' });
      }
    } finally {
      setResetBusy(false);
    }
  };
  const restoreInputRef = useRef(null);

  useEffect(() => {
    settingsAPI.getAll().then((data) => {
      const p = {
        name: data.restaurant_name || 'Blaze',
        tagline: data.restaurant_tagline || '',
        address: data.restaurant_address || '',
        phone: data.restaurant_phone || '',
        footerMessage: data.receipt_footer || 'Thank you for visiting!',
      };
      setProfile(p);
      setProfileOriginal(p);
      setTax({
        rate: Number(data.tax_rate) || 0,
        currency: data.currency_symbol || 'Rs.',
        position: data.currency_position || 'before',
        enableTax: Number(data.tax_rate) > 0,
        deliveryPrice: Number(data.delivery_price) || 0,
        employeeRate: Number(data.employee_discount_rate) || 0,
      });
      setTaxOriginal({
        rate: Number(data.tax_rate) || 0,
        currency: data.currency_symbol || 'Rs.',
        position: data.currency_position || 'before',
        enableTax: Number(data.tax_rate) > 0,
        deliveryPrice: Number(data.delivery_price) || 0,
        employeeRate: Number(data.employee_discount_rate) || 0,
      });
      setReceiptSettings({
        autoPrint: data.auto_print === 'true',
        showTax: data.show_tax !== 'false',
        showCashier: data.show_cashier !== 'false',
        showOrderNumber: data.show_order_number !== 'false',
        showPayment: data.show_payment !== 'false',
        paperSize: data.paper_size || '80mm',
        printerName: data.printer_name || '',
        printMode: data.print_mode === 'page' ? 'page' : 'escpos',
      });
      if (data.last_backup) setLastBackup(data.last_backup);
    }).catch(() => {});
  }, []);

  /** FIX (Bug 5): load the real shift state from the backend. */
  const loadShiftData = async () => {
    try {
      const [current, history] = await Promise.all([
        shiftsAPI.current(),
        shiftsAPI.history(5),
      ]);
      setCurrentShift(current);
      setShiftHistory(Array.isArray(history) ? history : []);
    } catch (err) {
      console.error('Failed to load shift data:', err);
    } finally {
      setShiftLoading(false);
    }
  };

  useEffect(() => {
    loadShiftData();
  }, []);

  // Keep the open shift's live totals fresh while the screen is showing.
  useEffect(() => {
    if (activeSection !== 'shift') return;
    const poll = setInterval(loadShiftData, 30000);
    return () => clearInterval(poll);
  }, [activeSection]);

  useEffect(() => {
    if (!shiftOpen || !shiftStart) return;
    const interval = setInterval(() => {
      const diff = Date.now() - shiftStart;
      const h = Math.floor(diff / 3600000);
      const m = Math.floor((diff % 3600000) / 60000);
      setDuration(`${h}h ${m}m`);
    }, 1000);
    return () => clearInterval(interval);
  }, [shiftOpen, shiftStart]);

  const profileChanged = profileOriginal && JSON.stringify(profile) !== JSON.stringify(profileOriginal);
  const taxChanged = taxOriginal && JSON.stringify(tax) !== JSON.stringify(taxOriginal);

  const handleSaveProfile = async () => {
    // A manager sends only what is theirs; the server would refuse the rest.
    await settingsAPI.update(isAdmin ? {
      restaurant_name: profile.name,
      restaurant_tagline: profile.tagline,
      restaurant_address: profile.address,
      restaurant_phone: profile.phone,
      receipt_footer: profile.footerMessage,
    } : {
      restaurant_address: profile.address,
      restaurant_phone: profile.phone,
    });
    setProfileOriginal({ ...profile });
    refreshSettings();
    setToast({ message: 'Settings saved successfully', type: 'success' });
  };

  /**
   * Persist a receipt option immediately.
   *
   * These toggles previously only set React state — there was no Save button
   * in this section and nothing ever wrote them to the backend, so every
   * change was lost on navigation. They are switches, so saving on change is
   * the least surprising behaviour.
   */
  const updateReceiptSetting = async (patch) => {
    const next = { ...receiptSettings, ...patch };
    setReceiptSettings(next);
    try {
      await settingsAPI.update({
        auto_print: String(next.autoPrint),
        show_tax: String(next.showTax),
        show_cashier: String(next.showCashier),
        show_order_number: String(next.showOrderNumber),
        show_payment: String(next.showPayment),
        paper_size: next.paperSize,
        printer_name: next.printerName,
        print_mode: next.printMode,
      });
      refreshSettings();
    } catch (err) {
      setToast({ message: err.message || 'Could not save receipt settings', type: 'error' });
    }
  };

  const handleSaveTax = async () => {
    await settingsAPI.update({
      tax_rate: String(tax.enableTax ? tax.rate : 0),
      currency_symbol: tax.currency,
      currency_position: tax.position,
      delivery_price: String(tax.deliveryPrice),
      employee_discount_rate: String(tax.employeeRate),
    });
    setTaxOriginal({ ...tax });
    refreshSettings();
    setToast({ message: 'Tax & pricing saved successfully', type: 'success' });
  };

  const handleLogoUpload = (e) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (ev) => setLogoPreview(ev.target.result);
      reader.readAsDataURL(file);
    }
  };

  /**
   * FIX (Bug 5): the "Choose Backup File" button opened a file picker whose
   * <input> had no onChange handler at all — selecting a file did nothing
   * whatsoever, silently. This is the handler that was missing.
   */
  const handleRestoreFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const ok = await confirm({
      title: 'Restore from a backup?',
      message: 'This replaces everything on this till — orders, menu, staff and settings — with whatever is in that file.',
      detail: file.name,
      note: 'A copy of the current database is saved first, and the restore is applied the next time Blaze POS starts.',
      confirmLabel: 'Replace everything',
      tone: 'danger',
    });
    if (!ok) return;

    setRestoring(true);
    try {
      const result = await settingsAPI.restore(file);
      setToast({ message: result.message || 'Backup restored', type: 'success' });
    } catch (err) {
      setToast({ message: err.message || 'Restore failed', type: 'error' });
    } finally {
      setRestoring(false);
    }
  };

  const handleBackup = async () => {
    try {
      await settingsAPI.backup();
      const now = new Date().toLocaleString();
      setLastBackup(now);
      setToast({ message: 'Backup downloaded successfully', type: 'success' });
    } catch {
      setToast({ message: 'Backup failed', type: 'error' });
    }
  };

  /**
   * FIX (Bug 5): these used to only mutate local React state, so a shift
   * "existed" until you refreshed the page. Both now hit the API.
   */
  const handleStartShift = async () => {
    setShiftBusy(true);
    try {
      await shiftsAPI.open({
        opening_cash: Number(openingCash) || 0,
        staff_id: currentUser?.id || null,
        staff_name: currentUser?.name || 'Unknown',
      });
      await loadShiftData();
      setOpenShiftModal(false);
      setOpeningCash('');
      setToast({ message: 'Shift started', type: 'success' });
    } catch (err) {
      setToast({ message: err.message || 'Could not start shift', type: 'error' });
    } finally {
      setShiftBusy(false);
    }
  };

  const handleCloseShift = async () => {
    setShiftBusy(true);
    try {
      const closed = await shiftsAPI.close({ closing_cash: Number(actualCash) || 0 });
      await loadShiftData();
      setCloseShiftModal(false);
      setActualCash('');
      const variance = Number(closed?.variance || 0);
      setToast({
        message: variance === 0
          ? 'Shift closed — drawer balanced'
          : `Shift closed — drawer ${variance > 0 ? 'over' : 'short'} by ${formatMoney(Math.abs(variance))}`,
        type: variance === 0 ? 'success' : 'error',
      });
    } catch (err) {
      setToast({ message: err.message || 'Could not close shift', type: 'error' });
    } finally {
      setShiftBusy(false);
    }
  };

  /**
   * Expected drawer = opening float + CASH sales only. Card and online sales
   * never touch the till, so counting them was part of why the old figure was
   * meaningless. Computed server-side too; this is just the live preview.
   */
  const expectedCash = shiftOpen
    ? Number(currentShift?.opening_cash || 0) + shiftCashRevenue
    : 0;
  const cashDiff = Number(actualCash) - expectedCash;

  const fieldStyle = (field) => (canEditField(field)
    ? INPUT_STYLE
    : { ...INPUT_STYLE, background: '#F3F4F6', color: '#6B7280', cursor: 'not-allowed' });

  const renderRestaurant = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {!isAdmin && (
        <div style={{
          background: '#F3F4F6', border: '1px solid #E5E7EB', borderRadius: 8,
          padding: '10px 14px', fontSize: 13, color: '#4B5563',
        }}>
          The address and phone number are this branch's own — keep them
          correct here; they print on every receipt. The name, tagline and
          footer are set by the owner.
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <div
          style={{
            width: 80, height: 80, borderRadius: 9999,
            border: '2px dashed #E5E7EB', background: '#F9FAFB',
            display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
          }}
        >
          {logoPreview ? (
            <img src={logoPreview} alt="Logo" style={{ width: 80, height: 80, objectFit: 'cover' }} />
          ) : (
            <Store size={32} color="#D1D5DB" />
          )}
        </div>
        <div>
          <button
            disabled={!isAdmin}
            onClick={() => fileInputRef.current?.click()}
            style={{
              background: '#FFFFFF', border: '1px solid #DC2626', color: '#DC2626',
              height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px', cursor: 'pointer',
            }}
          >
            Upload Logo
          </button>
          <div style={{ fontSize: 12, color: '#6B7280', marginTop: 6 }}>PNG or JPG, min 256x256</div>
          <input ref={fileInputRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={handleLogoUpload} />
        </div>
      </div>

      <div>
        <FieldLabel label="Restaurant Name" />
        <input style={fieldStyle('name')} disabled={!canEditField('name')} value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} />
      </div>
      <div>
        <FieldLabel label="Tagline" helper="Shown below restaurant name on receipts" />
        <input style={fieldStyle('tagline')} disabled={!canEditField('tagline')} value={profile.tagline} onChange={(e) => setProfile({ ...profile, tagline: e.target.value })} />
      </div>
      <div>
        <FieldLabel label="Address" />
        <input style={INPUT_STYLE} value={profile.address} onChange={(e) => setProfile({ ...profile, address: e.target.value })} />
      </div>
      <div>
        <FieldLabel label="Phone Number" />
        <input style={INPUT_STYLE} value={profile.phone} onChange={(e) => setProfile({ ...profile, phone: e.target.value })} />
      </div>
      <div>
        <FieldLabel label="Receipt Footer Message" helper="Printed at the bottom of every receipt" />
        <input style={fieldStyle('footerMessage')} disabled={!canEditField('footerMessage')} value={profile.footerMessage} onChange={(e) => setProfile({ ...profile, footerMessage: e.target.value })} />
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button
          onClick={handleSaveProfile}
          disabled={!profileChanged}
          style={{
            background: profileChanged ? '#DC2626' : '#E5E7EB',
            color: profileChanged ? '#FFFFFF' : '#9CA3AF',
            height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px',
            border: 'none', cursor: profileChanged ? 'pointer' : 'not-allowed',
          }}
        >
          Save
        </button>
      </div>
    </div>
  );

  const renderTax = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      <Toggle
        value={tax.enableTax}
        onChange={(v) => setTax({ ...tax, enableTax: v })}
        label="Enable Tax on Orders"
        hint="Adds tax to every order total"
      />
      <div>
        <FieldLabel label="Tax Rate" helper="Percentage added to subtotal" />
        <input
          type="number"
          disabled={!tax.enableTax}
          value={tax.rate}
          onChange={(e) => setTax({ ...tax, rate: Number(e.target.value) })}
          style={{ ...INPUT_STYLE, width: 120, opacity: tax.enableTax ? 1 : 0.5 }}
        />
      </div>
      <div>
        <FieldLabel
          label="Staff Discount"
          helper="Percentage taken off when the cashier marks an order as a staff purchase"
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input
            type="number"
            min="0"
            max="100"
            value={tax.employeeRate}
            onChange={(e) => setTax({ ...tax, employeeRate: Math.max(0, Math.min(100, Number(e.target.value))) })}
            style={{ ...INPUT_STYLE, width: 120 }}
          />
          <span style={{ fontSize: 13, color: '#6B7280' }}>%</span>
        </div>
      </div>
      <div>
        <FieldLabel label="Currency Symbol" />
        <SegmentedButton
          options={[{ value: 'Rs.', label: 'Rs.' }, { value: '$', label: '$' }, { value: '£', label: '£' }, { value: 'AED', label: 'AED' }]}
          value={tax.currency}
          onChange={(v) => setTax({ ...tax, currency: v })}
        />
      </div>
      <div>
        <FieldLabel label="Currency Position" />
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          {[
            { value: 'before', preview: `${tax.currency} 500` },
            { value: 'after', preview: `500 ${tax.currency}` },
          ].map((opt) => (
            <button
              key={opt.value}
              onClick={() => setTax({ ...tax, position: opt.value })}
              style={{
                padding: '10px 16px', borderRadius: 8, fontSize: 13, cursor: 'pointer',
                background: tax.position === opt.value ? '#DC2626' : '#FFFFFF',
                color: tax.position === opt.value ? '#FFFFFF' : '#374151',
                border: tax.position === opt.value ? '1px solid #DC2626' : '1px solid #E5E7EB',
              }}
            >
              {opt.value === 'before' ? `Before amount (${opt.preview})` : `After amount (${opt.preview})`}
            </button>
          ))}
        </div>
      </div>
      <div>
        <FieldLabel label="Delivery Price" helper="Added to orders when Delivery is selected (e.g. Rs. 150)" />
        <input
          type="number"
          min="0"
          value={tax.deliveryPrice}
          onChange={(e) => setTax({ ...tax, deliveryPrice: Number(e.target.value) })}
          style={{ ...INPUT_STYLE, width: 160 }}
        />
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button
          onClick={handleSaveTax}
          disabled={!taxChanged}
          style={{
            background: taxChanged ? '#DC2626' : '#E5E7EB',
            color: taxChanged ? '#FFFFFF' : '#9CA3AF',
            height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px',
            border: 'none', cursor: taxChanged ? 'pointer' : 'not-allowed',
          }}
        >
          Save
        </button>
      </div>
    </div>
  );

  const renderReceipt = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <Toggle value={receiptSettings.autoPrint} onChange={(v) => updateReceiptSetting({ autoPrint: v })} label="Auto-print after charge" hint="Automatically sends to printer when order is completed" />
      <Toggle value={receiptSettings.showTax} onChange={(v) => updateReceiptSetting({ showTax: v })} label="Show tax on receipt" hint="Displays tax breakdown line" />
      <Toggle value={receiptSettings.showCashier} onChange={(v) => updateReceiptSetting({ showCashier: v })} label="Show cashier name" hint="Prints who processed the order" />
      <Toggle value={receiptSettings.showOrderNumber} onChange={(v) => updateReceiptSetting({ showOrderNumber: v })} label="Show order number" hint="Prints the order # at the top" />
      <Toggle value={receiptSettings.showPayment} onChange={(v) => updateReceiptSetting({ showPayment: v })} label="Show payment method" hint="Prints Cash or Card" />
      <div>
        <FieldLabel label="Paper Size" />
        <SegmentedButton
          options={[{ value: '58mm', label: '58mm' }, { value: '80mm', label: '80mm' }]}
          value={receiptSettings.paperSize}
          onChange={(v) => updateReceiptSetting({ paperSize: v })}
        />
      </div>
    </div>
  );

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.blazePOS : null;
    if (!api?.listPrinters) return;
    api.listPrinters().then(setPrinters).catch(() => setPrinters([]));
  }, []);

  const renderPrinter = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {/*
        Which printer, by name.
        
        This is what lets the till print each receipt at its exact length. The
        print dialog can only offer the paper sizes the driver advertises, and
        on a roll printer those are fixed lengths — so a short receipt is fed
        onto a long page and the remainder comes off blank. Naming the printer
        here lets the app ask for a custom page instead, and the roll stops
        where the receipt ends.

        Left unset, printing goes through the usual dialog exactly as before.
      */}
      {printers.length > 0 && (
        <div>
          <FieldLabel label="Receipt Printer" />
          <select
            value={receiptSettings.printerName || ''}
            onChange={(e) => updateReceiptSetting({ printerName: e.target.value })}
            style={{ ...INPUT_STYLE, cursor: 'pointer' }}
          >
            <option value="">Ask me each time (use the print dialog)</option>
            {printers.map(p => (
              <option key={p.name} value={p.name}>
                {p.displayName}{p.isDefault ? ' — Windows default' : ''}
              </option>
            ))}
          </select>
          <div style={{ fontSize: 12, color: '#6B7280', marginTop: 6 }}>
            {receiptSettings.printerName
              ? 'Receipts print straight to this printer, each cut to its own length, with no dialog.'
              : 'Choose your thermal printer to print without a dialog and stop the roll at the end of each receipt.'}
          </div>

          {/*
            How the receipt reaches that printer.

            Direct sends printer commands — text, feed, cut — and the printer
            feeds exactly what it prints. Page printing hands the driver a page
            of an exact size and trusts it to honour that; the BC-87AC's driver
            does not, and wrapped every receipt in a form's worth of blank
            paper. Direct is the default because it is what a receipt printer
            is built for; page printing stays for the rare printer that is not
            ESC/POS, such as printing to PDF while testing.
          */}
          {receiptSettings.printerName && (
            <div style={{ marginTop: 14 }}>
              <FieldLabel label="Print Method" />
              <SegmentedButton
                options={[
                  { value: 'escpos', label: 'Direct (thermal)' },
                  { value: 'page', label: 'Windows page printing' },
                ]}
                value={receiptSettings.printMode || 'escpos'}
                onChange={(v) => updateReceiptSetting({ printMode: v })}
              />
              <div style={{ fontSize: 12, color: '#6B7280', marginTop: 6 }}>
                {(receiptSettings.printMode || 'escpos') === 'escpos'
                  ? 'Sends printer commands straight to the printer. The roll feeds exactly the length of the receipt and cuts after each copy. Use this for any 58mm or 80mm receipt printer.'
                  : 'Lays the receipt out as a page for the printer driver. Only for a printer that is not a receipt printer, or for printing to PDF.'}
              </div>
            </div>
          )}
        </div>
      )}

      <div>
        <FieldLabel label="Printer Type" />
        <SegmentedButton
          options={[{ value: 'USB', label: 'USB' }, { value: 'Network', label: 'Network' }, { value: 'Bluetooth', label: 'Bluetooth' }]}
          value={printerType}
          onChange={setPrinterType}
        />
      </div>
      {printerType === 'Network' && (
        <div>
          <FieldLabel label="Printer IP Address" />
          <input style={{ ...INPUT_STYLE, width: 200 }} placeholder="192.168.1.100" value={printerIP} onChange={(e) => setPrinterIP(e.target.value)} />
        </div>
      )}
      {/* FIX (Bug 5): this used to be a status dot driven by `printerConnected`,
          a state variable that was never once set to true — so it permanently
          read "No Printer Found" regardless of your actual setup. Blaze POS
          prints through the operating system's own print dialog, so there is
          no connection to detect. Replaced with an accurate explanation. */}
      <div style={{
        display: 'flex', alignItems: 'flex-start', gap: 10,
        background: '#FEEFD0', border: '1px solid #F2D9A0',
        borderRadius: 8, padding: 12,
      }}>
        <Printer size={16} color="#92400E" style={{ marginTop: 1, flexShrink: 0 }} />
        <div style={{ fontSize: 13, color: '#92400E', lineHeight: 1.5 }}>
          Receipts print through your computer's print dialog, so any printer
          installed in Windows will work — including USB and network thermal
          printers. Set your receipt printer as the Windows default and choose
          the matching paper size above.
        </div>
      </div>
      <button
        onClick={() => window.print()}
        className="flex items-center gap-2"
        style={{
          background: '#FFFFFF', border: '1px solid #DC2626', color: '#DC2626',
          height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px', cursor: 'pointer',
        }}
      >
        <Printer size={16} /> Send Test Print
      </button>
    </div>
  );

  const renderShift = () => (
    <div>
      {!shiftOpen ? (
        <div
          style={{
            border: '2px dashed #E5E7EB', borderRadius: 12, padding: 40,
            textAlign: 'center', marginBottom: 24,
          }}
        >
          <Clock size={40} color="#9CA3AF" style={{ margin: '0 auto 12px' }} />
          <div style={{ fontSize: 16, fontWeight: 600, color: '#374151', marginBottom: 16 }}>No Active Shift</div>
          <button
            onClick={() => setOpenShiftModal(true)}
            style={{
              background: '#DC2626', color: '#FFFFFF', height: 40, borderRadius: 8,
              fontWeight: 600, fontSize: 14, padding: '0 20px', border: 'none', cursor: 'pointer',
            }}
          >
            Open Shift
          </button>
        </div>
      ) : (
        <div style={{ border: '2px solid #22C55E', borderRadius: 12, padding: 24, marginBottom: 24 }}>
          <div style={{ fontSize: 14, color: '#374151', marginBottom: 8 }}>
            Shift Started: {shiftStart ? new Date(shiftStart).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '9:00 AM'}
          </div>
          <div style={{ fontSize: 14, color: '#374151', marginBottom: 8 }}>Duration: {duration}</div>
          <div style={{ fontSize: 14, color: '#374151', marginBottom: 8 }}>Opened by: {currentShift?.staff_name || '—'}</div>
          <div style={{ fontSize: 14, color: '#374151', marginBottom: 8 }}>Opening float: {formatMoney(currentShift?.opening_cash || 0)}</div>
          <div style={{ fontSize: 14, color: '#374151', marginBottom: 8 }}>Orders so far: {shiftOrders}</div>
          <div style={{ fontSize: 14, color: '#374151', marginBottom: 8 }}>Revenue so far: {formatMoney(shiftRevenue)}</div>
          <div style={{ fontSize: 13, color: '#6B7280', marginBottom: 8 }}>
            Cash: {formatMoney(shiftCashRevenue)} · Card/Online: {formatMoney(currentShift?.non_cash_revenue || 0)}
          </div>
          <div style={{ fontSize: 13, color: '#6B7280', marginBottom: 16 }}>
            Expected in drawer: {formatMoney(expectedCash)}
          </div>
          <button
            onClick={() => setCloseShiftModal(true)}
            style={{
              background: '#FFFFFF', border: '1px solid #EF4444', color: '#EF4444',
              height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px', cursor: 'pointer',
            }}
          >
            {shiftBusy ? 'Closing…' : 'Close Shift'}
          </button>
        </div>
      )}

      <div style={{ fontSize: 14, fontWeight: 700, color: '#111827', marginBottom: 12 }}>Recent Shifts</div>
      {shiftLoading && (
        <div style={{ fontSize: 13, color: '#9CA3AF', padding: '10px 0' }}>Loading shifts…</div>
      )}

      {!shiftLoading && shiftHistory.length === 0 && (
        <div style={{ fontSize: 13, color: '#9CA3AF', padding: '10px 0' }}>
          No closed shifts yet.
        </div>
      )}

      {shiftHistory.map((sh) => {
        const opened = sh.opened_at ? new Date(sh.opened_at.replace(' ', 'T') + 'Z') : null;
        const closed = sh.closed_at ? new Date(sh.closed_at.replace(' ', 'T') + 'Z') : null;
        const fmtTime = (d) => (d ? d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '—');
        const variance = Number(sh.variance || 0);
        return (
          <div key={sh.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 0', borderBottom: '1px solid #F3F4F6' }}>
            <div style={{ fontSize: 13, color: '#374151' }}>
              {opened ? opened.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—'}
              {' · '}{fmtTime(opened)}–{fmtTime(closed)}
              {' · '}{sh.total_orders} orders
              {' · '}{formatMoney(sh.total_revenue || 0)}
              {' · '}{sh.staff_name || '—'}
            </div>
            <div style={{
              fontSize: 12, fontWeight: 700,
              color: variance === 0 ? '#16A34A' : '#DC2626',
            }}>
              {variance === 0
                ? 'Balanced'
                : `${variance > 0 ? '+' : '−'}${formatMoney(Math.abs(variance))}`}
            </div>
          </div>
        );
      })}
    </div>
  );

  /*
   * Which branch this machine is.
   *
   * Loaded on demand rather than at mount: an unpaired till has no cloud to
   * ask, and a manager never opens this section.
   */
  const loadPairing = async () => {
    try { setPairing(await syncAPI.status()); }
    catch (err) { setPairing({ error: err.message }); }
  };

  useEffect(() => { if (activeSection === 'branch') loadPairing(); }, [activeSection]);

  const handlePair = async () => {
    const paired = pairing && pairing.paired;
    if (paired && !(await confirm({
      title: 'Pair this till again?',
      message: 'Only do this if you are moving this machine to a different branch, or reconnecting it after a problem.',
      detail: `Currently set up as ${pairing.branch_name || 'a branch'}.`,
      note: 'Sales already recorded here keep the branch they were rung up at, and anything not yet sent refuses to move to a different branch.',
      confirmLabel: 'Pair again',
      tone: 'warning',
    }))) return;

    setPairBusy(true);
    try {
      const result = await syncAPI.pair(pairForm.cloud_url.trim(), pairForm.code.trim());
      setPairing(result);
      setPairForm({ cloud_url: pairForm.cloud_url, code: '' });
      setToast({ message: `This till is now ${result.branch_name}.`, type: 'success' });
    } catch (err) {
      setToast({ message: err.message || 'Pairing failed', type: 'error' });
    } finally {
      setPairBusy(false);
    }
  };

  const renderBranch = () => {
    const paired = pairing && pairing.paired;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
        <div style={{ ...CARD_STYLE, padding: 20 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: '#111827' }}>This till</div>
          <div style={{ fontSize: 13, color: '#6B7280', marginTop: 4 }}>
            Which branch this computer reports as. Every sale, shift and expense
            rung up here is filed under it.
          </div>

          {!pairing ? (
            <div style={{ fontSize: 13, color: '#9CA3AF', marginTop: 14 }}>Checking…</div>
          ) : paired ? (
            <div style={{ marginTop: 14, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 20px', fontSize: 13.5 }}>
              <span style={{ color: '#6B7280' }}>Status</span>
              <span style={{ color: '#059669', fontWeight: 700 }}>Connected</span>
              <span style={{ color: '#6B7280' }}>Branch</span>
              <span style={{ fontWeight: 700, color: '#111827' }}>
                {pairing.branch_name || '—'}{' '}
                <span style={{ color: '#9CA3AF', fontWeight: 500 }}>(id {pairing.branch_id})</span>
              </span>
              <span style={{ color: '#6B7280' }}>Cloud</span>
              <span style={{ color: '#374151' }}>{pairing.cloud_url}</span>
              <span style={{ color: '#6B7280' }}>Key</span>
              {/*
                Never the key itself. publicStatus() on the backend returns
                whether one is present and nothing more, so it cannot leak
                through this screen even by mistake.
              */}
              <span style={{ color: '#374151' }}>{pairing.key_present ? '••••••••' : 'missing'}</span>
              {pairing.last_success_at && (
                <>
                  <span style={{ color: '#6B7280' }}>Last reported</span>
                  <span style={{ color: '#374151' }}>{new Date(pairing.last_success_at).toLocaleString()}</span>
                </>
              )}
              {pairing.queue_depth > 0 && (
                <>
                  <span style={{ color: '#6B7280' }}>Waiting to send</span>
                  <span style={{ color: '#B45309', fontWeight: 600 }}>{pairing.queue_depth} records</span>
                </>
              )}
            </div>
          ) : (
            <div style={{
              marginTop: 14, background: '#FEEFD0', border: '1px solid #F2D9A0',
              borderRadius: 8, padding: 12, fontSize: 13, color: '#92400E',
            }}>
              This till is not set up for a branch yet. It works normally and
              keeps selling, but nothing reaches head office and it has no
              off-machine backup.
            </div>
          )}
        </div>

        <div style={{ ...CARD_STYLE, padding: 20 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: '#111827' }}>
            {paired ? 'Move this till to a branch' : 'Set this till up'}
          </div>
          <div style={{ fontSize: 13, color: '#6B7280', marginTop: 4 }}>
            Ask head office for a pairing code, then type it here. The code
            works once and expires after a day.
          </div>

          <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 420 }}>
            <div>
              <label style={{ fontSize: 13, fontWeight: 600, color: '#374151' }}>Cloud address</label>
              <input
                style={{ ...INPUT_STYLE, width: '100%', marginTop: 6 }}
                placeholder="https://blaze.virtiqosolutions.com"
                value={pairForm.cloud_url || pairing?.cloud_url || ''}
                onChange={(e) => setPairForm({ ...pairForm, cloud_url: e.target.value })}
              />
            </div>
            <div>
              <label style={{ fontSize: 13, fontWeight: 600, color: '#374151' }}>Pairing code</label>
              <input
                style={{
                  ...INPUT_STYLE, width: '100%', marginTop: 6, letterSpacing: 3,
                  fontSize: 18, fontWeight: 700, textTransform: 'uppercase',
                }}
                placeholder="8F3K-29PQ"
                value={pairForm.code}
                onChange={(e) => setPairForm({ ...pairForm, code: e.target.value })}
              />
            </div>
            <button
              onClick={handlePair}
              disabled={pairBusy || !pairForm.code.trim()}
              style={{
                background: '#DC2626', color: '#FFFFFF', height: 40, borderRadius: 8,
                fontWeight: 600, fontSize: 14, padding: '0 20px', border: 'none',
                cursor: pairBusy ? 'not-allowed' : 'pointer',
                opacity: pairBusy || !pairForm.code.trim() ? 0.6 : 1, alignSelf: 'flex-start',
              }}
            >
              {pairBusy ? 'Connecting…' : paired ? 'Pair again' : 'Pair this till'}
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderBackup = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/*
        Downloading the whole database stays with the owner. The file is every
        order, every customer's address and telephone number, and every
        manager's expenses — handing it over would undo, in one click, the rule
        that a manager sees only their own figures. Nothing is lost by it: the
        till sends a copy to head office every half hour on its own, and the
        owner can download any of them from the dashboard.
      */}
      {isAdmin && (
      <div style={{ ...CARD_STYLE, padding: 20 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: '#111827' }}>Backup Data</div>
        <div style={{ fontSize: 13, color: '#6B7280', marginTop: 4 }}>Save a copy of all your data to your computer</div>
        <div style={{ fontSize: 13, color: '#6B7280', marginTop: 8 }}>Last backup: {lastBackup}</div>
        <button
          onClick={handleBackup}
          className="flex items-center gap-2"
          style={{
            marginTop: 16, background: '#DC2626', color: '#FFFFFF',
            height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px', border: 'none', cursor: 'pointer',
          }}
        >
          <Download size={16} /> Backup Now
        </button>
      </div>
      )}

      <div style={{ ...CARD_STYLE, padding: 20 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: '#111827' }}>Restore from Backup</div>
        <div style={{ fontSize: 13, color: '#6B7280', marginTop: 4 }}>Load data from a previous backup file</div>
        <div style={{
          marginTop: 12, background: '#FEEFD0', border: '1px solid #F2D9A0',
          borderRadius: 8, padding: 12, fontSize: 13, color: '#92400E',
        }}>
          ⚠️ Restoring will replace all current data. This cannot be undone.
        </div>
        <button
          onClick={() => restoreInputRef.current?.click()}
          disabled={restoring}
          style={{
            marginTop: 16, background: '#FFFFFF', border: '1px solid #DC2626', color: '#DC2626',
            height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px',
            cursor: restoring ? 'not-allowed' : 'pointer', opacity: restoring ? 0.6 : 1,
          }}
        >
          {restoring ? 'Verifying backup…' : 'Choose Backup File'}
        </button>
        <input
          ref={restoreInputRef}
          type="file"
          accept=".db"
          onChange={handleRestoreFile}
          style={{ display: 'none' }}
        />
      </div>

      {/*
        Clearing the trading history is open to the manager as well: like
        restoring, it is done at the machine after a testing period by whoever
        is there. The server asks for their own PIN again and keeps a copy.
      */}
      <div style={{
        border: '1px solid #FEE2E2', background: '#FFF5F5', borderRadius: 12, padding: 20,
      }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: '#DC2626' }}>Danger Zone</div>
        <div style={{ fontSize: 13, color: '#6B7280', marginTop: 4 }}>
          Delete every order, held ticket, shift, expense and customer from this
          till — for a clean start after testing. The menu, deals, inventory,
          recipes, staff, settings and pairing all stay.
        </div>
        <button
          onClick={() => setResetModal(true)}
          style={{
            marginTop: 16, background: '#FFFFFF', border: '1px solid #EF4444', color: '#EF4444',
            height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px', cursor: 'pointer',
          }}
        >
          Clear Trading Data
        </button>
      </div>
    </div>
  );

  const handleSendReport = async () => {
    try {
      setIsGeneratingPdf(true);
      
      // 1. Try Automatic WhatsApp Send First
      setToast({ message: 'Sending automatic report...', type: 'info' });
      let autoSuccess = false;
      try {
        const response = await fetch('http://localhost:3001/api/whatsapp/send-daily-report', { method: 'POST' });
        if (response.ok) {
          autoSuccess = true;
          setToast({ message: 'Report sent automatically via WhatsApp!', type: 'success' });
        } else {
          console.warn('Auto-send failed, falling back to manual generation.');
        }
      } catch (err) {
        console.warn('Auto-send error, falling back to manual generation.', err);
      }

      if (autoSuccess) {
        setIsGeneratingPdf(false);
        return;
      }

      // 2. Fallback: Manual PDF Generation & Share
      setToast({ message: 'Generating manual report PDF...', type: 'info' });
      const today = localDay();
      const data = await reportsAPI.kpi({ startDate: today, endDate: today }).catch(() => ({}));
      
      const totalRevenue = data.total_revenue || 0;
      const totalOrders = data.total_orders || 0;
      
      const topItemsData = await reportsAPI.topItems({ startDate: today, endDate: today }).catch(() => []);
      const topItems = Array.isArray(topItemsData) ? topItemsData.slice(0, 5) : [];
      
      const dateStr = new Date().toLocaleDateString('en-PK', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      
      // 1. Generate PDF
      const { jsPDF } = await import('jspdf');
      const doc = new jsPDF();
      
      // Header
      doc.setFillColor(220, 38, 38); // Brand red header
      doc.rect(0, 0, 210, 40, 'F');
      
      doc.setTextColor(255, 255, 255);
      doc.setFontSize(22);
      doc.setFont("helvetica", "bold");
      doc.text("TASTY BITES - DAILY REPORT", 105, 20, { align: "center" });
      
      doc.setFontSize(12);
      doc.setFont("helvetica", "normal");
      doc.text(`Date: ${dateStr}`, 105, 30, { align: "center" });
      
      doc.setTextColor(0, 0, 0);
      
      // Overview Section
      doc.setFontSize(16);
      doc.setFont("helvetica", "bold");
      doc.text("Daily Insights (Aaj Ka Khulasa)", 20, 60);
      
      doc.setDrawColor(200, 200, 200);
      doc.line(20, 65, 190, 65);
      
      doc.setFontSize(12);
      doc.setFont("helvetica", "normal");
      doc.text(`Total Orders (Kul Orders):`, 20, 75);
      doc.setFont("helvetica", "bold");
      doc.text(`${totalOrders}`, 150, 75);
      
      doc.setFont("helvetica", "normal");
      doc.text(`Total Revenue (Kul Aamdani):`, 20, 85);
      doc.setFont("helvetica", "bold");
      doc.text(formatMoney(totalRevenue), 150, 85);
      
      let y = 105;
      if (topItems.length > 0) {
        doc.setFontSize(16);
        doc.setFont("helvetica", "bold");
        doc.text("Top Selling Items (Sab Se Zyada Bikne Wale)", 20, 105);
        doc.line(20, 110, 190, 110);
        y = 120;
        
        doc.setFontSize(12);
        topItems.forEach((item, index) => {
          doc.setFont("helvetica", "normal");
          doc.text(`${index + 1}. ${item.name || 'Item'}`, 20, y);
          doc.setFont("helvetica", "bold");
          doc.text(`Qty: ${item.total_qty || 0}`, 150, y);
          y += 10;
        });
        y += 10;
      }
      
      // Footer / AI Insight
      doc.setFontSize(16);
      doc.setFont("helvetica", "bold");
      doc.text("Summary (Nateeja)", 20, y);
      doc.line(20, y + 5, 190, y + 5);
      
      doc.setFontSize(12);
      doc.setFont("helvetica", "normal");
      const insightText = totalOrders > 0 
        ? `Aaj ki sales report kafi achi hai! Total ${totalOrders} orders receive hue hain aur overall revenue ${formatMoney(totalRevenue)} raha. Keep it up and try to push more sales on the top items!`
        : `Aaj abhi tak koi order receive nahi hua.`;
      
      const splitText = doc.splitTextToSize(insightText, 170);
      doc.text(splitText, 20, y + 15);
      
      const pdfBlob = doc.output('blob');
      const fileName = `TastyBites_Daily_Report_${today}.pdf`;
      const pdfFile = new File([pdfBlob], fileName, { type: 'application/pdf' });
      
      const textMsg = `*Aaj Ki Report (${dateStr})*\n\n*Orders:* ${totalOrders}\n*Revenue:* ${formatMoney(totalRevenue)}\n\n_Detailed report PDF file attach kar di gayi hai!_`;
      
      // 2. Share or Download
      let shared = false;
      if (navigator.canShare && navigator.canShare({ files: [pdfFile] })) {
        try {
          await navigator.share({
            title: 'Daily Report',
            text: textMsg,
            files: [pdfFile]
          });
          setToast({ message: 'Shared successfully', type: 'success' });
          shared = true;
        } catch (e) {
          console.log('Share API failed or cancelled', e);
        }
      }
      
      if (!shared) {
        // Fallback: Download the file and open WhatsApp web
        doc.save(fileName);
        
        const encodedText = encodeURIComponent(textMsg + "\n\n(Please attach the downloaded PDF file)");
        const phone = '923195304725';
        const url = `https://wa.me/${phone}?text=${encodedText}`;
        
        window.open(url, '_blank');
        setToast({ message: 'Downloaded PDF. Please attach it on WhatsApp...', type: 'warning' });
      }
      
    } catch (error) {
      console.error('Report error:', error);
      setToast({ message: 'Failed to generate report', type: 'error' });
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  const renderReports = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <div style={{ ...CARD_STYLE, padding: 20 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: '#111827' }}>Daily Summary Report</div>
        <div style={{ fontSize: 13, color: '#6B7280', marginTop: 4 }}>Send today's sales and orders summary via WhatsApp</div>
        <button
          onClick={handleSendReport}
          disabled={isGeneratingPdf}
          className="flex items-center gap-2"
          style={{
            marginTop: 16, background: isGeneratingPdf ? '#86EFAC' : '#25D366', color: '#FFFFFF',
            height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px', border: 'none', 
            cursor: isGeneratingPdf ? 'not-allowed' : 'pointer', transition: 'all 0.2s ease-in-out'
          }}
        >
          {isGeneratingPdf ? (
            <>
              <svg className="animate-spin -ml-1 mr-2 h-4 w-4 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
              </svg>
              Generating PDF...
            </>
          ) : (
            <>
              <Send size={16} /> Send to WhatsApp (03195304725)
            </>
          )}
        </button>
      </div>
    </div>
  );

  const sectionRenderers = {
    restaurant: renderRestaurant,
    tax: renderTax,
    receipt: renderReceipt,
    printer: renderPrinter,
    shift: renderShift,
    branch: renderBranch,
    backup: renderBackup,
    reports: renderReports,
  };

  return (
    <div style={{ flex: 1, height: '100vh', overflow: 'hidden', display: 'flex', flexDirection: 'column', background: '#FFFFFF', fontFamily: "'Inter', sans-serif" }}>
      <div style={{ padding: 24, flex: 1, overflow: 'auto' }}>
        <PageHeader title="Settings" />
        <div style={{ display: 'flex', gap: 20 }}>
          <nav style={{ ...CARD_STYLE, width: 200, flexShrink: 0, padding: 8 }}>
            {NAV_ITEMS.filter(({ id }) => isAdmin || !OWNER_ONLY.has(id)).map(({ id, label, icon: Icon }) => {
              const active = activeSection === id;
              const readOnly = !canEditSection(id);
              return (
                <button
                  key={id}
                  onClick={() => setActiveSection(id)}
                  className="flex items-center"
                  style={{
                    width: '100%', gap: 10, padding: '10px 14px', borderRadius: 8,
                    fontSize: 14, fontWeight: 500, border: 'none', cursor: 'pointer',
                    background: active ? '#FEEFD0' : 'transparent',
                    color: active ? '#DC2626' : '#6B7280',
                  }}
                >
                  <Icon size={18} style={{ color: active ? '#DC2626' : '#6B7280' }} />
                  <span style={{ flex: 1, textAlign: 'left' }}>{label}</span>
                  {/* A small marker, so the greying below is expected rather
                      than looking like something failed to load. */}
                  {readOnly && (
                    <span style={{ fontSize: 10, color: '#9CA3AF', fontWeight: 600 }}>view</span>
                  )}
                </button>
              );
            })}
            {/* The app build this till is running, so its version is verifiable
                here rather than from a shortcut's date or Windows settings. */}
            {appVersion && (
              <div style={{
                padding: '12px 14px 6px', marginTop: 6, borderTop: '1px solid #F3F4F6',
                fontSize: 11, color: '#9CA3AF', fontWeight: 600,
              }}>
                Version {appVersion}
              </div>
            )}
          </nav>
          <div style={{ ...CARD_STYLE, flex: 1, padding: 28, minHeight: 500 }}>
            {/*
              A section a manager may read but not change is shown, greyed and
              inert, rather than hidden. Knowing what the till is configured
              with is useful even when changing it is not yours to do — and a
              screen that silently omits half its sections is more confusing
              than one that explains why.

              pointerEvents rather than disabling each field: this section has
              dozens of inputs across several renderers, and one missed
              `disabled` would be a control that appears to work and then fails
              at the server.
            */}
            {!canEditSection(activeSection) && activeSection !== 'restaurant' && (
              <div style={{
                background: '#F3F4F6', border: '1px solid #E5E7EB', borderRadius: 8,
                padding: '10px 14px', marginBottom: 20, fontSize: 13, color: '#4B5563',
              }}>
                These are set by the owner and are the same across the shop. You
                can see what this till is using, but not change it here.
              </div>
            )}
            <div style={canEditSection(activeSection) || activeSection === 'restaurant' ? undefined : {
              pointerEvents: 'none', opacity: 0.6, userSelect: 'text',
            }}>
              {sectionRenderers[activeSection]?.()}
            </div>
          </div>
        </div>
      </div>

      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}

      <Modal isOpen={openShiftModal} onClose={() => setOpenShiftModal(false)} title="Open Shift">
        <div>
          <FieldLabel label={`Opening Cash Amount (${currencySymbol})`} />
          <input style={INPUT_STYLE} type="number" value={openingCash} onChange={(e) => setOpeningCash(e.target.value)} />
          <button
            onClick={handleStartShift}
            disabled={shiftBusy}
            style={{
              marginTop: 20,
              background: shiftBusy ? '#E5E7EB' : '#111111',
              color: shiftBusy ? '#9CA3AF' : '#FFFFFF',
              height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px', border: 'none', cursor: 'pointer',
            }}
          >
            {shiftBusy ? 'Starting…' : 'Start Shift'}
          </button>
        </div>
      </Modal>

      <Modal isOpen={closeShiftModal} onClose={() => setCloseShiftModal(false)} title="Close Shift" width={520}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: 14, color: '#374151' }}>Start: {shiftStart ? new Date(shiftStart).toLocaleTimeString() : '—'}</div>
          <div style={{ fontSize: 14, color: '#374151' }}>End: {new Date().toLocaleTimeString()}</div>
          <div style={{ fontSize: 14, color: '#374151' }}>Total orders: {shiftOrders}</div>
          <div style={{ fontSize: 14, color: '#374151' }}>Total revenue: {formatMoney(shiftRevenue)}</div>
          <div style={{ fontSize: 14, color: '#374151' }}>Total discounts given: {formatMoney(shiftDiscounts)}</div>
          <div style={{ fontSize: 13, color: '#6B7280', paddingTop: 4, borderTop: '1px solid #F3F4F6' }}>
            Opening float: {formatMoney(currentShift?.opening_cash || 0)}
            {' + '}Cash sales: {formatMoney(shiftCashRevenue)}
          </div>
          <div style={{ fontSize: 14, fontWeight: 600, color: '#111827' }}>
            Expected cash in drawer: {formatMoney(expectedCash)}
          </div>
          <div style={{ fontSize: 12, color: '#9CA3AF' }}>
            Card and online sales are excluded — they never enter the till.
          </div>
          <div>
            <FieldLabel label="Actual Cash Count" />
            <input style={INPUT_STYLE} type="number" value={actualCash} onChange={(e) => setActualCash(e.target.value)} />
          </div>
          {actualCash && (
            <div style={{ fontSize: 14, fontWeight: 600, color: cashDiff >= 0 ? '#16A34A' : '#DC2626' }}>
              Cash Difference: {cashDiff >= 0 ? '+' : ''}{formatMoney(cashDiff)}
            </div>
          )}
          <button
            onClick={handleCloseShift}
            disabled={shiftBusy || actualCash === ''}
            style={{
              marginTop: 8,
              background: shiftBusy || actualCash === '' ? '#E5E7EB' : '#111111',
              color: shiftBusy || actualCash === '' ? '#9CA3AF' : '#FFFFFF',
              height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px', border: 'none', cursor: 'pointer',
            }}
          >
            Close Shift
          </button>
        </div>
      </Modal>

      <Modal isOpen={resetModal} onClose={() => { setResetModal(false); setResetConfirm(''); setResetPin(''); }} title="Clear Trading Data">
        <div style={{ display: 'flex', gap: 16, marginBottom: 16, fontSize: 13 }}>
          <div style={{ flex: 1, background: '#FFF5F5', border: '1px solid #FEE2E2', borderRadius: 8, padding: 12 }}>
            <div style={{ fontWeight: 700, color: '#DC2626', marginBottom: 6 }}>Deleted</div>
            <div style={{ color: '#4B5563', lineHeight: 1.6 }}>Orders and receipts<br />Held tickets<br />Shifts<br />Expenses<br />Customers</div>
          </div>
          <div style={{ flex: 1, background: '#F0FDF4', border: '1px solid #DCFCE7', borderRadius: 8, padding: 12 }}>
            <div style={{ fontWeight: 700, color: '#16A34A', marginBottom: 6 }}>Kept</div>
            <div style={{ color: '#4B5563', lineHeight: 1.6 }}>Menu, variants and deals<br />Inventory and recipes<br />Staff and PINs<br />Settings<br />Branch pairing</div>
          </div>
        </div>
        <p style={{ fontSize: 13, color: '#6B7280', marginBottom: 16, lineHeight: 1.5 }}>
          A copy of the database is saved first, and anything not yet sent to the
          dashboard is sent before deleting. Order numbers carry on from where
          they are. The shift must be closed.
        </p>
        <FieldLabel label="Your PIN" />
        <input style={INPUT_STYLE} type="password" inputMode="numeric" value={resetPin}
          onChange={(e) => setResetPin(e.target.value)} placeholder="Your PIN" autoComplete="off" />
        <div style={{ height: 12 }} />
        <FieldLabel label="Type DELETE to confirm" />
        <input style={INPUT_STYLE} value={resetConfirm} onChange={(e) => setResetConfirm(e.target.value)} placeholder="DELETE" />
        {(() => { const ready = resetConfirm === 'DELETE' && resetPin.length >= 4 && !resetBusy; return (
        <button
          disabled={!ready}
          onClick={() => handleReset(false)}
          style={{
            marginTop: 16, background: ready ? '#EF4444' : '#E5E7EB',
            color: ready ? '#FFFFFF' : '#9CA3AF',
            height: 40, borderRadius: 8, fontWeight: 600, fontSize: 14, padding: '0 20px',
            border: 'none', cursor: ready ? 'pointer' : 'not-allowed',
          }}
        >
          {resetBusy ? 'Clearing…' : 'Clear Trading Data'}
        </button>
        ); })()}
      </Modal>

      {confirmDialog}
    </div>
  );
}
