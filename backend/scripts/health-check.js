/**
 * Is this till actually working?
 *
 *   cd backend
 *   node scripts/run-script.js scripts/health-check.js
 *   node scripts/run-script.js scripts/health-check.js --days=7
 *
 * Read-only. Nothing is written, so it is safe to run on a shop's till in the
 * middle of trade.
 *
 * It answers the questions that otherwise only get asked after the numbers
 * have already gone wrong: are the recipes loaded, is anything selling without
 * deducting, is the stock going negative, did every sale actually move stock,
 * and is this till still talking to the cloud.
 *
 * Each check prints OK, WARN or FAIL. FAIL means something is broken now;
 * WARN means it will bite later — most often an item that sells but deducts
 * nothing, which does not look like a fault until stock drifts for a month.
 */
const db = require('../db/database');

const days = Number((process.argv.find(a => a.startsWith('--days=')) || '').split('=')[1]) || 1;

let fails = 0, warns = 0;
const line = (s = '') => console.log(s);
function check(label, state, detail) {
  if (state === 'FAIL') fails++;
  if (state === 'WARN') warns++;
  line(`  [${state.padEnd(4)}] ${label}${detail ? ' — ' + detail : ''}`);
}
const list = (rows, n = 8) =>
  rows.slice(0, n).join(', ') + (rows.length > n ? `, +${rows.length - n} more` : '');

line('');
line('================ BLAZE POS HEALTH CHECK ================');
line(`last ${days} day(s) of trading`);

/* ------------------------------------------------------------ 1. recipes -- */
line('');
line('1. RECIPES');
const ver = db.prepare("SELECT value FROM settings WHERE key = 'recipes_data_version'").get();
check('recipe data applied', ver ? 'OK' : 'WARN',
  ver ? 'version ' + ver.value : 'no bundled data has been applied on this till');

const recipeCount = db.prepare('SELECT COUNT(*) c FROM recipes').get().c;
const lineCount = db.prepare('SELECT COUNT(*) c FROM recipe_ingredients').get().c;
check('recipes present', recipeCount > 0 ? 'OK' : 'FAIL', `${recipeCount} recipes, ${lineCount} ingredient lines`);

// Anything sellable that deducts nothing.
const sellable = db.prepare(`
  SELECT m.id, m.name, m.category, v.id AS vid, v.label
    FROM menu_items m
    LEFT JOIN item_variants v ON v.menu_item_id = m.id
   WHERE m.active = 1
`).all();
const hasRecipe = db.prepare('SELECT 1 FROM recipes WHERE menu_item_id = ? AND variant_id IS ?');
const noRecipe = sellable.filter(r => !hasRecipe.get(r.id, r.vid || null))
  .map(r => r.name + (r.label ? ' (' + r.label + ')' : ''));
check('every sellable item has a recipe', noRecipe.length ? 'WARN' : 'OK',
  noRecipe.length ? `${noRecipe.length} sell without deducting: ${list(noRecipe)}` : 'all covered');

// A recipe line pointing at an ingredient that no longer exists.
const orphan = db.prepare(`
  SELECT COUNT(*) c FROM recipe_ingredients ri
   LEFT JOIN ingredients i ON i.id = ri.ingredient_id WHERE i.id IS NULL
`).get().c;
check('recipe lines point at real ingredients', orphan ? 'FAIL' : 'OK',
  orphan ? `${orphan} lines reference a deleted ingredient` : null);

/* -------------------------------------------------------------- 2. deals -- */
line('');
line('2. DEALS');
const deals = db.prepare('SELECT id, name FROM deals WHERE active = 1').all();
const dealLines = db.prepare(`
  SELECT di.menu_item_id, di.variant_id, m.name
    FROM deal_items di LEFT JOIN menu_items m ON m.id = di.menu_item_id
   WHERE di.deal_id = ?
`);
const dealGaps = [];
deals.forEach(d => {
  dealLines.all(d.id).forEach(l => {
    if (!hasRecipe.get(l.menu_item_id, l.variant_id || null)) {
      dealGaps.push(`${d.name}: ${l.name || 'item ' + l.menu_item_id}`);
    }
  });
});
check('deal contents have recipes', dealGaps.length ? 'WARN' : 'OK',
  dealGaps.length ? `${dealGaps.length} deal lines deduct nothing: ${list(dealGaps, 5)}` : `${deals.length} deals, all covered`);

/* -------------------------------------------------------------- 3. stock -- */
line('');
line('3. STOCK');
const ings = db.prepare('SELECT COUNT(*) c FROM ingredients').get().c;
const negative = db.prepare('SELECT name, stock FROM ingredients WHERE stock < 0 ORDER BY stock').all();
const zero = db.prepare('SELECT COUNT(*) c FROM ingredients WHERE stock = 0').get().c;
check('ingredients loaded', ings > 0 ? 'OK' : 'FAIL', `${ings} ingredients`);
check('no negative stock', negative.length ? 'WARN' : 'OK',
  negative.length
    ? `${negative.length} below zero (opening stock never entered, or a recipe is too big): ` +
      list(negative.map(n => `${n.name} ${n.stock}`))
    : null);
check('opening stock entered', zero === ings && ings > 0 ? 'WARN' : 'OK',
  zero === ings && ings > 0 ? 'every ingredient is still at 0 — nobody has counted the store yet'
                            : `${zero} of ${ings} still at zero`);

const below = db.prepare(
  'SELECT COUNT(*) c FROM ingredients WHERE low_stock_threshold > 0 AND stock <= low_stock_threshold'
).get().c;
check('low-stock warnings', below ? 'WARN' : 'OK', below ? `${below} at or below their threshold` : 'none');

/* ------------------------------------------------- 4. sales vs the ledger -- */
line('');
line('4. DID THE SALES ACTUALLY MOVE STOCK?');
const since = `-${days} day`;
const sales = db.prepare(`
  SELECT COUNT(*) c FROM orders
   WHERE status != 'voided' AND DATE(created_at) >= DATE('now','localtime',?)
`).get(since).c;
// Only orders that still stand: a voided one also moved stock on the way in,
// and counting it here would read as more deductions than there were sales.
const moved = db.prepare(`
  SELECT COUNT(DISTINCT sm.ref_id) c FROM stock_moves sm
    JOIN orders o ON o.id = sm.ref_id
   WHERE sm.reason = 'sale' AND o.status != 'voided'
     AND DATE(sm.created_at) >= DATE('now','localtime',?)
`).get(since).c;
check('orders in the period', 'OK', `${sales} sales`);

// An order whose items all have recipes but which moved no stock is the
// symptom that matters: the deduction silently did not happen.
const silent = db.prepare(`
  SELECT o.id FROM orders o
   WHERE o.status != 'voided'
     AND DATE(o.created_at) >= DATE('now','localtime',?)
     AND NOT EXISTS (SELECT 1 FROM stock_moves sm WHERE sm.reason='sale' AND sm.ref_id = o.id)
     AND EXISTS (
       SELECT 1 FROM order_items oi
        WHERE oi.order_id = o.id
          AND EXISTS (SELECT 1 FROM recipes r WHERE r.menu_item_id = oi.menu_item_id)
     )
   ORDER BY o.id DESC
`).all(since);
check('every sale with a recipe moved stock', silent.length ? 'FAIL' : 'OK',
  silent.length ? `${silent.length} order(s) deducted nothing: ${list(silent.map(o => o.id))}`
                : `${moved} of ${sales} orders moved stock (the rest had no recipe)`);

const voids = db.prepare(`
  SELECT COUNT(DISTINCT ref_id) c FROM stock_moves
   WHERE reason = 'void' AND DATE(created_at) >= DATE('now','localtime',?)
`).get(since).c;
const voided = db.prepare(`
  SELECT COUNT(*) c FROM orders WHERE status='voided' AND DATE(created_at) >= DATE('now','localtime',?)
`).get(since).c;
check('voids put stock back', voided === 0 || voids > 0 ? 'OK' : 'WARN',
  `${voided} voided order(s), ${voids} returned stock`);

/* ------------------------------------------------------------- 5. ledger -- */
line('');
line('5. LEDGER');
const movesTotal = db.prepare('SELECT COUNT(*) c FROM stock_moves').get().c;
check('ledger is recording', movesTotal > 0 ? 'OK' : 'WARN', `${movesTotal} movements recorded`);
const byReason = db.prepare(`
  SELECT reason, COUNT(*) c FROM stock_moves
   WHERE DATE(created_at) >= DATE('now','localtime',?) GROUP BY reason ORDER BY c DESC
`).all(since);
if (byReason.length) line('         ' + byReason.map(r => `${r.reason}:${r.c}`).join('  '));

// The balance written on the newest movement must equal the live level.
const drift = db.prepare(`
  SELECT i.name, i.stock, sm.balance_after
    FROM ingredients i
    JOIN stock_moves sm ON sm.id = (SELECT MAX(id) FROM stock_moves WHERE ingredient_id = i.id)
   WHERE ABS(i.stock - sm.balance_after) > 0.001
`).all();
check('ledger agrees with the stock levels', drift.length ? 'FAIL' : 'OK',
  drift.length ? `${drift.length} disagree: ` + list(drift.map(d => `${d.name} ${d.stock}≠${d.balance_after}`))
               : 'every balance matches');

/* --------------------------------------------------------------- 6. sync -- */
line('');
line('6. CLOUD SYNC');
try {
  const identity = require('../db/till-identity');
  const st = identity.publicStatus ? identity.publicStatus() : {};
  const paired = identity.isSyncEnabled && identity.isSyncEnabled();
  check('paired with the cloud', paired ? 'OK' : 'WARN',
    paired ? `branch ${identity.tillBranchId ? identity.tillBranchId() : '?'}` : 'not paired — this till is offline-only');

  if (paired) {
    const push = require('../sync/push');
    const ps = push.status();
    check('sales queue is draining', ps.queue_depth === 0 ? 'OK' : (ps.queue_depth > 50 ? 'FAIL' : 'WARN'),
      `${ps.queue_depth} waiting (orders ${ps.pending.orders}, shifts ${ps.pending.shifts}, expenses ${ps.pending.expenses})`);
    check('last successful push', ps.push_last_success_at ? 'OK' : 'WARN',
      ps.push_last_success_at || 'never since this till started');
    if (ps.push_last_error) check('last push error', 'WARN', ps.push_last_error);
  }
} catch (e) {
  check('sync status', 'WARN', 'could not be read — ' + e.message);
}

const menuVer = db.prepare("SELECT value FROM settings WHERE key='menu_version'").get();
check('menu version on this till', menuVer ? 'OK' : 'WARN',
  menuVer ? menuVer.value : 'no menu version recorded — the till may never have pulled a menu');

/* -------------------------------------------------------------- verdict -- */
line('');
line('========================================================');
line(fails ? `${fails} FAILURE(S) and ${warns} warning(s)`
           : warns ? `All critical checks passed, ${warns} warning(s) to look at`
                   : 'Everything passed.');
line('');
