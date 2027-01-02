import { localDay } from '@/lib/local-date';

const BASE_URL = 'http://localhost:3001/api';

/**
 * Session token.
 *
 * The backend now enforces roles rather than trusting the UI, so every request
 * carries the token issued at login. It is held here (and mirrored into
 * localStorage by AuthContext) so a page reload keeps the session.
 */
const TOKEN_KEY = 'pos_session_token';

let authToken: string | null = null;
try {
  authToken = localStorage.getItem(TOKEN_KEY);
} catch (e) {
  authToken = null;
}

export function setAuthToken(token: string | null): void {
  authToken = token;
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch (e) {
    // A blocked localStorage must not stop the till working this session.
  }
}

export function getAuthToken(): string | null {
  return authToken;
}

/**
 * Called when the backend rejects our token, so the app can drop the user back
 * to the PIN screen instead of silently failing every request. AuthContext
 * registers the handler.
 */
type UnauthorizedHandler = () => void;
let onUnauthorized: UnauthorizedHandler | null = null;
export function setUnauthorizedHandler(fn: UnauthorizedHandler | null): void {
  onUnauthorized = fn;
}

/** Raised so callers can tell "not allowed" apart from a generic failure. */
export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function request<T = unknown>(method: string, path: string, body: unknown = null): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;

  const options: RequestInit = { method, headers };
  if (body) options.body = JSON.stringify(body);

  const response = await fetch(`${BASE_URL}${path}`, options);
  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: 'Request failed' }));

    // 401 means the token is gone or expired: sign out rather than leaving the
    // user on a screen where nothing works. 403 is a live session without the
    // rights for this action, which is a message, not a sign-out.
    if (response.status === 401) {
      setAuthToken(null);
      if (onUnauthorized) onUnauthorized();
    }

    throw new ApiError(error.error || 'Request failed', response.status, error.code);
  }
  return response.json();
}

interface MenuItem {
  id?: number;
  name: string;
  price: number;
  category: string;
  [key: string]: unknown;
}

interface Order {
  id?: number;
  items: unknown[];
  total: number;
  [key: string]: unknown;
}

interface Staff {
  id: number;
  name: string;
  role: string;
  pin?: string;
  color?: string;
  active?: number;
  [key: string]: unknown;
}

interface Settings {
  restaurant_name?: string;
  [key: string]: any;
}

interface ReportParams {
  startDate?: string;
  endDate?: string;
  [key: string]: unknown;
}

export const menuAPI = {
  getAll: () => request<MenuItem[]>('GET', '/menu'),
  create: (item: MenuItem) => request<MenuItem>('POST', '/menu', item),
  update: (id: number, item: MenuItem) => request<MenuItem>(`PUT`, `/menu/${id}`, item),
  delete: (id: number) => request<void>('DELETE', `/menu/${id}`),
};

export const ordersAPI = {
  create: (order: Order) => request<Order>('POST', '/orders', order),
  getAll: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request<Order[]>(`GET`, `/orders${qs ? `?${qs}` : ''}`);
  },
  getOne: (id: number) => request<Order>('GET', `/orders/${id}`),
  void: (id: number) => request<Order>('PUT', `/orders/${id}/void`),

  /*
   * Held orders — tickets sent to the kitchen and not yet paid for.
   *
   * A hold is not a sale: it reaches no report, shift total or sync until it is
   * confirmed. The same request body that `create` takes is what `hold` takes,
   * and what `updateHeld` replaces; `confirmHeld` turns it into a sale through
   * the same path `create` uses. See backend/routes/orders.js.
   */
  hold: (order: Order) => request<Record<string, any>>('POST', '/orders/hold', order),
  held: () => request<Record<string, any>[]>('GET', '/orders/held'),
  getHeld: (id: number) => request<Record<string, any>>('GET', `/orders/held/${id}`),
  updateHeld: (id: number, order: Order) => request<Record<string, any>>('PUT', `/orders/held/${id}`, order),
  confirmHeld: (id: number, data: { payment_method?: string } = {}) =>
    request<Record<string, any>>('POST', `/orders/held/${id}/confirm`, data),
  cancelHeld: (id: number) => request<{ success: boolean }>('DELETE', `/orders/held/${id}`),
};

export const reportsAPI = {
  kpi: (params: ReportParams) => request<Record<string, unknown>>('GET', `/reports/kpi?${new URLSearchParams(params as Record<string, string>).toString()}`),
  revenueOverTime: (params: ReportParams) => request<Record<string, unknown>>('GET', `/reports/revenue-over-time?${new URLSearchParams(params as Record<string, string>).toString()}`),
  topItems: (params: ReportParams) => request<Record<string, unknown>>('GET', `/reports/top-items?${new URLSearchParams(params as Record<string, string>).toString()}`),
  byCategory: (params: ReportParams) => request<Record<string, unknown>>('GET', `/reports/by-category?${new URLSearchParams(params as Record<string, string>).toString()}`),
  hourlyHeatmap: (params: ReportParams) => request<Record<string, unknown>>('GET', `/reports/hourly-heatmap?${new URLSearchParams(params as Record<string, string>).toString()}`),
  cashierPerformance: (params: ReportParams) => request<Record<string, unknown>>('GET', `/reports/cashier-performance?${new URLSearchParams(params as Record<string, string>).toString()}`),
  detailed: (params: ReportParams) => request<Record<string, unknown>>('GET', `/reports/detailed?${new URLSearchParams(params as Record<string, string>).toString()}`),
  /** One row per item sold, for the item-level CSV export. */
  lineItems: (params: ReportParams) => request<Record<string, unknown>[]>('GET', `/reports/line-items?${new URLSearchParams(params as Record<string, string>).toString()}`),
  /** What the money went out on, grouped — the mirror of byCategory. */
  expensesByCategory: (params: ReportParams) => request<Record<string, unknown>[]>('GET', `/reports/expenses-by-category?${new URLSearchParams(params as Record<string, string>).toString()}`),
  /** Every payout in the period, for the table and the export. */
  expensesDetail: (params: ReportParams) => request<Record<string, unknown>[]>('GET', `/reports/expenses-detail?${new URLSearchParams(params as Record<string, string>).toString()}`),
  daily: (params: ReportParams) => request<Record<string, unknown>[]>('GET', `/reports/daily?${new URLSearchParams(params as Record<string, string>).toString()}`),
  /**
   * What the sales cost out of the store — one row per ingredient, with the
   * level it opened and closed the period at.
   */
  ingredientUsage: (params: ReportParams) => request<Record<string, unknown>[]>('GET', `/reports/ingredient-usage?${new URLSearchParams(params as Record<string, string>).toString()}`),
  /**
   * The stock ledger: every movement of every ingredient, each sale traced
   * back to the receipt number it came from.
   */
  ingredientMoves: (params: ReportParams) => request<Record<string, unknown>[]>('GET', `/reports/ingredient-moves?${new URLSearchParams(params as Record<string, string>).toString()}`),
};

export const settingsAPI = {
  getAll: () => request<Settings>('GET', '/settings'),
  update: (data: Settings) => request<Settings>('PUT', '/settings', data),
  /**
   * Delete the trading history (orders, held tickets, shifts, expenses,
   * customers) and keep the set-up (menu, inventory, staff, settings). The
   * owner's PIN confirms it; `force` discards records not yet sent to the
   * dashboard, which the server otherwise refuses with code UNSYNCED.
   */
  reset: (pin: string, force = false) =>
    request<{ success: boolean; deleted: Record<string, number>; safety_copy: string; unsent_discarded: number }>(
      'POST', '/settings/reset', { pin, force }),
  /** Upload a .db file to replace the live database. */
  restore: async (file: File) => {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    return request<{ success: boolean; message: string }>('POST', '/settings/restore', {
      filename: file.name,
      data: btoa(binary),
    });
  },
  backup: async () => {
    const response = await fetch(`${BASE_URL}/backup`, {
      headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
    });
    if (!response.ok) throw new Error('Backup failed');
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pos_backup_${localDay()}.db`;
    a.click();
    URL.revokeObjectURL(url);
  },
};

export const staffAPI = {
  getAll: () => request<Staff[]>('GET', '/staff'),
  /** Names and colours for the sign-in screen; needs no session. */
  directory: () => request<Staff[]>('GET', '/staff/directory'),
  create: (data: Staff) => request<Staff>('POST', '/staff', data),
  update: (id: number, data: Staff) => request<Staff>('PUT', `/staff/${id}`, data),
  delete: (id: number) => request<void>('DELETE', `/staff/${id}`),
  /**
   * Sign in as a specific account. The id is required: the PIN is checked
   * against that account only, so a PIN cannot sign you in as someone else.
   */
  login: (pin: string, staffId: number) =>
    request<Staff & { token: string }>('POST', '/staff/login', { pin, staff_id: staffId }),
  logout: () => request<{ success: boolean }>('POST', '/staff/logout'),
  /** Verifies a restored session against the server instead of trusting localStorage. */
  me: () => request<{ id: number; name: string; role: string; is_admin: boolean }>('GET', '/staff/me'),
  performance: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request<Record<string, unknown>>('GET', `/staff/performance${qs ? `?${qs}` : ''}`);
  },
};

interface Ingredient {
  id: number;
  name: string;
  unit: string;
  stock: number;
  low_stock_threshold: number;
  [key: string]: unknown;
}

/**
 * What one menu item, at one size, takes out of the store when it sells.
 *
 * `variant_id` is null for an item sold in a single size. An item sold in
 * several carries one of these per size, because a large pizza and a small
 * one are different recipes, not the same recipe scaled.
 */
export interface RecipeLine {
  ingredient_id: number;
  quantity_required: number;
  name: string;
  unit: string;
  is_prepared?: number;
}
export interface Recipe {
  id: number;
  menu_item_id: number;
  variant_id: number | null;
  menu_item_name?: string;
  category?: string;
  variant_label?: string | null;
  lines: RecipeLine[];
}

/**
 * FIX (Bug 3): TopBar.tsx and InventoryScreen.tsx used bare `fetch('/api/...')`.
 * Those resolve against the Vite dev proxy in development but against
 * `file://` in the packaged Electron build, where they fail silently — which
 * meant Inventory was effectively dead in production. Everything now goes
 * through `request()`, which uses the absolute BASE_URL.
 */
export const inventoryAPI = {
  getAll: () => request<Ingredient[]>('GET', '/inventory'),
  create: (data: { name: string; unit: string; stock?: number; low_stock_threshold?: number }) =>
    request<Ingredient>('POST', '/inventory', data),
  updateStock: (id: number, body: { action?: 'add' | 'subtract'; amount?: number; stock?: number }) =>
    request<Ingredient>('PUT', `/inventory/${id}/stock`, body),
  updateThreshold: (id: number, threshold: number) =>
    request<Ingredient>('PUT', `/inventory/${id}/threshold`, { threshold }),
  lowStock: () => request<{ count: number }>('GET', '/inventory/low-stock'),
  /** Every menu recipe with its ingredient lines, for the Menu screen. */
  recipes: () => request<Recipe[]>('GET', '/inventory/recipes'),
  /**
   * Save one item-and-size's whole ingredient list at once.
   *
   * The whole list, not a patch: there is then no way to leave a recipe
   * half-saved, and an empty list is how a recipe is cleared. Administrators
   * only — the server refuses anyone else, whatever the screen shows.
   */
  saveRecipe: (body: {
    menu_item_id: number;
    variant_id: number | null;
    lines: { ingredient_id: number; quantity_required: number }[];
  }) => request<{ id: number; lines: RecipeLine[] }>('PUT', '/inventory/recipes', body),
};

export const shiftsAPI = {
  current: () => request<Record<string, unknown> | null>('GET', '/shifts/current'),
  history: (limit = 10) => request<Record<string, unknown>[]>('GET', `/shifts/history?limit=${limit}`),
  open: (body: { opening_cash: number; staff_id?: number | null; staff_name?: string }) =>
    request<Record<string, unknown>>('POST', '/shifts/open', body),
  close: (body: { closing_cash: number }) =>
    request<Record<string, unknown>>('POST', '/shifts/close', body),
  // Every drawer open on this till, whoever opened it. Unauthenticated on the
  // backend because Electron's main process asks it too, and it names people
  // without carrying any figures.
  openOnThisTill: () => request<{ open: number; shifts: Record<string, unknown>[] }>(
    'GET', '/shifts/open-count'),
  // Somebody else's, by number. Administrator only — see backend/routes/shifts.js.
  closeById: (id: number, body: { closing_cash: number }) =>
    request<Record<string, unknown>>('POST', `/shifts/${id}/close`, body),
  summary: (id: number) => request<Record<string, unknown>>('GET', `/shifts/${id}/summary`),
};

export const expensesAPI = {
  categories: () => request<string[]>('GET', '/expenses/categories'),
  list: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request<{ expenses: Record<string, unknown>[]; totals: Record<string, number> }>(
      'GET', `/expenses${qs ? `?${qs}` : ''}`);
  },
  create: (data: { category: string; description?: string; amount: number; from_drawer: boolean }) =>
    request<Record<string, unknown>>('POST', '/expenses', data),
  remove: (id: number) => request<{ success: boolean }>('DELETE', `/expenses/${id}`),
};

/** Delivery customers, built up automatically from delivery orders. */
export interface Customer {
  id: number;
  name: string | null;
  phone: string | null;
  address: string | null;
  order_count: number;
  total_spent: number;
  last_order_at: string | null;
}

export const customersAPI = {
  /** Type-ahead lookup by name or phone; no term returns the most recent. */
  search: (q: string) =>
    request<Customer[]>('GET', `/customers?q=${encodeURIComponent(q)}`),
  /** The whole book, for the owner's demographics view. Admin only. */
  all: () => request<Customer[]>('GET', '/customers/all'),
};

export interface Branch { id: number; name: string; active: number }

export const branchesAPI = {
  getAll: () => request<Branch[]>('GET', '/branches'),
};

/** Cloud sync. `now` is open to both roles; `status` is administrator-only. */
export const syncAPI = {
  now: () => request<Record<string, any>>('POST', '/sync/now'),
  status: () => request<Record<string, any>>('GET', '/sync/status'),
  // Pairing this machine to a branch. The code comes from the dashboard and is
  // exchanged for the real credential by the backend — it never touches this
  // code, and the key is never returned here.
  pair: (cloud_url: string, code: string) =>
    request<Record<string, any>>('POST', '/sync/pair', { cloud_url, code }),
};

export const dealsAPI = {
  getAll: () => request('GET', '/deals'),
  getOne: (id: number) => request('GET', `/deals/${id}`),
  create: (data: unknown) => request('POST', '/deals', data),
  update: (id: number, data: unknown) => request('PUT', `/deals/${id}`, data),
  delete: (id: number) => request('DELETE', `/deals/${id}`),
};
