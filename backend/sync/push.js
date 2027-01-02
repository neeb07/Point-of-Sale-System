/**
 * Pushing sales to the cloud.
 *
 * The opposite contract to sync/heartbeat.js next door, and the difference is
 * the whole reason they are separate files:
 *
 *   heartbeat  small, frequent, lossy      — a missed beat is superseded
 *   push       batched, durable, retried   — a missed sale is money lost
 *
 * Keeping them apart is what lets the dashboard stay live while a sales backlog
 * is still draining: a 200-byte heartbeat gets through on a link that cannot
 * move a day's orders.
 *
 * **Idempotency instead of careful delivery.** On a fluctuating connection the
 * till often cannot tell whether a batch arrived — the reply may have been lost,
 * or sent after it gave up waiting. Rather than trying to resolve that, the
 * cloud keys every row on `(branch_id, local_id)` so re-sending is harmless.
 * A row is marked `synced` only on a confirmed 200; anything ambiguous stays
 * pending and goes again. Sending twice is free, losing a sale is not.
 *
 * As with the heartbeat, nothing here may ever run in the sale path.
 */

const db = require('../db/database');
const { syncConfig, isSyncEnabled } = require('../db/till-identity');

/** Comfortably under the cloud's 200-row cap, and small enough to get through a bad patch. */
const BATCH_SIZE = 100;

/** Longer than a heartbeat's: a batch is bigger and worth waiting for. */
const TIMEOUT_MS = 30 * 1000;

/**
 * How often to push, in the background.
 *
 * Matched to the heartbeat's 30s so the dashboard's reports move roughly in
 * step with its live cards, rather than the owner watching revenue tick up on
 * one tab while Reports insists nothing has happened for five minutes.
 *
 * Affordable because a pass with nothing pending is a single indexed query
 * against a partial index and no network call at all — see the early return in
 * syncOnce. Only a shop that is actually selling pays for the frequency.
 */
const INTERVAL_MS = 30 * 1000;

const state = {
  lastAttemptMs: null,
  lastSuccessMs: null,
  lastError: null,
  consecutiveFailures: 0,
  running: false,
};

/*
 * Pending rows, oldest first.
 *
 * Oldest first matters: if the backlog is bigger than one batch, the shop's
 * history fills in chronologically rather than in scattered fragments, so a
 * partially-synced day is a shorter day rather than a full of holes.
 */
const pendingOrdersStmt = db.prepare(`
  SELECT * FROM orders WHERE sync_state = 'pending' ORDER BY id ASC LIMIT ?
`);

/*
 * Line items, with the category resolved here.
 *
 * The cloud cannot do this join itself: menu item ids are assigned per machine,
 * so id 97 is not the same product at both branches even though the menu is
 * identical. Resolving it at push time is also more correct historically — it
 * records what the item was when it sold, so a later menu change cannot rewrite
 * past reports. The CASE mirrors backend/routes/reports.js exactly.
 */
const itemsStmt = db.prepare(`
  SELECT
    oi.id, oi.menu_item_id, oi.name, oi.price, oi.quantity, oi.is_deal, oi.variant_id,
    CASE
      WHEN oi.is_deal = 1 THEN 'Deals'
      ELSE COALESCE(m.category, 'Removed Item')
    END AS category
  FROM order_items oi
  LEFT JOIN menu_items m ON oi.menu_item_id = m.id AND oi.is_deal = 0
  WHERE oi.order_id = ?
  ORDER BY oi.id ASC
`);

const pendingShiftsStmt = db.prepare(`
  SELECT * FROM shifts WHERE sync_state = 'pending' ORDER BY id ASC LIMIT ?
`);
const pendingExpensesStmt = db.prepare(`
  SELECT * FROM expenses WHERE sync_state = 'pending' ORDER BY id ASC LIMIT ?
`);

/*
 * Stock movements — the ledger, pushed like a sale rather than like a level.
 *
 * `ingredients` goes up whole every few minutes because a stock *level* is
 * self-correcting: a missed send is fixed by the next one. The ledger is the
 * opposite. It is append-only history, each row explaining where one quantity
 * went, and a row that never arrives leaves a permanent hole that no later
 * push can fill — the dashboard would show a count dropping with nothing to
 * account for it. So it earns a sync_state and the same confirmed-200
 * contract the sales get.
 *
 * `ingredient_id` and `ref_id` go up as the till's own ids. The cloud stores
 * them as plain values and joins on (branch_id, local_id), so a movement may
 * arrive before the ingredient row or the order it refers to without being
 * rejected — the same reason a shift id is not a foreign key up there.
 */
const pendingStockMovesStmt = db.prepare(`
  SELECT id, ingredient_id, delta, balance_after, reason, ref_type, ref_id,
         note, staff_id, staff_name, created_at
    FROM stock_moves WHERE sync_state = 'pending' ORDER BY id ASC LIMIT ?
`);

const countPending = db.prepare(`
  SELECT
    (SELECT COUNT(*) FROM orders   WHERE sync_state = 'pending') AS orders,
    (SELECT COUNT(*) FROM shifts   WHERE sync_state = 'pending') AS shifts,
    (SELECT COUNT(*) FROM expenses WHERE sync_state = 'pending') AS expenses,
    (SELECT COUNT(*) FROM stock_moves WHERE sync_state = 'pending') AS stock_moves
`);

function markSynced(table, ids) {
  if (!ids.length) return;
  // Built from a checked integer list rather than interpolated text: these ids
  // come back from the network, and better-sqlite3 has no array binding.
  const safe = ids.map(Number).filter(Number.isInteger);
  if (!safe.length) return;
  db.prepare(
    `UPDATE ${table} SET sync_state = 'synced' WHERE id IN (${safe.map(() => '?').join(',')})`
  ).run(...safe);
}

async function postBatch(config, table, rows, extra) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${config.cloudUrl}/api/ingest/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({ table, rows, ...extra }),
      signal: abort.signal,
    });

    if (!res.ok) {
      return { ok: false, status: res.status, error: res.status === 401
        ? 'Cloud rejected this branch key'
        : `Cloud replied ${res.status}` };
    }
    return { ok: true, body: await res.json().catch(() => ({})) };
  } catch (err) {
    return {
      ok: false,
      error: err.name === 'AbortError' ? 'Timed out sending to the cloud' : (err.message || 'Could not reach the cloud'),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One pass over everything pending.
 *
 * Shifts go before orders so a shift an order refers to already exists, and
 * expenses last for the same reason. Nothing depends on this — the cloud stores
 * the till's shift id as a plain value rather than a foreign key, precisely so
 * that a batch can never be rejected for arriving out of order — but it keeps
 * the cloud coherent at every moment in between.
 */
async function syncOnce() {
  const config = syncConfig();
  if (!config) return { skipped: 'not paired' };
  if (state.running) return { skipped: 'already running' };

  /*
   * Nothing pending: return before touching the network.
   *
   * At a 30s cadence a closed shop would otherwise open a connection twice a
   * minute all night to say nothing. This makes an idle pass three indexed
   * counts against the partial sync indexes.
   */
  const pending = countPending.get();
  if (pending.orders + pending.shifts + pending.expenses + pending.stock_moves === 0) {
    return { ok: true, sent: { orders: 0, shifts: 0, expenses: 0, stock_moves: 0 }, idle: true };
  }

  state.running = true;
  state.lastAttemptMs = Date.now();

  const sent = { orders: 0, shifts: 0, expenses: 0, stock_moves: 0 };

  try {
    for (const [table, stmt] of [
      ['shifts', pendingShiftsStmt],
      ['orders', pendingOrdersStmt],
      ['expenses', pendingExpensesStmt],
      // Last, after the orders their sale rows point at — not required (the
      // cloud joins on local ids precisely so order does not matter), but it
      // keeps the cloud coherent at every moment in between.
      ['stock_moves', pendingStockMovesStmt],
    ]) {
      // Loop so a large backlog drains over several batches in one pass rather
      // than waiting five minutes per hundred rows.
      for (;;) {
        const rows = stmt.all(BATCH_SIZE);
        if (!rows.length) break;

        const payload = table === 'orders'
          ? rows.map(o => ({ ...o, items: itemsStmt.all(o.id) }))
          : rows;

        const result = await postBatch(config, table, payload);
        if (!result.ok) {
          state.consecutiveFailures += 1;
          state.lastError = result.error;
          return { ok: false, error: result.error, sent };
        }

        // Only now, on a confirmed 200. If the reply were lost the rows stay
        // pending and go again — which the cloud absorbs without duplicating.
        markSynced(table, rows.map(r => r.id));
        sent[table] += rows.length;

        if (rows.length < BATCH_SIZE) break;
      }
    }

    /*
     * A movement went up, so send the levels with it.
     *
     * Stock levels normally ride the five-minute reference push, which is
     * right for a figure that drifts slowly. But the dashboard shows the
     * ledger and the level side by side, and a ledger row that arrives four
     * minutes before the level it produced makes the two disagree on screen —
     * the owner reads that as the report being wrong. Fifty-odd ingredient
     * rows is a few kilobytes, and only a till that actually consumed
     * something pays for it.
     */
    if (sent.stock_moves > 0) {
      const levels = await pushIngredients();
      if (!levels.ok) {
        state.consecutiveFailures += 1;
        state.lastError = levels.error;
        return { ok: false, error: levels.error, sent };
      }
    }

    state.lastSuccessMs = Date.now();
    state.consecutiveFailures = 0;
    state.lastError = null;
    return { ok: true, sent };
  } finally {
    state.running = false;
  }
}

/*
 * Staff and stock, pushed whole rather than incrementally.
 *
 * Neither carries a `sync_state`, deliberately. They are small — a handful of
 * accounts, a few dozen ingredients — and they change rarely, so tracking
 * per-row dirtiness would mean touching every write path in staff.js and
 * inventory.js to earn nothing. Sending the lot is a few kilobytes, and the
 * cloud's upsert makes a resend free.
 *
 * The PIN is not selected. It is of no use to the dashboard, and every copy of
 * a credential is another place it can leak from.
 */
const allStaffStmt = db.prepare(
  'SELECT id, name, role, color, active FROM staff'
);
const allIngredientsStmt = db.prepare(
  // is_prepared travels so the dashboard can tell a sack of flour from the
  // dough made out of it, the same way the till's own screens do.
  'SELECT id, name, unit, stock, low_stock_threshold, cost_per_unit, is_prepared FROM ingredients'
);
const allCustomersStmt = db.prepare(`
  SELECT id, name, phone, address, order_count, total_spent, first_order_at, last_order_at
    FROM customers
`);

/*
 * Every recipe line, flattened, so head office can read the recipes too.
 *
 * Sent one line per row rather than as nested recipes because the sync only
 * carries flat tables, and because a line is the thing that changes: edit a
 * quantity and one row moves.
 *
 * The menu item travels as its NAME and size LABEL, not as its id. The cloud
 * owns the menu and pushes it down, and the till stores what comes back under
 * its own autoincrement ids — so a till's menu_item_id means nothing on the
 * cloud, while the name is the copy of the cloud's own and matches exactly.
 * Ingredients are different: the cloud already keys those by the till's
 * local_id, so the ingredient goes up as an id.
 *
 * Only recipes for items still on the menu. A retired item's recipe is dead
 * weight on the dashboard, and its name may well collide with the live item
 * that replaced it.
 */
const allRecipeLinesStmt = db.prepare(`
  SELECT ri.id,
         r.id                AS recipe_id,
         m.name              AS item_name,
         v.label             AS variant_label,
         ri.ingredient_id,
         ri.quantity_required
    FROM recipe_ingredients ri
    JOIN recipes      r ON r.id = ri.recipe_id
    JOIN menu_items   m ON m.id = r.menu_item_id AND m.active = 1
    LEFT JOIN item_variants v ON v.id = r.variant_id
   ORDER BY ri.id
`);

/** Longer than the sales cadence: these barely change, and a stale stock figure costs nothing. */
const REFERENCE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The stock levels on their own.
 *
 * Split out of pushReference so the sales pass can send them the moment the
 * ledger moves, without also re-sending the staff list and the customer book
 * thirty seconds apart all evening.
 */
async function pushIngredients() {
  const config = syncConfig();
  if (!config) return { ok: true, skipped: 'not paired' };

  const rows = allIngredientsStmt.all();

  /*
   * Say so when this is the whole list, so the cloud can drop what is gone.
   *
   * An ingredient deleted here simply stops being sent, and the cloud's upsert
   * has no way to tell "gone" from "not in this batch" — so a retired
   * ingredient kept its last stock figure on the dashboard forever. After the
   * opening reset that was glaring: every real ingredient read zero and the
   * one nobody uses any more was the only number on the screen.
   *
   * Only claimed when the entire list genuinely fits in one request. If it ever
   * has to be chunked the flag is dropped, because a cloud that pruned on the
   * first chunk of three would delete two thirds of the shop's stock.
   */
  const complete = rows.length <= BATCH_SIZE;

  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const result = await postBatch(
      config, 'ingredients', rows.slice(i, i + BATCH_SIZE),
      complete ? { complete: true } : undefined);
    if (!result.ok) return { ok: false, error: result.error };
  }
  return { ok: true };
}

/**
 * The recipes, so head office can read what each item consumes.
 *
 * These need pruning like the stock levels do — an edited recipe drops a line
 * and a deleted one drops the lot, and neither tells the cloud anything by
 * simply not arriving. But the list is an order of magnitude longer than the
 * ingredients (around a thousand lines against sixty), so it cannot claim
 * "this is everything" by fitting in one request the way they do.
 *
 * So the last chunk carries the ids of every line that should survive. The
 * cloud deletes the rest only then, which means a push that dies halfway
 * leaves the previous recipes standing rather than half of them.
 */
async function pushRecipeLines() {
  const config = syncConfig();
  if (!config) return { ok: true, skipped: 'not paired' };

  const rows = allRecipeLinesStmt.all();
  const keep = rows.map(r => r.id);

  /*
   * A till with no recipes at all still has to say so, or the cloud keeps
   * whatever it last heard. One empty, complete batch does that.
   */
  if (!rows.length) {
    const result = await postBatch(config, 'recipe_lines', [], { complete: true, keep: [] });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  }

  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const last = i + BATCH_SIZE >= rows.length;
    const result = await postBatch(
      config, 'recipe_lines', rows.slice(i, i + BATCH_SIZE),
      last ? { complete: true, keep } : undefined);
    if (!result.ok) return { ok: false, error: result.error };
  }
  return { ok: true };
}

async function pushReference() {
  const config = syncConfig();
  if (!config) return { skipped: 'not paired' };

  // Stock goes through pushIngredients rather than the loop below, so the
  // "this is the whole list" flag is set in exactly one place. Two copies of
  // that decision is how one of them ends up wrong.
  const levels = await pushIngredients();
  if (!levels.ok) {
    state.lastError = levels.error;
    return { ok: false, error: levels.error };
  }

  // After the ingredients, because a recipe line points at one: arriving
  // first would mean a moment where the dashboard has a recipe naming an
  // ingredient it has never heard of.
  const recipes = await pushRecipeLines();
  if (!recipes.ok) {
    state.lastError = recipes.error;
    return { ok: false, error: recipes.error };
  }

  for (const [table, stmt] of [
    ['staff', allStaffStmt],
    ['customers', allCustomersStmt],
  ]) {
    const rows = stmt.all();
    if (!rows.length) continue;

    // Chunked to the same cap as everything else, so a long ingredient list
    // cannot produce a request the cloud refuses.
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const result = await postBatch(config, table, rows.slice(i, i + BATCH_SIZE));
      if (!result.ok) {
        state.lastError = result.error;
        return { ok: false, error: result.error };
      }
    }
  }
  return { ok: true };
}

/*
 * Started at most once, and startable later.
 *
 * A till that boots unpaired skips this entirely, so when a pairing code is
 * claimed there are no timers running — the identity file is correct and
 * nothing is using it. That was a real hole: dropping the file in place was
 * documented as needing no restart, and re-reading it does happen, but nothing
 * was reading it because nothing had been scheduled. routes/sync.js calls
 * start() again after pairing, and this guard is what makes that safe.
 */
let started = null;

function start() {
  if (started) return started;
  if (!isSyncEnabled()) return null;

  // On app start: catch up whatever accumulated while the shop was closed or
  // offline. Deliberately not awaited — the backend must finish booting.
  syncOnce().catch(err => { state.lastError = err.message; });

  pushReference().catch(err => { state.lastError = err.message; });

  const timer = setInterval(() => {
    syncOnce().catch(err => { state.lastError = err.message; });
  }, INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();

  // Separate timer, and deliberately not gated on the idle short-circuit:
  // staff and stock change without any sale happening, so they would otherwise
  // never reach a quiet shop's dashboard.
  const refTimer = setInterval(() => {
    pushReference().catch(err => { state.lastError = err.message; });
  }, REFERENCE_INTERVAL_MS);
  if (typeof refTimer.unref === 'function') refTimer.unref();

  started = timer;
  return timer;
}

function status() {
  const pending = countPending.get();
  return {
    queue_depth: pending.orders + pending.shifts + pending.expenses + pending.stock_moves,
    pending: pending,
    push_last_success_at: state.lastSuccessMs ? new Date(state.lastSuccessMs).toISOString() : null,
    push_last_error: state.lastError,
    push_consecutive_failures: state.consecutiveFailures,
  };
}

/**
 * Everything, now — sales and reference data.
 *
 * What the "Sync now" button calls. The background timers keep the two on
 * different cadences because their costs differ, but somebody pressing a button
 * means "make the dashboard match this till", and half of that would be a
 * puzzling thing to deliver.
 */
async function syncAll() {
  const sales = await syncOnce();
  if (sales.skipped) return sales;
  const reference = await pushReference();
  if (!reference.ok && sales.ok) return { ...sales, ok: false, error: reference.error };
  return sales;
}

module.exports = { start, syncOnce, syncAll, pushReference, pushIngredients, status, BATCH_SIZE };
