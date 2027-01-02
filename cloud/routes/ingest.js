/**
 * Sales ingest.
 *
 * The opposite contract to the heartbeat next door: this channel must never
 * lose a row. A missed heartbeat is superseded a moment later; a missed sale is
 * money the owner never sees.
 *
 * The design that makes that survivable on a bad link is **idempotency**, not
 * careful delivery. On a fluctuating connection the till frequently cannot tell
 * whether a batch arrived — the request may have been answered after it gave
 * up, or the reply lost on the way back. Rather than trying to resolve that
 * ambiguity, re-sending is made harmless: every row is keyed on
 * `(branch_id, local_id)`, so the same batch applied three times leaves exactly
 * one copy of each sale.
 *
 * The branch always comes from the API key, never from the body.
 */

const express = require('express');
const router = express.Router();
const db = require('../db/pg');
const { requireBranch } = require('../middleware/branch-auth');

/** Caps a single request. The till batches to match; a bad payload is refused before it is worked on. */
const MAX_ROWS = 200;

const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const str = (v) => (v == null ? null : String(v));

/**
 * Build one multi-row upsert for a whole batch.
 *
 * The first version issued a statement per row, which was correct and far too
 * slow: a hundred orders with three hundred line items meant four hundred
 * sequential round trips to a database in another country. At a couple of
 * hundred milliseconds each that is well over a minute, and the till's push
 * timed out before it finished — so a shop with a real backlog could never
 * catch up at all.
 *
 * One statement per table per batch turns that into three round trips.
 *
 * Postgres caps a statement at 65535 parameters. The widest table here is
 * orders at 25 columns, so the till's batch of 100 uses 2,500 — comfortably
 * inside it, but the cap is why BATCH_SIZE and MAX_ROWS exist rather than
 * sending everything at once.
 *
 * `RETURNING` is what makes the order_items remap possible in the same trip:
 * it hands back each row's cloud id alongside the till's local_id.
 */
function buildUpsert(table, columns, rows, valuesFor, receivedAt, branchId, conflictWhere) {
  const cols = ['branch_id', 'local_id', ...columns, 'received_at'];
  const params = [];
  const tuples = [];

  rows.forEach((row) => {
    const values = [branchId, num(row.id), ...valuesFor(row), receivedAt];
    const placeholders = values.map((v) => {
      params.push(v);
      return `$${params.length}`;
    });
    tuples.push(`(${placeholders.join(', ')})`);
  });

  // received_at is refreshed too, so "when did the cloud last hear about this
  // row" stays honest after an update.
  const updates = [...columns, 'received_at'].map(c => `${c} = EXCLUDED.${c}`).join(', ');

  return {
    sql: `
      INSERT INTO ${table} (${cols.join(', ')})
      VALUES ${tuples.join(', ')}
      ON CONFLICT (branch_id, local_id) DO UPDATE SET ${updates}
      ${conflictWhere ? `WHERE ${conflictWhere}` : ''}
      RETURNING id, local_id
    `,
    params,
  };
}

/*
 * The columns each table carries, beyond the (branch_id, local_id) key and
 * received_at. Order matters: it has to match the values function beneath it.
 *
 * Orders are mutable — one already sent can later be voided — so every column
 * is refreshed on conflict rather than only the void fields, and a correction
 * of any kind lands.
 */
const ORDER_COLS = [
  'total', 'discount', 'payment_method', 'status', 'cashier_name', 'cashier_id',
  'created_at', 'order_type', 'delivery_charge', 'local_shift_id', 'table_number',
  'voided_at', 'tax_rate', 'tax_amount', 'is_employee', 'employee_discount',
  'employee_discount_rate', 'voided_by', 'voided_by_id',
  'customer_name', 'customer_phone', 'customer_address',
];
// A shift is sent while open and again once counted, so it must update too.
const SHIFT_COLS = [
  'staff_id', 'staff_name', 'opening_cash', 'closing_cash', 'expected_cash',
  'variance', 'opened_at', 'closed_at', 'status',
];
const EXPENSE_COLS = [
  'local_shift_id', 'staff_id', 'staff_name', 'category', 'description',
  'amount', 'from_drawer', 'created_at',
];
// Note what is absent: the PIN, hashed or otherwise. It is of no use to the
// dashboard, and every copy of a credential is another place it can leak from.
const STAFF_COLS = ['name', 'role', 'color', 'active'];
const INGREDIENT_COLS = ['name', 'unit', 'stock', 'low_stock_threshold', 'cost_per_unit', 'is_prepared'];
/*
 * The stock ledger.
 *
 * `ingredient_local_id` and `ref_id` are the till's own ids, stored unchanged
 * and joined on (branch_id, local_id) at read time rather than remapped here.
 * That is what lets a movement arrive before the ingredient row or the order
 * it refers to: there is nothing to resolve, so there is nothing to reject.
 *
 * Every column is refreshed on conflict even though a movement is never
 * edited, because a resend of an unchanged row must be free — that is the
 * whole idempotency contract — and a narrower update list is just a thing to
 * get wrong later.
 */
const STOCK_MOVE_COLS = [
  'ingredient_local_id', 'delta', 'balance_after', 'reason', 'ref_type',
  'ref_id', 'note', 'staff_id', 'staff_name', 'created_at',
];
const CUSTOMER_COLS = [
  'name', 'phone', 'address', 'order_count', 'total_spent',
  'first_order_at', 'last_order_at',
];

const ORDER_VALUES = (r) => [
  num(r.total), num(r.discount), str(r.payment_method), str(r.status),
  str(r.cashier_name), num(r.cashier_id), str(r.created_at),
  str(r.order_type), num(r.delivery_charge), num(r.shift_id),
  str(r.table_number), str(r.voided_at), num(r.tax_rate), num(r.tax_amount),
  num(r.is_employee), num(r.employee_discount), num(r.employee_discount_rate),
  str(r.voided_by), num(r.voided_by_id),
  str(r.customer_name), str(r.customer_phone), str(r.customer_address),
];

async function ingestOrders(client, branchId, rows, receivedAt) {
  const orderUpsert = buildUpsert('orders', ORDER_COLS, rows, ORDER_VALUES, receivedAt, branchId);
  const result = await client.query(orderUpsert.sql, orderUpsert.params);

  /*
   * Remap the line items onto the CLOUD's order id.
   *
   * The till sends its own order id, which is only unique within that branch.
   * Storing it unchanged would make E-18's items join onto Lehtrar Road's order of
   * the same number — quietly attributing one shop's food to the other's sale.
   */
  const cloudIdFor = new Map(result.rows.map(r => [Number(r.local_id), r.id]));

  const items = [];
  for (const row of rows) {
    const orderId = cloudIdFor.get(num(row.id));
    for (const item of row.items || []) {
      items.push({ item, orderId });
    }
  }
  if (!items.length) return;

  const params = [];
  const tuples = items.map(({ item, orderId }) => {
    const values = [
      branchId, num(item.id), orderId, num(item.menu_item_id), str(item.name),
      num(item.price), num(item.quantity), num(item.is_deal), num(item.variant_id),
      // Resolved by the till, because menu item ids are per-machine and cannot
      // be resolved here.
      str(item.category),
    ];
    return `(${values.map(v => { params.push(v); return `$${params.length}`; }).join(', ')})`;
  });

  await client.query(`
    INSERT INTO order_items (
      branch_id, local_id, order_id, menu_item_id, name, price, quantity,
      is_deal, variant_id, category
    ) VALUES ${tuples.join(', ')}
    ON CONFLICT (branch_id, local_id) DO UPDATE SET
      order_id = EXCLUDED.order_id, name = EXCLUDED.name, price = EXCLUDED.price,
      quantity = EXCLUDED.quantity, is_deal = EXCLUDED.is_deal,
      variant_id = EXCLUDED.variant_id, category = EXCLUDED.category
  `, params);
}

const INGREDIENT_VALUES = (r) => [
  str(r.name), str(r.unit), num(r.stock), num(r.low_stock_threshold),
  num(r.cost_per_unit), num(r.is_prepared),
];

/**
 * Stock levels, and what is no longer stock at all.
 *
 * The upsert half is ordinary. The DELETE is the part worth reading.
 *
 * A till pushes its whole ingredient list and knows nothing about what it used
 * to have — an ingredient the shopkeeper retired simply stops being sent. The
 * upsert cannot tell that from "not in this batch", so the retired row kept
 * its last stock figure here forever. After the opening reset that was
 * glaring: every real ingredient reading zero, and the one nobody uses any
 * more showing the only number on the dashboard.
 *
 * So the till marks a push `complete` when the entire list fits in one
 * request, and only then is anything outside it removed. The guard is
 * load-bearing in both directions: without the flag a chunked push would make
 * the cloud delete most of the shop's stock, and the till drops the flag the
 * moment it has to chunk. An empty `rows` never reaches here — the route
 * answers early — so this cannot be used to wipe a branch by sending nothing.
 */
async function ingestIngredients(client, branchId, rows, receivedAt, opts = {}) {
  const { sql, params } = buildUpsert(
    'ingredients', INGREDIENT_COLS, rows, INGREDIENT_VALUES, receivedAt, branchId);
  await client.query(sql, params);

  if (opts.complete) {
    const keep = rows.map(r => num(r.id)).filter(id => id != null);
    if (keep.length) {
      await client.query(
        'DELETE FROM ingredients WHERE branch_id = $1 AND local_id <> ALL($2::int[])',
        [branchId, keep]);
    }
  }
}

const RECIPE_LINE_COLS = [
  'recipe_local_id', 'item_name', 'variant_label', 'ingredient_local_id', 'quantity_required',
];

/**
 * The recipes, with the lines that are gone removed.
 *
 * Like the ingredients, a recipe line that was deleted simply stops being
 * sent and the upsert cannot tell that from "not in this batch". Unlike them,
 * the list is far too long for one request, so the till cannot say "this is
 * everything" just by fitting — it sends the ids to keep alongside the last
 * chunk instead, and only that chunk prunes.
 *
 * The keep list is therefore trusted over the rows in hand: pruning to the
 * last chunk's hundred rows would delete nine tenths of the shop's recipes.
 * Missing, the prune is skipped rather than guessed at.
 */
async function ingestRecipeLines(client, branchId, rows, receivedAt, opts = {}) {
  if (rows.length) {
    const { sql, params } = buildUpsert(
      'recipe_lines', RECIPE_LINE_COLS, rows,
      r => [num(r.recipe_id), str(r.item_name), str(r.variant_label),
            num(r.ingredient_id), num(r.quantity_required)],
      receivedAt, branchId);
    await client.query(sql, params);
  }

  if (!opts.complete || !Array.isArray(opts.keep)) return;

  const keep = opts.keep.map(n => num(n)).filter(id => id != null);
  if (keep.length) {
    await client.query(
      'DELETE FROM recipe_lines WHERE branch_id = $1 AND local_id <> ALL($2::int[])',
      [branchId, keep]);
  } else {
    // A till that genuinely has no recipes says so with an empty complete
    // batch; anything it sent before is stale.
    await client.query('DELETE FROM recipe_lines WHERE branch_id = $1', [branchId]);
  }
}

/** The simple tables: one multi-row upsert, no children to remap. */
function simpleIngest(table, columns, valuesFor, conflictWhere, after) {
  return async (client, branchId, rows, receivedAt) => {
    const { sql, params } = buildUpsert(
      table, columns, rows, valuesFor, receivedAt, branchId, conflictWhere);
    await client.query(sql, params);
    if (after) await after(client, branchId);
  };
}

/**
 * Undo anything this push resurrected.
 *
 * A till pushes its whole staff list every five minutes and knows nothing about
 * deletions until its next pull. Without this, deleting somebody on the
 * dashboard would work and then silently undo itself within the next five
 * minutes — which looks exactly like the delete button not working.
 *
 * Done after the upsert rather than by filtering rows beforehand: the upsert is
 * one multi-row statement, and one extra DELETE is both cheaper and much harder
 * to get subtly wrong than per-row filtering inside it.
 */
async function dropDeletedStaff(client, branchId) {
  await client.query(db.toPg(`
    DELETE FROM staff s
     USING staff_deletions d
     WHERE s.branch_id = ? AND d.branch_id = s.branch_id AND d.local_id = s.local_id
  `), [branchId]);
}

const HANDLERS = {
  orders: ingestOrders,

  shifts: simpleIngest('shifts', SHIFT_COLS, r => [
    num(r.staff_id), str(r.staff_name), num(r.opening_cash), num(r.closing_cash),
    num(r.expected_cash), num(r.variance), str(r.opened_at), str(r.closed_at), str(r.status),
  ]),

  expenses: simpleIngest('expenses', EXPENSE_COLS, r => [
    num(r.shift_id), num(r.staff_id), str(r.staff_name), str(r.category),
    str(r.description), num(r.amount), num(r.from_drawer), str(r.created_at),
  ]),

  /*
   * Staff and stock are pushed so the owner can see them on the dashboard.
   *
   * STAFF_COLS still carries no PIN. The till has no reason to send one up: the
   * hash travels the other way now, from routes/staff.js down to the till, and
   * a push that carried it back would achieve nothing but a second copy in
   * flight.
   *
   * The WHERE clause is what makes the two directions coexist. A row the owner
   * has touched is marked origin = 'cloud', and this push must not overwrite
   * it — otherwise deactivating somebody on the dashboard would be undone by
   * that same till's next push thirty seconds later, which looks exactly like
   * the button not working.
   */
  staff: simpleIngest('staff', STAFF_COLS, r => [
    str(r.name), str(r.role), str(r.color), num(r.active),
  ], "staff.origin <> 'cloud'", dropDeletedStaff),

  ingredients: ingestIngredients,

  // What each item consumes. Read-only on the dashboard: recipes are edited
  // at the till, which is the only place that knows its own menu ids.
  recipe_lines: ingestRecipeLines,

  /*
   * Where the stock went, movement by movement.
   *
   * Unlike `ingredients` above — a level, which the next push corrects — this
   * is append-only history. The till gives it a sync_state and the same
   * confirmed-200 contract as a sale, because a movement that never arrives
   * leaves a hole no later push can fill.
   */
  stock_moves: simpleIngest('stock_moves', STOCK_MOVE_COLS, r => [
    num(r.ingredient_id), num(r.delta), num(r.balance_after), str(r.reason),
    str(r.ref_type), num(r.ref_id), str(r.note), num(r.staff_id),
    str(r.staff_name), str(r.created_at),
  ]),

  // The delivery customer book. Counts and totals are maintained by the till as
  // orders are taken, so they arrive already correct and are simply carried.
  customers: simpleIngest('customers', CUSTOMER_COLS, r => [
    str(r.name), str(r.phone), str(r.address),
    num(r.order_count), num(r.total_spent),
    str(r.first_order_at), str(r.last_order_at),
  ]),
};

/**
 * POST /api/ingest/batch — one table's worth of pending rows.
 *
 * All-or-nothing: the whole batch commits or none of it does. A partial batch
 * would leave the till marking rows synced that the cloud never stored.
 */
router.post('/batch', requireBranch, async (req, res) => {
  const { table, rows } = req.body || {};
  const handler = HANDLERS[table];

  if (!handler) {
    return res.status(400).json({ error: `Unknown table "${table}"` });
  }
  if (!Array.isArray(rows)) {
    return res.status(400).json({ error: 'rows must be an array' });
  }
  if (rows.length > MAX_ROWS) {
    return res.status(413).json({ error: `Batch too large (max ${MAX_ROWS} rows)` });
  }
  if (rows.length === 0) {
    return res.json({ ok: true, accepted: 0 });
  }

  try {
    const receivedAt = Date.now();

    await db.tx(async (client) => {
      await handler(client, req.branch.id, rows, receivedAt, {
        // Read by the ingredients and recipe handlers. Taken from the body
        // rather than a query parameter so it travels with the rows it
        // describes.
        complete: req.body.complete === true,
        // Only the recipes send this: their list is too long to fit one
        // request, so "everything that should survive" cannot be inferred
        // from the rows in hand.
        keep: Array.isArray(req.body.keep) ? req.body.keep : undefined,
      });
      await client.query(`
        INSERT INTO sync_cursor (branch_id, table_name, rows_received, last_synced_ms)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (branch_id, table_name) DO UPDATE SET
          rows_received = sync_cursor.rows_received + EXCLUDED.rows_received,
          last_synced_ms = EXCLUDED.last_synced_ms
      `, [req.branch.id, table, rows.length, receivedAt]);
    });

    // The till marks rows synced only on this reply, so it is the till's proof
    // that the data is durable here.
    res.json({ ok: true, accepted: rows.length });
  } catch (err) {
    console.error(`Ingest of ${table} failed:`, err.message);
    res.status(500).json({ error: 'Could not store batch' });
  }
});

module.exports = router;
