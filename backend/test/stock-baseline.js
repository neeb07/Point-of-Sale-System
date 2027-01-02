/**
 * The opening stock reset.
 *
 *   cd backend
 *   node scripts/run-script.js test/stock-baseline.js
 *
 * Runs against a throwaway copy. No server, no cloud, no network.
 *
 * This is the only boot step in the app that destroys data, so what matters
 * here is less that it works than that it cannot work twice:
 *
 *   - It must zero the shelf on the first boot after the update.
 *   - It must NEVER run again. The failure that would hurt the client most is
 *     the app restarting the evening after they counted their whole store and
 *     finding it all back at zero.
 *   - Zeroing must go through the ledger, with the old figure recorded, so a
 *     reset that happened at the wrong moment is recoverable rather than just
 *     gone.
 *   - A till that is already at zero must still be stamped, or the reset sits
 *     armed and fires later — after the counts are in.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

let failures = 0;
const ok = (l, c, extra) => {
  if (!c) failures += 1;
  console.log('  ' + (c ? 'PASS' : 'FAIL') + '  ' + l + (!c && extra ? '  -> ' + extra : ''));
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.001;

const ROOT = path.join(__dirname, '..');

function sourceDb() {
  for (const n of ['blaze-pos', 'Blaze-POS']) {
    const d = process.platform === 'win32' ? path.join(process.env.APPDATA || '', n)
      : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', n)
      : path.join(os.homedir(), '.config', n);
    const f = path.join(d, 'pos_database.db');
    try { if (fs.existsSync(f)) return f; } catch (e) {}
  }
  return path.join(ROOT, 'pos_database.db');
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blaze-baseline-'));
fs.copyFileSync(sourceDb(), path.join(dir, 'pos_database.db'));
process.env.POS_USER_DATA_PATH = dir;

const db = require(path.join(ROOT, 'db', 'database'));
const baseline = require(path.join(ROOT, 'lib', 'stock-baseline'));
const stock = require(path.join(ROOT, 'lib', 'stock'));

const quiet = () => {};
const levels = () => db.prepare('SELECT id, name, stock FROM ingredients ORDER BY id').all();
const stamp = () => baseline.readVersion();
const moveCount = () => db.prepare('SELECT COUNT(*) n FROM stock_moves').get().n;

// Put the till into the state the client's machine is actually in: a mix of
// leftover figures from the old seed and whatever was typed in during testing.
db.prepare('DELETE FROM settings WHERE key = ?').run(baseline.VERSION_KEY);
/*
 * And nobody has counted it yet.
 *
 * The copy this runs against is a real till, which by now carries stock
 * entries made by staff -- and the reset rightly refuses a till like that
 * (see the end of this file). Clearing them is what makes the opening
 * scenario the one it claims to be: a machine still holding our test
 * figures, which no member of staff has touched.
 */
db.prepare("DELETE FROM stock_moves WHERE staff_id IS NOT NULL AND reason <> 'sale'").run();
const ing = db.prepare('SELECT id, name, unit FROM ingredients ORDER BY id LIMIT 3').all();
if (ing.length < 3) { console.log('needs at least 3 ingredients'); process.exit(1); }
db.prepare('UPDATE ingredients SET stock = 0').run();
db.prepare('UPDATE ingredients SET stock = 7777 WHERE id = ?').run(ing[0].id);
db.prepare('UPDATE ingredients SET stock = 12.5 WHERE id = ?').run(ing[1].id);

console.log('\nThe first boot after the update');
const before = moveCount();
const r1 = baseline.applyBaseline({ log: quiet });
ok('it ran', r1.applied === true, JSON.stringify(r1));
ok('it reports how many it touched', r1.zeroed === 2, `zeroed ${r1.zeroed}`);
ok('every ingredient now reads zero',
  levels().every(l => near(l.stock, 0)),
  JSON.stringify(levels().filter(l => !near(l.stock, 0))).slice(0, 160));
ok('it stamped the database', stamp() === baseline.BASELINE_VERSION, String(stamp()));

console.log('\nNothing was lost silently');
const wrote = moveCount() - before;
ok('one ledger movement per ingredient reset', wrote === 2, `${wrote} movements`);
const reset = db.prepare(
  'SELECT * FROM stock_moves ORDER BY id DESC LIMIT 2'
).all().reverse();
ok('filed as a correction, not a sale',
  reset.every(m => m.reason === 'correction'));
ok('the previous level is recoverable from the movement',
  near(-reset.find(m => m.ingredient_id === ing[0].id).delta, 7777),
  JSON.stringify(reset.map(m => m.delta)));
ok('and written into the note in plain words',
  /was 7777/.test(reset.find(m => m.ingredient_id === ing[0].id).note || ''),
  reset[0].note);
ok('the movement lands the level on zero',
  reset.every(m => near(m.balance_after, 0)));
ok('it is attributed, not anonymous',
  reset.every(m => /baseline/i.test(m.staff_name || '')), reset[0].staff_name);

console.log('\nThe shopkeeper enters their real counts');
db.transaction(() => {
  stock.adjustStock({ ingredientId: ing[0].id, mode: 'set', amount: 4200,
                      reason: 'purchase', note: 'counted', who: { id: 1, name: 'Owner' } });
  stock.adjustStock({ ingredientId: ing[1].id, mode: 'set', amount: 30,
                      reason: 'purchase', note: 'counted', who: { id: 1, name: 'Owner' } });
})();
ok('the counts are in', near(db.prepare('SELECT stock FROM ingredients WHERE id=?').get(ing[0].id).stock, 4200));

console.log('\nAnd the app restarts — the check that matters most');
for (let i = 0; i < 5; i++) baseline.applyBaseline({ log: quiet });
ok('five more boots change nothing',
  near(db.prepare('SELECT stock FROM ingredients WHERE id=?').get(ing[0].id).stock, 4200)
  && near(db.prepare('SELECT stock FROM ingredients WHERE id=?').get(ing[1].id).stock, 30),
  JSON.stringify(levels().filter(l => l.stock)).slice(0, 160));
ok('and write no further ledger rows', moveCount() === before + 2 + 2);
const again = baseline.applyBaseline({ log: quiet });
ok('it says why it did nothing', again.skipped === 'already done', JSON.stringify(again));

console.log('\nA till that is already at zero');
db.prepare('DELETE FROM settings WHERE key = ?').run(baseline.VERSION_KEY);
db.prepare('UPDATE ingredients SET stock = 0').run();
const movesBefore = moveCount();
const r2 = baseline.applyBaseline({ log: quiet });
ok('it is stamped even with nothing to do', stamp() === baseline.BASELINE_VERSION);
ok('and writes no pointless ledger rows', moveCount() === movesBefore, `${moveCount() - movesBefore} written`);
ok('so it cannot fire later, after the counts are in', r2.applied === true && r2.zeroed === 0);

// The one deliberate escape hatch, for a till that needs doing again.
console.log('\nForcing it is still possible, on purpose');
db.prepare('UPDATE ingredients SET stock = 99 WHERE id = ?').run(ing[2].id);
const forced = baseline.applyBaseline({ force: true, log: quiet });
ok('--force runs it despite the stamp', forced.applied === true && forced.zeroed === 1,
  JSON.stringify(forced));
ok('and zeroes the shelf again',
  near(db.prepare('SELECT stock FROM ingredients WHERE id=?').get(ing[2].id).stock, 0));

/*
 * The case the version stamp cannot see.
 *
 * Two builds went out calling themselves 1.1.11, one from before this step
 * existed. A till running the earlier one is UNSTAMPED and may still have
 * been trading for weeks on stock somebody counted by hand. If the next
 * update zeroed that, it would be the worst outcome this file can produce,
 * and the stamp alone would not stop it.
 */
console.log('\nA till that was never stamped, but has been counted');
db.prepare('DELETE FROM settings WHERE key = ?').run(baseline.VERSION_KEY);
db.prepare('UPDATE ingredients SET stock = 0').run();
db.prepare('UPDATE ingredients SET stock = 4200 WHERE id = ?').run(ing[0].id);
db.prepare('UPDATE ingredients SET stock = 30 WHERE id = ?').run(ing[1].id);
// A real person, signed in, recording a delivery -- the mark of a shop in use.
db.prepare(`INSERT INTO stock_moves (ingredient_id, delta, balance_after, reason, staff_id, staff_name)
            VALUES (?, 4200, 4200, 'purchase', 7, 'Aqeel')`).run(ing[0].id);
const counted = baseline.applyBaseline({ log: quiet });
ok('it refuses to zero a shop that has been counted',
  near(db.prepare('SELECT stock FROM ingredients WHERE id=?').get(ing[0].id).stock, 4200)
  && near(db.prepare('SELECT stock FROM ingredients WHERE id=?').get(ing[1].id).stock, 30),
  JSON.stringify(counted));
ok('and says so rather than going quiet', counted.skipped === 'already counted' && counted.counted >= 1,
  JSON.stringify(counted));
ok('it stamps anyway, so it cannot fire on a later update',
  stamp() === baseline.BASELINE_VERSION);

/*
 * The opposite case must still work, or the step is useless: a till carrying
 * our test figures, which no member of staff has ever touched.
 */
console.log('\nBut an untouched till is still zeroed');
db.prepare('DELETE FROM settings WHERE key = ?').run(baseline.VERSION_KEY);
db.prepare('DELETE FROM stock_moves WHERE staff_id IS NOT NULL').run();
db.prepare('UPDATE ingredients SET stock = 7777 WHERE id = ?').run(ing[0].id);
const fresh = baseline.applyBaseline({ log: quiet });
ok('a till nobody has counted is still reset', fresh.applied === true && fresh.zeroed >= 1,
  JSON.stringify(fresh));
ok('and the shelf really is at zero',
  near(db.prepare('SELECT stock FROM ingredients WHERE id=?').get(ing[0].id).stock, 0));

/*
 * A sale is not a count. Every till has sales; if they counted as somebody's
 * work, the reset could never run anywhere.
 */
console.log('\nA sale does not count as somebody counting');
db.prepare('DELETE FROM settings WHERE key = ?').run(baseline.VERSION_KEY);
db.prepare('UPDATE ingredients SET stock = 500 WHERE id = ?').run(ing[0].id);
db.prepare(`INSERT INTO stock_moves (ingredient_id, delta, balance_after, reason, staff_id, staff_name)
            VALUES (?, -10, 490, 'sale', 7, 'Aqeel')`).run(ing[0].id);
const afterSale = baseline.applyBaseline({ log: quiet });
ok('sales alone do not block the reset', afterSale.applied === true,
  JSON.stringify(afterSale));

console.log(failures === 0 ? '\nAll good.' : `\n${failures} failed.`);
process.exit(failures === 0 ? 0 : 1);
