/**
 * Start the shop's stock from zero, once.
 *
 * The recipes that ship with the app say what a sale *consumes*. They say
 * nothing about what is on the shelf, and they deliberately never touch it —
 * see lib/recipe-import.js. But the levels a till carries at the moment the
 * engine is switched on are not counts anybody made: they are leftovers from
 * the old demo seed, or figures typed in while the recipes were being tested.
 * Reporting on them would produce a tidy-looking inventory that is simply made
 * up, and a made-up number is worse than a blank one because nobody questions
 * it.
 *
 * So the first boot after the update sets every ingredient to zero and leaves
 * the shopkeeper to enter their real counts.
 *
 * **Exactly once.** That is the whole difficulty. A step that zeroes stock on
 * every boot would wipe the counts the shopkeeper spent an afternoon entering,
 * the next time the app restarted — the single worst thing this file could do.
 * It is therefore keyed on a version stamp in `settings`, like the recipe data
 * next door: once stamped, this never runs again. Bumping BASELINE_VERSION is
 * the only way to make it run a second time, and that is a deliberate act.
 *
 * **Nothing is lost silently.** Each ingredient is zeroed through the ledger as
 * a `correction`, not by overwriting the column, so every previous level is
 * recoverable: the movement's own delta is the negative of what was there. The
 * Stock Ledger report shows it, dated, with a note saying what it was.
 *
 * The dashboard needs no equivalent step. The till is the only writer of stock
 * anywhere in the system — the cloud's copy is a mirror, refreshed by the
 * push — so zeroing here makes the dashboard read zero within about thirty
 * seconds. Zeroing the cloud directly would be undone by that same push.
 */

const db = require('../db/database');
const stock = require('./stock');

/**
 * Bump this to run the baseline again. Dated rather than numbered so it is
 * obvious from the value alone which release introduced it.
 */
const BASELINE_VERSION = '2026-12-zero';

const VERSION_KEY = 'stock_baseline_version';

const readVersionStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const writeVersionStmt = db.prepare(
  'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)'
);

function readVersion() {
  const row = readVersionStmt.get(VERSION_KEY);
  return row ? row.value : null;
}

/**
 * Zero the shelf, if this till has not had it done.
 *
 * Never throws. A till that cannot complete this must still open and take
 * money — a wrong stock figure is a reporting problem, a till that will not
 * boot is a closed shop.
 */
function applyBaseline({ force = false, log = console.log } = {}) {
  try {
    if (!force && readVersion() === BASELINE_VERSION) {
      return { skipped: 'already done', version: BASELINE_VERSION };
    }

    /*
     * Has anybody already counted this shop?
     *
     * The stamp above is not enough on its own. Two builds went out calling
     * themselves 1.1.11 — one from before this step existed and one from
     * after — so a till in the field may be unstamped and yet have been
     * trading for weeks, with stock somebody counted by hand. Zeroing that
     * on the next update is the exact disaster this file is written to avoid,
     * and the version stamp cannot see it.
     *
     * A sale cannot tell us: sales move stock on any till, counted or not.
     * What only a person does is adjust the shelf — a count, a delivery, a
     * waste entry, a batch made in the kitchen — while signed in. One such
     * movement means this till's figures are somebody's work, not leftovers
     * from our testing, and nothing here may touch them.
     *
     * The baseline's own corrections are written with no staff_id, so they
     * do not count as somebody's work and a half-applied reset can still
     * finish.
     */
    const counted = db.prepare(`
      SELECT COUNT(*) c FROM stock_moves
       WHERE staff_id IS NOT NULL
         AND reason IN ('purchase', 'correction', 'waste', 'batch_in', 'batch_out')
    `).get().c;

    if (!force && counted > 0) {
      writeVersionStmt.run(VERSION_KEY, BASELINE_VERSION);
      log(`Stock: this till has ${counted} stock entries made by staff — ` +
          'leaving the shelf exactly as it is.');
      return { applied: false, skipped: 'already counted', counted, version: BASELINE_VERSION };
    }

    const nonZero = db.prepare(
      'SELECT id, name, unit, stock FROM ingredients WHERE stock IS NOT NULL AND stock <> 0'
    ).all();

    /*
     * Stamped even when there was nothing to do.
     *
     * A fresh install has every ingredient at zero already. Without the stamp
     * this would stay "pending" and fire later — after the shopkeeper had
     * entered their counts, which is the one moment it must never run.
     */
    if (!nonZero.length) {
      writeVersionStmt.run(VERSION_KEY, BASELINE_VERSION);
      log('Stock: already starting from zero; nothing to reset.');
      return { applied: true, zeroed: 0, version: BASELINE_VERSION };
    }

    const who = { id: null, name: 'System (opening baseline)' };

    // One transaction: either the whole shelf is zeroed and stamped, or none
    // of it is. A half-zeroed inventory with no stamp would zero the rest on
    // the next boot, after the counts had been entered.
    db.transaction(() => {
      for (const ing of nonZero) {
        stock.adjustStock({
          ingredientId: ing.id,
          mode: 'set',
          amount: 0,
          reason: 'correction',
          note: `Opening baseline — was ${ing.stock} ${ing.unit || ''}`.trim(),
          who,
        });
      }
      writeVersionStmt.run(VERSION_KEY, BASELINE_VERSION);
    })();

    log(`Stock: reset ${nonZero.length} ingredient(s) to zero for the opening count.`);
    log('      Enter your real counts on the Inventory screen; the previous');
    log('      figures are in the Stock Ledger report if you need them.');
    return { applied: true, zeroed: nonZero.length, version: BASELINE_VERSION };
  } catch (err) {
    log('Stock: could not apply the opening baseline — ' + err.message);
    return { error: err.message };
  }
}

module.exports = { applyBaseline, readVersion, BASELINE_VERSION, VERSION_KEY };
