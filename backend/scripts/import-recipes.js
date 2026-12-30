/**
 * Load Blaze's real ingredients and recipes onto this till.
 *
 *   cd backend
 *   node scripts/run-script.js scripts/import-recipes.js --file=<path>
 *   node scripts/run-script.js scripts/import-recipes.js --file=<path> --apply
 *
 * The data file is generated from the client's workbook and carries the
 * decisions taken with them in its _meta block.
 *
 * **Keep that file out of this repository.** It holds every recipe quantity
 * and every ingredient cost -- the shop's recipe book and its margins. This
 * repo is public, and everything under backend/ is also copied into the
 * installer, which is published on a public GitHub release. So the data file
 * is passed in by path and lives wherever the shop keeps its private files;
 * scripts/data/ is gitignored as a safety net for anyone who puts it there
 * anyway.
 *
 * Two rules this script will not break:
 *
 *   - **It never changes a stock level.** An ingredient it creates starts at
 *     zero; one that already exists keeps whatever is on the shelf. Loading
 *     recipes is a set-up job, and silently resetting counts during it would
 *     destroy a day's trading record.
 *   - **It reports rather than guesses.** A recipe whose menu item or size it
 *     cannot find is listed and skipped, never attached to something that
 *     looked close. A wrong link is worse than a missing one, because a
 *     missing one is visible.
 *
 * Re-running is safe: ingredients are matched by name (ignoring case) and a
 * recipe's lines are replaced as a whole, so the second run changes nothing.
 *
 * It runs against the menu THIS till holds, so it must be run on each branch's
 * till. The menu is per-branch now, and a recipe points at a menu item id that
 * means nothing at the other shop.
 */
const path = require('path');
const fs = require('fs');
const db = require('../db/database');

const APPLY = process.argv.includes('--apply');
const fileArg = process.argv.find(a => a.startsWith('--file='));
const DATA = fileArg
  ? fileArg.slice('--file='.length)
  : path.join(__dirname, 'data', 'blaze-recipes.json');

/*
 * The workbook and the menu do not spell things the same way.
 *
 * The menu's spelling always wins -- including its own typos, like "Mexican
 * Sandiwch". Renaming a live menu item to tidy a mapping would change what
 * prints on the customer's receipt, which is not this script's business.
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
/** Where the sheet puts the size in the name but the menu makes it a variant. */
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

function main() {
  if (!fs.existsSync(DATA)) {
    console.error('No data file at: ' + DATA);
    console.error('Pass one with --file=<path to blaze-recipes.json>.');
    process.exit(1);
  }
  const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  console.log('File   : ' + DATA);
  console.log('Source : ' + (data._meta ? data._meta.source : 'unknown'));
  console.log('Mode   : ' + (APPLY ? 'APPLY (writing)' : 'DRY RUN (nothing is written)'));
  console.log('');

  const report = { created: [], updated: [], recipes: 0, skipped: [], noRecipe: [] };

  const run = db.transaction(() => {
    /* ---------------------------------------------------------- ingredients */
    const existing = db.prepare('SELECT id, name, stock FROM ingredients').all();
    const byName = new Map(existing.map(i => [low(i.name), i]));

    const insertIng = db.prepare(`
      INSERT INTO ingredients (name, unit, stock, low_stock_threshold, cost_per_unit, is_prepared)
      VALUES (?, ?, 0, 0, ?, ?)
    `);
    const updateIng = db.prepare(
      'UPDATE ingredients SET unit = ?, cost_per_unit = ?, is_prepared = ? WHERE id = ?'
    );

    data.ingredients.forEach(ing => {
      const found = byName.get(low(ing.name));
      if (found) {
        // Deliberately not touching stock.
        updateIng.run(ing.unit, ing.cost_per_unit, ing.is_prepared ? 1 : 0, found.id);
        report.updated.push(ing.name);
      } else {
        const id = insertIng.run(ing.name, ing.unit, ing.cost_per_unit, ing.is_prepared ? 1 : 0).lastInsertRowid;
        byName.set(low(ing.name), { id, name: ing.name, stock: 0 });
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

    data.recipes.forEach(rc => {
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

    /* ------------------------------- what is left with no recipe at all --- */
    menu.forEach(m => {
      const vs = variantsOf.all(m.id);
      (vs.length ? vs : [null]).forEach(v => {
        if (!linked.has(`${m.id}:${v ? v.id : ''}`)) {
          report.noRecipe.push(`${m.category} / ${m.name}${v ? ' / ' + v.label : ''}`);
        }
      });
    });

    if (!APPLY) throw new DryRun();
  });

  class DryRun extends Error {}
  try { run(); } catch (e) { if (!(e instanceof DryRun)) throw e; }

  /* ------------------------------------------------------------- report -- */
  console.log(`Ingredients : ${report.created.length} created, ${report.updated.length} already here (stock untouched)`);
  if (report.created.length) console.log('   new: ' + report.created.join(', '));
  console.log(`Recipes     : ${report.recipes} loaded`);

  if (report.skipped.length) {
    console.log(`\nSKIPPED (${report.skipped.length}) -- these need a decision, nothing was linked:`);
    report.skipped.forEach(s => console.log('   ' + s));
  }
  if (report.noRecipe.length) {
    console.log(`\nSELLABLE WITH NO RECIPE (${report.noRecipe.length}) -- these deduct nothing when sold:`);
    report.noRecipe.forEach(s => console.log('   ' + s));
  }
  console.log('\n' + (APPLY ? 'Written.' : 'Dry run -- nothing was written. Re-run with --apply to load it.'));
}

main();
