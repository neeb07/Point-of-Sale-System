/**
 * Read the stock ledger — every movement, and why.
 *
 *   cd backend
 *   node scripts/run-script.js scripts/stock-ledger.js
 *   node scripts/run-script.js scripts/stock-ledger.js --limit=50
 *   node scripts/run-script.js scripts/stock-ledger.js --item=Cheese
 *   node scripts/run-script.js scripts/stock-ledger.js --order=8
 *   node scripts/run-script.js scripts/stock-ledger.js --levels
 *
 * The same data as GET /api/inventory/moves, without needing a login token —
 * that endpoint is behind the session, which is right for the app and a
 * nuisance from a terminal.
 *
 * Read-only, so it is safe on a shop's till during trade.
 *
 * `--order=<n>` is the one to reach for when somebody says "that sale did not
 * deduct": it shows exactly what that order took, or says plainly that it
 * took nothing.
 */
require('./use-till-db');   // must come before the database
const db = require('../db/database');

const arg = (k, d) => {
  const a = process.argv.find(x => x.startsWith(`--${k}=`));
  return a ? a.slice(k.length + 3) : d;
};
const limit = Math.min(Number(arg('limit', 40)) || 40, 1000);
const item = arg('item');
const order = arg('order');
const levelsOnly = process.argv.includes('--levels');

const pad = (s, n) => String(s == null ? '' : s).padEnd(n);
const num = (v, n) => String(v).padStart(n);

if (levelsOnly) {
  console.log('\n=== STOCK LEVELS ===');
  const rows = db.prepare(`
    SELECT name, unit, stock, low_stock_threshold, COALESCE(is_prepared,0) AS prep
      FROM ingredients ORDER BY stock ASC, name
  `).all();
  rows.forEach(r => {
    const flag = r.stock < 0 ? ' <-- NEGATIVE' : (r.low_stock_threshold > 0 && r.stock <= r.low_stock_threshold ? ' <-- low' : '');
    console.log(`  ${pad(r.name, 24)} ${num(r.stock, 10)} ${pad(r.unit, 6)}${r.prep ? '(made)' : ''}${flag}`);
  });
  const neg = rows.filter(r => r.stock < 0).length;
  console.log(`\n  ${rows.length} ingredients, ${neg} below zero.`);
  if (neg) {
    console.log('  Below zero usually means opening stock was never counted in —');
    console.log('  the deductions are real, they are just starting from nothing.');
  }
  console.log('');
  return;
}

if (order) {
  const o = db.prepare('SELECT id, created_at, status, total FROM orders WHERE id = ?').get(order);
  if (!o) { console.log(`\nNo order ${order} on this till.\n`); return; }
  const items = db.prepare('SELECT name, quantity, is_deal FROM order_items WHERE order_id = ?').all(o.id);
  console.log(`\n=== ORDER #${o.id} — ${o.created_at} — ${o.status} — Rs ${o.total} ===`);
  items.forEach(i => console.log(`  sold: ${i.is_deal ? '[DEAL] ' : ''}${i.name} x${i.quantity}`));

  const moves = db.prepare(`
    SELECT i.name, i.unit, sm.delta, sm.balance_after, sm.reason
      FROM stock_moves sm JOIN ingredients i ON i.id = sm.ingredient_id
     WHERE sm.ref_type = 'order' AND sm.ref_id = ?
     ORDER BY sm.id
  `).all(o.id);

  if (!moves.length) {
    console.log('\n  This order moved NO stock.');
    console.log('  Either none of its items has a recipe, or the recipes were');
    console.log('  loaded after this sale. Check with:');
    console.log('    node scripts/run-script.js scripts/health-check.js');
  } else {
    console.log('');
    moves.forEach(m => console.log(
      `  ${pad(m.reason, 6)} ${pad(m.name, 24)} ${num(m.delta, 9)} ${pad(m.unit, 6)} -> ${m.balance_after}`));
  }
  console.log('');
  return;
}

const where = [];
const params = [];
if (item) { where.push('lower(i.name) LIKE lower(?)'); params.push('%' + item + '%'); }

console.log('\n=== STOCK LEDGER (newest first) ===');
const rows = db.prepare(`
  SELECT sm.created_at, i.name, i.unit, sm.delta, sm.balance_after,
         sm.reason, sm.ref_type, sm.ref_id, sm.note, sm.staff_name
    FROM stock_moves sm
    JOIN ingredients i ON i.id = sm.ingredient_id
   ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
   ORDER BY sm.id DESC
   LIMIT ?
`).all(...params, limit);

if (!rows.length) {
  console.log('\n  Nothing recorded yet. Stock only moves once recipes are loaded');
  console.log('  and something is sold.\n');
  return;
}
console.log(`${pad('when', 20)} ${pad('ingredient', 22)} ${num('change', 9)}  ${pad('after', 10)} ${pad('why', 9)} ref        who`);
console.log('-'.repeat(104));
rows.forEach(r => console.log(
  `${pad(r.created_at, 20)} ${pad(r.name, 22)} ${num(r.delta, 9)}  ${pad(r.balance_after, 10)} ` +
  `${pad(r.reason, 9)} ${pad((r.ref_type || '') + (r.ref_id ? ' ' + r.ref_id : ''), 10)} ${r.staff_name || ''}` +
  (r.note ? `  (${r.note})` : '')));
console.log(`\n  ${rows.length} shown. Use --limit=, --item=<name>, --order=<n> or --levels.\n`);
