/**
 * Load the shop's ingredients and recipes by hand.
 *
 *   cd backend
 *   node scripts/run-script.js scripts/import-recipes.js                 # dry run
 *   node scripts/run-script.js scripts/import-recipes.js --apply         # write it
 *   node scripts/run-script.js scripts/import-recipes.js --file=<path>   # another dataset
 *
 * The till already does this on its own: the dataset ships inside the app and
 * is applied at start-up whenever it has changed (see lib/recipe-import). So
 * this script is for the times that is not enough — checking what a dataset
 * WOULD do before releasing it, loading an edited file onto one till, or
 * forcing a reload after somebody has changed recipes by hand.
 *
 * The rules are the module's: stock levels are never touched, and anything
 * that cannot be matched to the menu is reported rather than guessed at.
 */
require('./use-till-db');   // must come before the database
const fs = require('fs');
const { importRecipes, applyBundled, DEFAULT_FILE, readVersion } = require('../lib/recipe-import');

const APPLY = process.argv.includes('--apply');
const FORCE = process.argv.includes('--force');
const fileArg = process.argv.find(a => a.startsWith('--file='));
const FILE = fileArg ? fileArg.slice('--file='.length) : DEFAULT_FILE;

if (!fs.existsSync(FILE)) {
  console.error('No data file at: ' + FILE);
  console.error('Pass one with --file=<path to blaze-recipes.json>.');
  process.exit(1);
}

// --force re-applies through the normal start-up path, so the stored version
// marker stays in step with what is actually loaded.
if (APPLY && FORCE) {
  const out = applyBundled({ file: FILE, force: true });
  console.log(out.error ? 'FAILED: ' + out.error : 'Reloaded (data ' + out.version + ').');
  process.exit(out.error ? 1 : 0);
}

const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
console.log('File    : ' + FILE);
console.log('Source  : ' + (data._meta ? data._meta.source : 'unknown'));
console.log('On till : data version ' + (readVersion() || 'none applied yet'));
console.log('Mode    : ' + (APPLY ? 'APPLY (writing)' : 'DRY RUN (nothing is written)'));
console.log('');

const report = importRecipes(data, { apply: APPLY });

console.log(`Ingredients : ${report.created.length} created, ${report.updated.length} already here (stock untouched)`);
if (report.created.length) console.log('   new: ' + report.created.join(', '));
console.log(`Recipes     : ${report.recipes} loaded`);
if (report.retired.length) console.log(`Retired     : ${report.retired.join(', ')} (old spelling, nothing used it)`);

if (report.skipped.length) {
  console.log(`\nSKIPPED (${report.skipped.length}) -- these need a decision, nothing was linked:`);
  report.skipped.forEach(s => console.log('   ' + s));
}
if (report.noRecipe.length) {
  console.log(`\nSELLABLE WITH NO RECIPE (${report.noRecipe.length}) -- these deduct nothing when sold:`);
  report.noRecipe.forEach(s => console.log('   ' + s));
}
console.log('\n' + (APPLY
  ? 'Written. Note the till also applies the bundled data at start-up.'
  : 'Dry run -- nothing was written. Re-run with --apply to load it.'));
