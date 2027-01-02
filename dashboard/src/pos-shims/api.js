/**
 * The POS screens' API client, pointed at the cloud.
 *
 * Aliased over `@/api/index` in vite.config.js, so `frontend/src` is reused
 * completely unmodified — the screens keep importing `@/api/index` and get this
 * instead. Two things differ from the till's version, and nothing else:
 *
 *   - **Same-origin `/api`** rather than `http://localhost:3001/api`. The cloud
 *     serves this build, so there is no base URL to configure and no CORS.
 *   - **A session cookie** rather than a Bearer token. It is httpOnly, so this
 *     code cannot read it; `credentials: 'include'` is what carries it.
 *
 * **Most writes are refused, deliberately.** Expenses, shifts and stock belong
 * to the branch that records them, and there is no downlink for any of them —
 * they travel up, and only the menu, the shop-wide settings and the staff
 * roster come down. A write with no downlink could not reach a till that was
 * offline, which is exactly when someone would try, so an explicit refusal
 * beats a button that appears to work.
 *
 * Staff are the exception, and the reason is that a downlink now exists for
 * them: see cloud/routes/staff.js and backend/sync/staff-pull.js.
 */

const BASE = '/api';

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || 'Request failed', res.status);
  return data;
}

const qs = (params = {}) => {
  const clean = Object.fromEntries(
    Object.entries(params).filter(([, v]) => v != null && v !== '')
  );
  const s = new URLSearchParams(clean).toString();
  return s ? `?${s}` : '';
};

/**
 * Refuse a write, with a message that says where the thing actually lives.
 *
 * Thrown rather than silently ignored: the screens already surface a failed
 * call, so the person sees why instead of wondering whether it saved.
 */
const readOnly = (what) => () => {
  throw new ApiError(
    `${what} is recorded at the branch, on the till. The dashboard shows it but cannot change it.`,
    403
  );
};

/* ------------------------------------------------------------- reports -- */

export const reportsAPI = {
  kpi: (p) => request('GET', `/reports/kpi${qs(p)}`),
  revenueOverTime: (p) => request('GET', `/reports/revenue-over-time${qs(p)}`),
  topItems: (p) => request('GET', `/reports/top-items${qs(p)}`),
  byCategory: (p) => request('GET', `/reports/by-category${qs(p)}`),
  hourlyHeatmap: (p) => request('GET', `/reports/hourly-heatmap${qs(p)}`),
  cashierPerformance: (p) => request('GET', `/reports/cashier-performance${qs(p)}`),
  detailed: (p) => request('GET', `/reports/detailed${qs(p)}`),
  lineItems: (p) => request('GET', `/reports/line-items${qs(p)}`),
  expensesByCategory: (p) => request('GET', `/reports/expenses-by-category${qs(p)}`),
  expensesDetail: (p) => request('GET', `/reports/expenses-detail${qs(p)}`),
  daily: (p) => request('GET', `/reports/daily${qs(p)}`),
  /*
   * Stock usage and the stock ledger, per branch.
   *
   * The till pushes its ledger up with its sales, so these answer from the
   * cloud's own copy. Pass `branch` the same way the sales reports do and the
   * whole Reports screen — charts, tables and the Excel export — describes one
   * branch's kitchen at a time.
   */
  ingredientUsage: (p) => request('GET', `/reports/ingredient-usage${qs(p)}`),
  ingredientMoves: (p) => request('GET', `/reports/ingredient-moves${qs(p)}`),
};

export const branchesAPI = {
  getAll: () => request('GET', '/branches'),
  completeness: () => request('GET', '/branches/completeness'),
};

export const liveAPI = {
  read: () => request('GET', '/live'),
};

/* -------------------------------------------------- branch-owned, read-only */

export const expensesAPI = {
  list: (params = {}) => request('GET', `/expenses${qs(params)}`),
  categories: () => request('GET', '/expenses/categories'),
  create: readOnly('An expense'),
  remove: readOnly('An expense'),
};

export const shiftsAPI = {
  current: () => request('GET', '/shifts/current'),
  history: (limit = 10) => request('GET', `/shifts/history?limit=${limit}`),
  open: readOnly('A shift'),
  close: readOnly('A shift'),
  summary: (id) => request('GET', `/shifts/${id}/summary`),
};

/**
 * Which branch each staff row belongs to.
 *
 * The till's Staff screen calls `update(id, patch)` with the till's own staff
 * number and nothing else, because on a till that number is unique. Here it is
 * not: branch 1 and branch 2 both have a staff 3, and they are different
 * people, so the cloud addresses them as /staff/:branchId/:localId.
 *
 * Rather than change the shared screen's call signature, the branch is
 * remembered from the list it just rendered. The screen always lists before it
 * edits — there is no way to reach the edit form otherwise — so the entry is
 * always present by the time it is needed.
 */
const branchOfStaff = new Map();

export const staffAPI = {
  getAll: async () => {
    const rows = await request('GET', '/staff');
    if (Array.isArray(rows)) {
      rows.forEach(r => { if (r && r.id != null) branchOfStaff.set(Number(r.id), r.branch_id); });
    }
    return rows;
  },
  performance: (params = {}) => request('GET', `/staff/performance${qs(params)}`),

  create: (body) => request('POST', '/staff', body),

  update: (id, patch = {}) => {
    const branchId = patch.branch_id != null && patch.branch_id !== ''
      ? Number(patch.branch_id)
      : branchOfStaff.get(Number(id));
    if (!branchId) {
      throw new ApiError(
        'That account has no branch on file, so it cannot be changed from here. Open it at the till.',
        400);
    }
    // Dropped when it is not actually a move. The screen sends the form's
    // branch on every save, and the cloud refuses a genuine branch change —
    // passing an unchanged value through would turn every edit into that
    // refusal.
    const body = { ...patch };
    if (Number(body.branch_id) === branchId) delete body.branch_id;
    return request('PUT', `/staff/${branchId}/${id}`, body);
  },

  delete: (id) => {
    const branchId = branchOfStaff.get(Number(id));
    return request('DELETE', `/staff/${branchId}/${id}`);
  },

  // Not the dashboard's login — that is email and password, in auth.js.
  login: readOnly('Signing in'),
  logout: () => request('POST', '/auth/logout'),
  me: () => request('GET', '/auth/me'),
};

/*
 * Which branch's shelves the Inventory tab is showing.
 *
 * Stock is the one thing that is genuinely different at each site: a shop
 * low on cheese says nothing about the other, and the two are not comparable,
 * let alone addable. Listing both at once produced the obvious confusion —
 * every ingredient appearing twice, with no way to tell which kitchen either
 * row belonged to. So the dashboard shows one branch at a time, the same way
 * the Menu tab does.
 *
 * Set from Shell before the screen renders; see setMenuBranch below for why
 * this is a module-level value rather than a prop.
 */
let currentStockBranch = null;
export const setStockBranch = (id) => { currentStockBranch = id == null ? null : Number(id); };

export const inventoryAPI = {
  // `branch` (not `branch_id`) is what the branch-data routes scope on.
  getAll: () => request('GET', `/inventory${qs({ branch: currentStockBranch })}`),
  lowStock: () => request('GET', `/inventory${qs({ branch: currentStockBranch })}`).then(
    rows => rows.filter(r => Number(r.stock) <= Number(r.low_stock_threshold))),
  create: readOnly('Stock'),
  updateStock: readOnly('Stock'),
  updateThreshold: readOnly('Stock'),
  delete: readOnly('Stock'),
  /*
   * What each item consumes, as the branch's till knows it.
   *
   * The tills push their recipes up with their stock, and the cloud matches
   * each line back to this database's menu by name -- a till's menu_item_id
   * is its own autoincrement and means nothing here.
   *
   * Read-only, like the rest of this block. Recipes are edited at the till:
   * it is the only place that knows its own menu, and two writers of the
   * same recipe is how a quantity silently reverts.
   */
  recipes: () => request('GET', `/inventory/recipes${qs({ branch: currentStockBranch })}`),
};

/* ------------------------------------------------------------------ menu -- */

/*
 * The menu is the one thing the cloud owns outright, and the only thing that
 * travels down to the tills — so unlike everything above, these are real
 * writes. Every one moves the cloud's menu version, and the branches pull the
 * new menu on their next heartbeat.
 *
 * Deleting retires rather than removes, exactly as the till does: sales
 * reporting joins line items back to the menu, so a hard delete would take the
 * category off every past order.
 */
/*
 * Which branch's menu the Menu and Deals screens are editing.
 *
 * The menu is per branch now, so every read and every create has to say which
 * one. The screens themselves are the till's own, shared unchanged, so the
 * branch is injected here rather than threaded through them — the same approach
 * `branchOfStaff` above takes for staff. The Shell sets it from its branch
 * picker before the screens mount. update/delete need no branch: an item or
 * deal id already belongs to exactly one branch, and the cloud reads it back
 * from the row.
 */
let currentMenuBranch = null;
export const setMenuBranch = (id) => { currentMenuBranch = id == null ? null : Number(id); };

export const menuAPI = {
  getAll: () => request('GET', `/menu${qs({ branch_id: currentMenuBranch })}`),
  create: (item) => request('POST', '/menu', { ...item, branch_id: currentMenuBranch }),
  update: (id, item) => request('PUT', `/menu/${id}`, item),
  delete: (id) => request('DELETE', `/menu/${id}`),
};

export const dealsAPI = {
  getAll: () => request('GET', `/deals${qs({ branch_id: currentMenuBranch })}`),
  getOne: (id) => request('GET', `/deals/${id}`),
  create: (data) => request('POST', '/deals', { ...data, branch_id: currentMenuBranch }),
  update: (id, data) => request('PUT', `/deals/${id}`, data),
  delete: (id) => request('DELETE', `/deals/${id}`),
};

export const ordersAPI = {
  getAll: (params = {}) => request('GET', `/reports/detailed${qs(params)}`),
  create: readOnly('An order'),
  void: readOnly('Voiding an order'),
};

export const settingsAPI = {
  getAll: () => request('GET', '/settings'),
  update: readOnly('Settings'),
};

export const syncAPI = {
  now: readOnly('Syncing'),
  status: () => request('GET', '/branches/completeness'),
};

// The till's module exports these for its own token plumbing; the dashboard has
// none, but the screens import from this module so the names must exist.
export const setAuthToken = () => {};
export const getAuthToken = () => null;
export const setUnauthorizedHandler = () => {};
