/**
 * Removing the demonstration ingredients the till shipped with.
 *
 *   cd backend
 *   node scripts/run-script.js test/seed-cleanup.js
 *
 * Runs against a throwaway copy. No server, no cloud, no network.
 *
 * Zinger Fillet, Lettuce and Mayo came with the app, before Blaze's own
 * recipes existed. The live menu replaced the items that used them, but the
 * ingredients stayed on the Inventory screen, in every stock report, and in
 * anything asking to be counted at stocktake.
 *
 * Deleting an ingredient cascades to its recipe lines and its whole ledger,
 * so the test that matters is not that the three disappear -- it is that the
 * rule cannot reach anything real:
 *
 *   - An ingredient a LIVE menu item's recipe uses must survive, even if it
 *     is on the list.
 *   - An ingredient that was ever actually SOLD against must survive. A sale
 *     movement means a live item really did consume it, whatever the menu
 *     says now.
 *   - Recipes for items still on the menu must come through untouched.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

let failures = 0;
const ok = (l, c, extra) => {
  if (!c) failures += 1;
  console.log('  ' + (c ? 'PASS' : 'FAIL') + '  ' + l + (!c && extra ? '  -> ' + extra : ''));
};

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

const SEED = ['Zinger Fillet', 'Lettuce', 'Mayo'];

/** A fresh copy of the real till database, and a handle on it. */
function freshCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blaze-seed-'));
  fs.copyFileSync(sourceDb(), path.join(dir, 'pos_database.db'));
  return { dir, file: path.join(dir, 'pos_database.db') };
}

/*
 * The importer reads the database through a module-level handle, so each case
 * runs in its own child with POS_USER_DATA_PATH already set. Running them in
 * this process would have the second case talking to the first one's copy.
 */
function runCase(setupSrc) {
  const c = freshCopy();
  const script = path.join(c.dir, 'case.js');
  fs.writeFileSync(script, `
    process.env.POS_USER_DATA_PATH = ${JSON.stringify(c.dir)};
    const Database = require(${JSON.stringify(path.join(ROOT, 'node_modules', 'better-sqlite3'))});
    const file = ${JSON.stringify(c.file)};
    (function setup(){
      const db = new Database(file);
      /*
       * Put the three seed ingredients back before anything else.
       *
       * The copy this runs against is a real till, and once it has taken
       * this update they are gone from it -- which would quietly turn every
       * case below into a test of nothing. Recreating them makes the test
       * say the same thing on a till that has had the cleanup and one that
       * has not.
       */
      const add = db.prepare('INSERT INTO ingredients (name, unit, stock) VALUES (?, ?, 0)');
      for (const n of ${JSON.stringify(SEED)}) {
        const row = db.prepare('SELECT id FROM ingredients WHERE name = ? COLLATE NOCASE').get(n);
        if (!row) add.run(n, 'unit');
      }
      ${setupSrc};
      db.close();
    })();
    const res = require(${JSON.stringify(path.join(ROOT, 'lib', 'recipe-import'))})
      .applyBundled({ log: () => {} });
    // applyBundled wraps the importer's own report.
    const report = res && res.report || {};
    const db = new Database(file, { readonly: true });
    const out = { retired: report && report.retired || [], skipped: (report && report.skipped || []) };
    out.present = {};
    for (const n of ${JSON.stringify(SEED)}) {
      const r = db.prepare('SELECT id FROM ingredients WHERE name = ? COLLATE NOCASE').get(n);
      out.present[n] = !!r;
    }
    out.count = db.prepare('SELECT COUNT(*) c FROM ingredients').get().c;
    out.activeItems = db.prepare('SELECT COUNT(*) c FROM menu_items WHERE active = 1').get().c;
    out.liveRecipeLines = db.prepare(\`
      SELECT COUNT(*) c FROM recipe_ingredients ri
        JOIN recipes r ON r.id = ri.recipe_id
        JOIN menu_items m ON m.id = r.menu_item_id
       WHERE m.active = 1\`).get().c;
    db.close();
    console.log('@@' + JSON.stringify(out));
  `);
  const res = require('child_process').spawnSync(process.execPath, [script], {
    encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const line = String(res.stdout || '').split('\n').find(l => l.startsWith('@@'));
  try { fs.rmSync(c.dir, { recursive: true, force: true }); } catch (e) {}
  if (!line) throw new Error('case produced no result: ' + (res.stderr || res.stdout || '').slice(0, 600));
  return JSON.parse(line.slice(2));
}

console.log('\n=== THE SEED INGREDIENTS GO ===\n');

const base = runCase('void 0;');
for (const n of SEED) ok(`${n} is gone`, base.present[n] === false);
ok('all three were reported, not silently dropped',
  SEED.every(n => base.retired.includes(n)), JSON.stringify(base.retired));
ok('the live menu is untouched', base.activeItems > 0, String(base.activeItems));
ok('live recipes still have their ingredients', base.liveRecipeLines > 0, String(base.liveRecipeLines));

console.log('\n=== BUT NOT WHEN SOMETHING LIVE STILL USES ONE ===\n');

/*
 * Point a recipe belonging to an item still on the menu at Lettuce. That is
 * the shape of the mistake this guard exists for: the list says "demo", the
 * menu says otherwise, and the menu wins.
 */
const live = runCase(`
  const ing = db.prepare("SELECT id FROM ingredients WHERE name = 'Lettuce' COLLATE NOCASE").get();
  /*
   * It has to be an item the bundled data does not carry. The importer
   * rewrites the recipe of every item it knows about, so a line added to one
   * of those is gone before the cleanup runs -- which is correct, but tests
   * nothing. Chicken Supreme is on the menu with no recipe in the data, so it
   * stands in for a recipe somebody entered by hand on the Menu screen.
   */
  const m = db.prepare(
    "SELECT id FROM menu_items WHERE name = 'Chicken Supreme' COLLATE NOCASE AND active = 1").get();
  const r = db.prepare('INSERT INTO recipes (menu_item_id, variant_id) VALUES (?, NULL)').run(m.id);
  db.prepare('INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity_required) VALUES (?,?,?)')
    .run(r.lastInsertRowid, ing.id, 5);
`);
ok('Lettuce survives, because a live item uses it', live.present['Lettuce'] === true);
ok('and the refusal is reported rather than silent',
  live.skipped.some(s => /Lettuce/.test(s) && /live recipe line/.test(s)),
  JSON.stringify(live.skipped.filter(s => /Lettuce/.test(s))));
ok('the other two still go', live.present['Mayo'] === false && live.present['Zinger Fillet'] === false);

console.log('\n=== NOR WHEN ONE WAS ACTUALLY SOLD AGAINST ===\n');

/*
 * A sale movement is the strongest evidence there is: whatever the menu says
 * today, something really did consume this. Losing it would take a piece of
 * the shop's trading history with it.
 */
const sold = runCase(`
  const ing = db.prepare("SELECT id FROM ingredients WHERE name = 'Mayo' COLLATE NOCASE").get();
  db.prepare(\`INSERT INTO stock_moves (ingredient_id, delta, balance_after, reason, ref_type, ref_id)
              VALUES (?, -15, 0, 'sale', 'order', 1)\`).run(ing.id);
`);
ok('Mayo survives, because it has a sale against it', sold.present['Mayo'] === true);
ok('and the refusal says why',
  sold.skipped.some(s => /Mayo/.test(s) && /sale movement/.test(s)),
  JSON.stringify(sold.skipped.filter(s => /Mayo/.test(s))));

console.log('\n=== RUNNING AGAIN CHANGES NOTHING ===\n');

/*
 * The importer is keyed on a content hash, so the second pass is normally a
 * no-op -- but a till that was already cleaned must not report the removal
 * again, and must not trip over ingredients that are no longer there.
 */
const twice = runCase(`
  for (const n of ${JSON.stringify(SEED)}) {
    db.prepare('DELETE FROM ingredients WHERE name = ? COLLATE NOCASE').run(n);
  }
`);
ok('a till that is already clean reports nothing removed',
  !SEED.some(n => twice.retired.includes(n)), JSON.stringify(twice.retired));
ok('and nothing is left behind', SEED.every(n => twice.present[n] === false));
ok('its live recipes are intact too', twice.liveRecipeLines > 0, String(twice.liveRecipeLines));

console.log(failures ? `\n${failures} FAILED\n` : '\nall passed\n');
process.exit(failures ? 1 : 0);
