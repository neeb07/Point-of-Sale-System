const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../db/database');

/**
 * Loading the shop's real ingredients and recipes.
 *
 * The data ships inside the app, at scripts/data/blaze-recipes.json, and is
 * applied automatically when the till starts. That is the whole point: the
 * owner publishes a release, every till updates itself overnight, and the new
 * recipes are in place next morning without anyone visiting a shop or typing
 * anything. A recipe change is a release, the same as a code change.
 *
 * Applied by content hash, not by date or version number. The hash is stored
 * once the import succeeds, so an unchanged file is a no-op on every
 * subsequent boot, and ANY edit to the data -- however small -- is picked up
 * without someone having to remember to bump a number.
 *
 * Two rules this module will not break:
 *
 *   - **It never changes a stock level.** An ingredient it creates starts at
 *     zero; one that already exists keeps whatever is on the shelf. Recipes
 *     are set-up, and quietly resetting counts while loading them would
 *     destroy a day's trading record.
 *   - **It reports rather than guesses.** A recipe whose menu item or size it
 *     cannot find is listed and skipped, never attached to something that
 *     merely looked close. A wrong link hides; a missing one is visible.
 *
 * It runs against the menu THIS till holds. Menus are per-branch, so a recipe
 * points at a menu item id that means nothing at the other shop — which is
 * why this runs on each till rather than being synced from the cloud.
 */

const DEFAULT_FILE = path.join(__dirname, '..', 'scripts', 'data', 'blaze-recipes.json');
const VERSION_KEY = 'recipes_data_version';

/*
 * The workbook and the menu do not spell things the same way.
 *
 * The menu's spelling always wins — including its own typo in "Mexican
 * Sandiwch". Renaming a live menu item to tidy up a mapping would change what
 * prints on the customer's receipt, which is not this module's business.
 */
const ITEM_ALIAS = {
  'donar special pizza': 'Donner Special',
  'bihari kabab pizza': 'Bihari Kabab',
  'four season pizza': 'Four Seasons Pizza',
  'kabab crust pizza': 'Kabab Crust',
  'fajita pizza': 'Fajita',
  'tikka pizza': 'Tikka',
  'chicken smoked pizza': 'Chicken Smoked',
  'malai boti pizza': 'Malai Boti',
  'mexican sandwich': 'Mexican Sandiwch',
  'cruncy pasta': 'Crunchy Pasta',
  'chicken menchorion with rice': 'Chicken Menchorian With Rice',
  'chicken black pepper fried rice': 'Chicken Black Paper Fried Rice',
  'chicken shashlik with rice': 'Chicken Shashlik With Rice',
  'pizza loaded fries': 'Loaded Fries',
  'jalapino spicy burger': 'Jalapeno Spicy Burger',
  'beef (single) patty burger': 'Beef Patty Burger',
  'beef (double) patty burger': 'Beef Patty Burger',
};
/** Where the sheet puts the size in the name but the menu makes it a size. */
const FORCED_SIZE = {
  'beef (single) patty burger': 'Single Patty',
  'beef (double) patty burger': 'Double Patty',
};
const SIZE_ALIAS = {
  'xl': 'X-Large',
  'f 1 box': 'F1', 'f 2 box': 'F2',
  '6 pc': '6 Pieces', '12 pc': '12 Pieces',
  'single bowl': 'Single', 'family bowl': 'Family',
};

const low = (s) => String(s || '').trim().toLowerCase();

/** "Nuggets (6 Pc)" -> ["Nuggets", "6 Pc"] */
function splitSize(raw) {
  const m = /^(.*?)\s*\(([^)]*)\)\s*$/.exec(String(raw || ''));
  return m ? [m[1].trim(), m[2].trim()] : [String(raw || '').trim(), null];
}

class DryRun extends Error {}

/**
 * Load a dataset. With `apply: false` everything is worked out and rolled
 * back, so a dry run reports exactly what a real one would do.
 */
function importRecipes(data, { apply = false } = {}) {
  const report = { created: [], updated: [], retired: [], recipes: 0, skipped: [], noRecipe: [] };

  const run = db.transaction(() => {
    /* ---------------------------------------------------------- ingredients */
    const byName = new Map(
      db.prepare('SELECT id, name FROM ingredients').all().map(i => [low(i.name), i])
    );
    const insertIng = db.prepare(`
      INSERT INTO ingredients (name, unit, stock, low_stock_threshold, cost_per_unit, is_prepared)
      VALUES (?, ?, 0, 0, ?, ?)
    `);
    const updateIng = db.prepare(
      'UPDATE ingredients SET unit = ?, cost_per_unit = ?, is_prepared = ? WHERE id = ?'
    );

    (data.ingredients || []).forEach(ing => {
      const found = byName.get(low(ing.name));
      if (found) {
        // Deliberately not touching stock.
        updateIng.run(ing.unit, ing.cost_per_unit, ing.is_prepared ? 1 : 0, found.id);
        report.updated.push(ing.name);
      } else {
        const id = insertIng.run(ing.name, ing.unit, ing.cost_per_unit, ing.is_prepared ? 1 : 0).lastInsertRowid;
        byName.set(low(ing.name), { id, name: ing.name });
        report.created.push(ing.name);
      }
    });

    /* -------------------------------------------------------------- recipes */
    const menu = db.prepare('SELECT id, name, category FROM menu_items WHERE active = 1').all();
    const menuByName = new Map(menu.map(m => [low(m.name), m]));
    const variantsOf = db.prepare('SELECT id, label FROM item_variants WHERE menu_item_id = ? ORDER BY sort_order');

    const findRecipe = db.prepare('SELECT id FROM recipes WHERE menu_item_id = ? AND variant_id IS ?');
    const insertRecipe = db.prepare('INSERT INTO recipes (menu_item_id, variant_id) VALUES (?, ?)');
    const clearLines = db.prepare('DELETE FROM recipe_ingredients WHERE recipe_id = ?');
    const addLine = db.prepare(
      'INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity_required) VALUES (?, ?, ?)'
    );

    const linked = new Set();

    (data.recipes || []).forEach(rc => {
      const [rawBase, inName] = splitSize(rc.item);
      const aliasKey = low(rc.item);
      const base = ITEM_ALIAS[aliasKey] || ITEM_ALIAS[low(rawBase)] || rawBase;
      const wantSizeRaw = FORCED_SIZE[aliasKey] || rc.size || inName;

      const item = menuByName.get(low(base));
      if (!item) {
        report.skipped.push(`${rc.item}${rc.size ? ' / ' + rc.size : ''}  ->  no active menu item named "${base}"`);
        return;
      }

      const vs = variantsOf.all(item.id);
      let variantId = null;
      if (wantSizeRaw) {
        const want = SIZE_ALIAS[low(wantSizeRaw)] || wantSizeRaw;
        const v = vs.find(x => low(x.label) === low(want));
        if (!v) {
          report.skipped.push(`${rc.item} / ${wantSizeRaw}  ->  "${item.name}" has [${vs.map(x => x.label).join(', ') || 'no sizes'}]`);
          return;
        }
        variantId = v.id;
      } else if (vs.length) {
        report.skipped.push(`${rc.item}  ->  "${item.name}" is sold in sizes [${vs.map(x => x.label).join(', ')}] but the recipe gives none`);
        return;
      }

      // Resolve every line before writing, so a bad ingredient cannot leave
      // half a recipe behind.
      const lines = [];
      for (const l of rc.lines) {
        const ing = byName.get(low(l.ingredient));
        if (!ing) {
          report.skipped.push(`${rc.item}  ->  unknown ingredient "${l.ingredient}"`);
          return;
        }
        lines.push([ing.id, Number(l.quantity)]);
      }

      const found = findRecipe.get(item.id, variantId);
      const recipeId = found ? found.id : insertRecipe.run(item.id, variantId).lastInsertRowid;
      clearLines.run(recipeId);
      lines.forEach(([ingId, qty]) => addLine.run(recipeId, ingId, qty));

      report.recipes += 1;
      linked.add(`${item.id}:${variantId || ''}`);
    });

    /* ------------------------------------- spellings we have moved off ---- */
    /*
     * Correcting a name in the data creates a second ingredient rather than
     * renaming the first, because everything here matches by name. The old
     * row is then left behind with the stock still on it, and the shop sees
     * two nearly identical lines -- which is worse than the typo was.
     *
     * So a retired name is removed, but only when it is genuinely spent:
     * nothing references it, it holds no stock, and it has no history worth
     * keeping. Anything else is reported and left alone, because a row with
     * a count on it is somebody's actual inventory, however it is spelt.
     */
    (data._meta && data._meta.retired_ingredients || []).forEach(name => {
      const found = byName.get(low(name));
      if (!found) return;
      const used = db.prepare('SELECT COUNT(*) c FROM recipe_ingredients WHERE ingredient_id = ?').get(found.id).c;
      const prep = db.prepare('SELECT COUNT(*) c FROM prep_recipe_ingredients WHERE ingredient_id = ?').get(found.id).c;
      const moves = db.prepare('SELECT COUNT(*) c FROM stock_moves WHERE ingredient_id = ?').get(found.id).c;
      const row = db.prepare('SELECT stock FROM ingredients WHERE id = ?').get(found.id);
      const stock = Number(row && row.stock) || 0;

      if (used || prep || moves || stock !== 0) {
        report.skipped.push(
          `retired name "${name}" kept — ${used + prep} recipe line(s), ${moves} movement(s), stock ${stock}`);
        return;
      }
      db.prepare('DELETE FROM ingredients WHERE id = ?').run(found.id);
      byName.delete(low(name));
      report.retired.push(name);
    });

    /* --------------------------------- seed data from before the recipes -- */
    /*
     * The till shipped with a handful of demonstration ingredients -- Zinger
     * Fillet, Lettuce, Mayo -- and demonstration recipes to go with them.
     * Blaze's own recipes replaced the items those belonged to, but the
     * ingredients stayed: visible on the Inventory screen, listed in every
     * stock report, and asking to be counted at stocktake. Nobody can tell by
     * looking that they are not part of the menu.
     *
     * The retired-spelling rule above will not remove them, and should not:
     * it refuses anything holding recipe lines or history, which is right for
     * a row that might be somebody's real inventory under a misspelt name.
     * These are a different case, and get their own, narrower test.
     *
     * Safe to remove only when the ingredient is unreachable from the live
     * menu: every recipe line referring to it belongs to a RETIRED menu item,
     * nothing prepared uses it, and it was never actually sold against. That
     * last check is the one that matters -- a sale movement would mean a live
     * item really did consume it, whatever the menu says now, and then the
     * right answer is to leave it alone and report it.
     *
     * The deletes cascade to its recipe lines and its ledger rows, which is
     * the intent: keeping a ledger for an ingredient nobody can sell leaves
     * the stock reports carrying a column of dead history for ever.
     */
    (data._meta && data._meta.demo_ingredients || []).forEach(name => {
      const found = byName.get(low(name));
      if (!found) return;

      // Recipe lines that belong to an item still on the menu.
      const liveUse = db.prepare(`
        SELECT COUNT(*) c
          FROM recipe_ingredients ri
          JOIN recipes r     ON r.id = ri.recipe_id
          JOIN menu_items m  ON m.id = r.menu_item_id
         WHERE ri.ingredient_id = ? AND m.active = 1`).get(found.id).c;
      const prep = db.prepare(
        'SELECT COUNT(*) c FROM prep_recipe_ingredients WHERE ingredient_id = ?').get(found.id).c;
      const sold = db.prepare(
        "SELECT COUNT(*) c FROM stock_moves WHERE ingredient_id = ? AND reason IN ('sale','void')"
      ).get(found.id).c;

      if (liveUse || prep || sold) {
        report.skipped.push(
          `seed ingredient "${name}" kept — ${liveUse} live recipe line(s), ` +
          `${prep} prep use(s), ${sold} sale movement(s)`);
        return;
      }
      db.prepare('DELETE FROM ingredients WHERE id = ?').run(found.id);
      byName.delete(low(name));
      report.retired.push(name);
    });

    /* --------------------------- what can still be sold with no recipe ---- */
    menu.forEach(m => {
      const vs = variantsOf.all(m.id);
      (vs.length ? vs : [null]).forEach(v => {
        if (!linked.has(`${m.id}:${v ? v.id : ''}`)) {
          report.noRecipe.push(`${m.category} / ${m.name}${v ? ' / ' + v.label : ''}`);
        }
      });
    });

    if (!apply) throw new DryRun();
  });

  try { run(); } catch (e) { if (!(e instanceof DryRun)) throw e; }
  return report;
}

function readVersion() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(VERSION_KEY);
  return row ? row.value : null;
}

/**
 * Apply the dataset that shipped with this build, if it has changed.
 *
 * Called at start-up. Never throws: a till that cannot read its recipe file
 * must still open for trade — it will sell without deducting, which is a
 * reporting problem, where refusing to start is a closed shop.
 */
function applyBundled({ file = DEFAULT_FILE, force = false, log = console.log } = {}) {
  try {
    if (!fs.existsSync(file)) return { skipped: 'no bundled recipe data' };

    const raw = fs.readFileSync(file, 'utf8');
    const version = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 12);
    if (!force && readVersion() === version) return { skipped: 'unchanged', version };

    const data = JSON.parse(raw);
    const report = importRecipes(data, { apply: true });
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(VERSION_KEY, version);

    log(`Recipes: loaded ${report.recipes} recipes, ${report.created.length} new ingredients ` +
        `(data ${version}). Stock levels untouched.`);
    if (report.retired.length) log('Recipes: retired old spelling(s) — ' + report.retired.join(', '));
    if (report.skipped.length) {
      log(`Recipes: ${report.skipped.length} could not be linked to the menu:`);
      report.skipped.forEach(s => log('  ' + s));
    }
    return { applied: true, version, report };
  } catch (err) {
    log('Recipes: could not load the bundled data — ' + err.message);
    return { error: err.message };
  }
}

module.exports = { importRecipes, applyBundled, readVersion, DEFAULT_FILE, VERSION_KEY };
