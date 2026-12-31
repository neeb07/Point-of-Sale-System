/**
 * The inventory reports: stock usage and the stock ledger.
 *
 *   cd backend
 *   node scripts/run-script.js test/stock-reports.js
 *
 * Runs against a throwaway copy of the database — the app's own if there is
 * one, since that is where the recipes live. No cloud, no network.
 *
 * What is worth protecting here:
 *
 *   - A sale has to show up in both reports, under the right ingredient, with
 *     the right quantity. These reports are the only place the owner can see
 *     what the day cost out of the store.
 *   - The usage row's arithmetic must close: opening - used - wasted +
 *     received must land exactly on closing. An owner checks that by hand, and
 *     a row that does not add up discredits the whole report.
 *   - A movement caused by a sale must carry that sale's receipt number, or
 *     "where did the dough go" has no answer.
 *   - A manager must not read the shop's consumption, the same way they
 *     cannot read the shop's takings.
 *   - A negative quantity must survive the CSV export as a number. Most of the
 *     ledger is negative, and the formula-injection guard used to turn every
 *     one of those cells into text.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

let failures = 0;
const ok = (l, c, extra) => {
  if (!c) failures += 1;
  console.log('  ' + (c ? 'PASS' : 'FAIL') + '  ' + l + (!c && extra ? '  -> ' + extra : ''));
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.001;

const ROOT = path.join(__dirname, '..');

/** Prefer the app's own database: it is the one with recipes attached. */
function sourceDb() {
  const names = ['blaze-pos', 'Blaze-POS'];
  const dirs = names.map(n => {
    if (process.platform === 'win32') return path.join(process.env.APPDATA || '', n);
    if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', n);
    return path.join(os.homedir(), '.config', n);
  });
  for (const d of dirs) {
    const f = path.join(d, 'pos_database.db');
    try { if (fs.existsSync(f)) return f; } catch (e) {}
  }
  return path.join(ROOT, 'pos_database.db');
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blaze-stockrep-'));
const src = sourceDb();
fs.copyFileSync(src, path.join(dir, 'pos_database.db'));
console.log('Source database: ' + src + '\n');

process.env.POS_USER_DATA_PATH = dir;
process.env.PORT = '3398';
const API = 'http://127.0.0.1:3398/api';

async function call(method, p, token, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(API + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function waitFor(url, tries = 120) {
  for (let i = 0; i < tries; i++) {
    try { if ((await fetch(url)).ok) return true; } catch (e) {}
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

(async () => {
 try {
  require(path.join(ROOT, 'server'));
  if (!await waitFor(`${API}/health`)) { console.log('till would not start'); process.exit(1); }

  const db = require(path.join(ROOT, 'db', 'database'));
  db.prepare("UPDATE shifts SET status='closed', closed_at=datetime('now','localtime') WHERE status='open'").run();
  db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('tax_rate','0'),('delivery_price','0')").run();

  const PIN = '7272';
  const owner = db.prepare("SELECT id FROM staff WHERE role IN ('Owner','Admin') AND active=1 ORDER BY id LIMIT 1").get();
  db.prepare('UPDATE staff SET pin=? WHERE id=?').run(bcrypt.hashSync(PIN, 10), owner.id);
  const A = (await call('POST', '/staff/login', null, { pin: PIN, staff_id: owner.id })).body.token;
  await call('POST', '/shifts/open', A, { opening_cash: 1000 });

  const today = db.prepare("SELECT date('now','localtime') AS d").get().d;
  const RANGE = `?from=${today}&to=${today}`;

  /*
   * Pick an item that actually has a recipe, so the sale below is guaranteed
   * to move stock. Without this the test passes vacuously on a database whose
   * recipes were never imported.
   */
  const target = db.prepare(`
    SELECT r.id AS recipe_id, m.id AS item_id, m.name, r.variant_id
      FROM recipes r
      JOIN menu_items m ON m.id = r.menu_item_id
     WHERE m.active = 1
       AND (SELECT COUNT(*) FROM recipe_ingredients WHERE recipe_id = r.id) > 0
     ORDER BY r.variant_id IS NULL DESC, m.id
     LIMIT 1
  `).get();

  if (!target) {
    console.log('No item on this database has a recipe — import them first.');
    console.log('  (backend: node scripts/import-recipes.js --apply)');
    process.exit(1);
  }

  const lines = db.prepare(`
    SELECT ri.ingredient_id, ri.quantity_required AS quantity, i.name, i.unit
      FROM recipe_ingredients ri
      JOIN ingredients i ON i.id = ri.ingredient_id
     WHERE ri.recipe_id = ?
  `).all(target.recipe_id);

  console.log(`Selling: ${target.name}  (${lines.length} ingredients)\n`);

  /*
   * Give every ingredient a known starting level.
   *
   * The ledger is wiped for these few ingredients first, and the level set
   * directly. That is deliberate: it leaves the period with no movement before
   * it, which is the harder of the two paths the report has to get right — the
   * opening level then has to be *derived* backwards from the first movement
   * inside the period (its balance less its own delta) rather than simply read
   * off an earlier row. An ingredient first touched mid-period used to report
   * an opening of zero and an impossible "received" because of it.
   */
  const OPENING = 5000;
  for (const l of lines) {
    db.prepare('DELETE FROM stock_moves WHERE ingredient_id=?').run(l.ingredient_id);
    db.prepare('UPDATE ingredients SET stock=? WHERE id=?').run(OPENING, l.ingredient_id);
  }

  const QTY = 2;
  const variant = target.variant_id
    ? db.prepare('SELECT id, label, price FROM item_variants WHERE id=?').get(target.variant_id)
    : null;
  const price = variant ? variant.price : db.prepare('SELECT price FROM menu_items WHERE id=?').get(target.item_id).price;

  const sale = await call('POST', '/orders', A, {
    items: [{
      id: target.item_id,
      variant_id: target.variant_id || null,
      name: target.name + (variant ? ` (${variant.label})` : ''),
      price: price || 100,
      quantity: QTY,
    }],
    payment_method: 'Cash',
    order_type: 'Dine-in',
  });
  ok('order accepted', sale.status === 200 || sale.status === 201, 'status ' + sale.status + ' ' + JSON.stringify(sale.body).slice(0, 200));
  const orderId = sale.body.id || sale.body.order_id;
  const orderNo = sale.body.order_no;

  /* ------------------------------------------------------ stock usage -- */
  console.log('\nStock usage');
  const usage = (await call('GET', '/reports/ingredient-usage' + RANGE, A)).body;
  ok('report returns rows', Array.isArray(usage) && usage.length > 0, JSON.stringify(usage).slice(0, 200));

  const byId = new Map((usage || []).map(r => [r.id, r]));
  let checked = 0;
  for (const l of lines) {
    const row = byId.get(l.ingredient_id);
    if (!row) { ok(`${l.name} appears in the report`, false); continue; }
    const expected = Number(l.quantity) * QTY;
    ok(`${l.name}: used ${expected} ${l.unit}`, near(row.used_in_sales, expected),
      `report says ${row.used_in_sales}`);
    ok(`${l.name}: opening ${OPENING}`, near(row.opening_stock, OPENING),
      `report says ${row.opening_stock}`);
    // The arithmetic an owner checks by hand.
    ok(`${l.name}: opening - used = closing`,
      near(row.opening_stock - row.used_in_sales - row.wasted + row.received + row.corrections
           + row.returned_from_voids + row.made_in_prep - row.used_in_prep, row.closing_stock),
      `${row.opening_stock} vs ${row.closing_stock}`);
    ok(`${l.name}: closing matches the shelf`, near(row.closing_stock, row.current_stock),
      `${row.closing_stock} vs ${row.current_stock}`);
    checked += 1;
  }
  ok('every recipe ingredient was checked', checked === lines.length, `${checked} of ${lines.length}`);

  /* ----------------------------------------------------- stock ledger -- */
  console.log('\nStock ledger');
  const moves = (await call('GET', '/reports/ingredient-moves' + RANGE, A)).body;
  ok('ledger returns rows', Array.isArray(moves) && moves.length > 0);

  const mine = (moves || []).filter(m => m.order_id === orderId);
  ok('the sale left one movement per ingredient', mine.length === lines.length,
    `${mine.length} movements for ${lines.length} ingredients`);
  ok('every movement carries the receipt number',
    mine.length > 0 && mine.every(m => m.order_no === orderNo),
    `expected ${orderNo}, got ${[...new Set(mine.map(m => m.order_no))].join(', ')}`);
  ok('every movement is a sale, and negative',
    mine.every(m => m.reason === 'sale' && Number(m.delta) < 0));
  ok('each movement names its ingredient and unit',
    mine.every(m => m.ingredient_name && m.unit));
  ok('balance_after is the level the sale left behind',
    mine.every(m => near(m.balance_after, OPENING + Number(m.delta))),
    JSON.stringify(mine.map(m => [m.ingredient_name, m.balance_after])).slice(0, 200));

  // Narrowing to one order is how a disputed receipt gets read back.
  const one = (await call('GET', `/reports/ingredient-moves${RANGE}&order=${orderId}`, A)).body;
  ok('?order= returns only that order', Array.isArray(one) && one.length === lines.length
    && one.every(m => m.order_id === orderId), `${(one || []).length} rows`);

  const oneIng = (await call('GET', `/reports/ingredient-moves${RANGE}&ingredient_id=${lines[0].ingredient_id}`, A)).body;
  ok('?ingredient_id= returns only that ingredient',
    Array.isArray(oneIng) && oneIng.length > 0
    && oneIng.every(m => m.ingredient_name === lines[0].name), `${(oneIng || []).length} rows`);

  /* ------------------------------------------------------------ waste -- */
  console.log('\nWaste shows up separately from sales');
  await call('POST', '/inventory/waste', A, {
    ingredient_id: lines[0].ingredient_id, quantity: 25, note: 'burnt',
  });
  const usage2 = (await call('GET', '/reports/ingredient-usage' + RANGE, A)).body;
  const w = (usage2 || []).find(r => r.id === lines[0].ingredient_id) || {};
  ok('wasted counted as wasted', near(w.wasted, 25), `report says ${w.wasted}`);
  ok('waste did not inflate the sales figure',
    near(w.used_in_sales, Number(lines[0].quantity) * QTY), `report says ${w.used_in_sales}`);
  ok('closing fell by the waste too', near(w.closing_stock, w.current_stock),
    `${w.closing_stock} vs ${w.current_stock}`);

  /* -------------------------------------------------------- the void -- */
  console.log('\nA void puts the stock back, visibly');
  await call('PUT', `/orders/${orderId}/void`, A, { pin: PIN, reason: 'test' });
  const usage3 = (await call('GET', '/reports/ingredient-usage' + RANGE, A)).body;
  const v = (usage3 || []).find(r => r.id === lines[0].ingredient_id) || {};
  ok('the return is its own column, not a reduced sale',
    near(v.used_in_sales, Number(lines[0].quantity) * QTY)
    && near(v.returned_from_voids, Number(lines[0].quantity) * QTY),
    `used ${v.used_in_sales}, returned ${v.returned_from_voids}`);
  ok('closing still matches the shelf after the void',
    near(v.closing_stock, v.current_stock), `${v.closing_stock} vs ${v.current_stock}`);

  const movesAfter = (await call('GET', '/reports/ingredient-moves' + RANGE, A)).body;
  const voidRows = (movesAfter || []).filter(m => m.reason === 'void' && m.order_id === orderId);
  ok('the void is in the ledger against the same receipt',
    voidRows.length === lines.length && voidRows.every(m => m.order_no === orderNo),
    `${voidRows.length} rows`);
  ok('the voided order is flagged as voided',
    voidRows.every(m => m.order_status === 'voided'));

  /* ----------------------------------------------------- who may read -- */
  console.log('\nA manager reads their own consumption, not the shop\'s');
  const MPIN = '8383';
  let mgr = db.prepare("SELECT id FROM staff WHERE role='Manager' AND active=1 ORDER BY id LIMIT 1").get();
  if (!mgr) {
    const r = db.prepare("INSERT INTO staff (name, role, pin, active) VALUES ('Report Test Mgr','Manager',?,1)")
      .run(bcrypt.hashSync(MPIN, 10));
    mgr = { id: r.lastInsertRowid };
  } else {
    db.prepare('UPDATE staff SET pin=? WHERE id=?').run(bcrypt.hashSync(MPIN, 10), mgr.id);
  }
  const M = (await call('POST', '/staff/login', null, { pin: MPIN, staff_id: mgr.id })).body.token;
  if (!M) {
    ok('manager could log in', false, 'no token');
  } else {
    const mMoves = (await call('GET', '/reports/ingredient-moves' + RANGE, M)).body;
    ok('a manager cannot see the owner\'s movements',
      Array.isArray(mMoves) && !mMoves.some(m => m.order_id === orderId),
      `${(mMoves || []).length} rows visible`);
    const mUsage = (await call('GET', '/reports/ingredient-usage' + RANGE, M)).body;
    const mRow = (mUsage || []).find(r => r.id === lines[0].ingredient_id) || {};
    ok('a manager\'s usage figures exclude the owner\'s sales',
      near(mRow.used_in_sales, 0), `report says ${mRow.used_in_sales}`);
  }

  /* --------------------------------------------- the CSV export's job -- */
  console.log('\nNegative quantities survive the CSV export as numbers');
  const csvSrc = fs.readFileSync(path.join(ROOT, '..', 'frontend', 'src', 'lib', 'csv.js'), 'utf8');
  // The browser module, loaded here without a bundler: strip the ES exports
  // and hand back the functions. Testing the real file rather than a copy of
  // its rules is the whole point — a copy drifts.
  const { escapeCell: esc } = new Function(
    csvSrc.replace(/export function/g, 'function') + '\nreturn { escapeCell };'
  )();
  ok('-180 exports as -180, not \'-180', esc(-180) === '-180', esc(-180));
  ok('-2.5 exports as -2.5', esc(-2.5) === '-2.5', esc(-2.5));
  ok('a formula is still forced to text', esc('=1+1') === "'=1+1", esc('=1+1'));
  ok('a leading-dash word is still forced to text', esc('-cmd') === "'-cmd", esc('-cmd'));

  console.log(failures === 0 ? '\nAll good.' : `\n${failures} failed.`);
  process.exit(failures === 0 ? 0 : 1);
 } catch (e) {
  console.error(e);
  process.exit(1);
 }
})();
