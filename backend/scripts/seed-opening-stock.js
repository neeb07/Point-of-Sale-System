/**
 * Put plausible opening quantities on every ingredient, for testing.
 *
 *   cd backend
 *   node scripts/run-script.js scripts/seed-opening-stock.js           # show what it would set
 *   node scripts/run-script.js scripts/seed-opening-stock.js --apply
 *   node scripts/run-script.js scripts/seed-opening-stock.js --apply --only=Dough,Cheese
 *
 * **This is a testing tool. Never run it on a shop's till.** It overwrites
 * counted stock, and a count is the one number in this system nobody can
 * reconstruct — the ledger can explain where stock went, but not what was on
 * the shelf before anyone started writing it down.
 *
 * Why it exists: with every ingredient at zero, each sale drives stock
 * negative, and a deduction is much harder to read as a falling number when
 * it is counting down from nothing. Set sensible levels and the whole thing
 * behaves like a real week.
 *
 * It goes through lib/stock like everything else, so each opening figure is
 * a ledger entry with a reason beside it rather than a silent overwrite.
 */
const db = require('./use-till-db') && require('../db/database');
const stock = require('../lib/stock');

const APPLY = process.argv.includes('--apply');
const onlyArg = (process.argv.find(a => a.startsWith('--only=')) || '').slice('--only='.length);
const ONLY = onlyArg ? onlyArg.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : null;

/*
 * Quantities a small pizza shop would plausibly hold, by unit. Generous
 * enough that a day of testing does not run anything to zero, which would
 * just reintroduce the negatives this is meant to clear.
 */
function openingFor(ing) {
  const unit = String(ing.unit || '').toLowerCase();
  const name = String(ing.name || '').toLowerCase();

  if (unit === 'piece' || unit === 'pcs') {
    if (/bun|patty|fillet|bread|wrap|paratha|thai|egg/.test(name)) return 100;
    if (/tissue/.test(name)) return 1000;
    return 200;                      // wings, nuggets, kebabs, cheese slices
  }
  if (unit === 'unit') return 500;   // gas, counted in Rs 25 units
  if (unit === 'ml') return 5000;

  // Everything else is grams.
  if (/dough|cheese|fries|rice|pasta|paasta|macrooni|chowmain|maida|flour/.test(name)) return 30000;
  if (/topping|boti/.test(name)) return 15000;
  if (/sauce|ketchup|mayo|cream|milk|oil|vinegar|soup/.test(name)) return 8000;
  if (/vegetable|olive|mashroom|corn|jalapino/.test(name)) return 5000;
  return 2000;                       // spices and powders
}

/*
 * Refuse to write on a till that talks to a real cloud.
 *
 * The warning above is easy to read past, and the cost of being wrong is a
 * shop's counted inventory. A till paired to a live cloud is a trading till
 * by definition, so that is the line: a local cloud is a test rig, anything
 * else needs --force typed deliberately.
 */
if (APPLY && !process.argv.includes('--force')) {
  let cloud = null;
  try { cloud = require('../db/till-identity').syncConfig(); } catch (e) { /* unpaired */ }
  const url = cloud && cloud.cloudUrl ? cloud.cloudUrl : '';
  if (url && !/^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(:|\/|$)/i.test(url)) {
    console.error('');
    console.error('REFUSING: this till is paired to ' + url);
    console.error('That is a trading till, and this would overwrite its counted stock —');
    console.error('a number nothing in the system can reconstruct.');
    console.error('');
    console.error('If you really mean it, add --force.');
    console.error('');
    process.exit(1);
  }
}

const rows = db.prepare('SELECT id, name, unit, stock FROM ingredients ORDER BY name').all()
  .filter(i => !ONLY || ONLY.includes(i.name.toLowerCase()));

if (!rows.length) {
  console.log('\nNo ingredients matched. Load the recipes first.\n');
  return;
}

console.log('');
console.log(APPLY ? '=== SETTING OPENING STOCK ===' : '=== DRY RUN — nothing is written ===');
console.log('');
console.log('  ' + 'ingredient'.padEnd(24) + 'now'.padStart(9) + '  ->' + 'opening'.padStart(9) + '  unit');
console.log('  ' + '-'.repeat(56));

const who = { staffId: null, name: 'Opening count' };
let changed = 0;

const run = db.transaction(() => {
  rows.forEach(i => {
    const target = openingFor(i);
    if (Number(i.stock) === target) return;
    console.log('  ' + i.name.padEnd(24) + String(i.stock).padStart(9) + '  ->' +
                String(target).padStart(9) + '  ' + i.unit);
    changed += 1;
    if (APPLY) {
      stock.adjustStock({
        ingredientId: i.id, mode: 'set', amount: target,
        reason: 'correction', note: 'Dummy opening stock (testing)', who,
      });
    }
  });
});
run();

console.log('');
console.log(APPLY
  ? `  ${changed} ingredient(s) set. Each one is in the ledger as a correction.`
  : `  ${changed} ingredient(s) would change. Re-run with --apply to write them.`);
console.log('');
