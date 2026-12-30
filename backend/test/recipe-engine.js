/**
 * The recipe engine: prepared items, batches, deals and the ledger.
 *
 *   cd backend
 *   node scripts/run-script.js test/recipe-engine.js
 *
 * Runs against a throwaway copy of the database. No cloud, no network.
 *
 * What is worth protecting here, in order of how badly it hurts when wrong:
 *
 *   - A deal has to take its contents out of stock. It used to take nothing,
 *     so a day of deal sales left the counts untouched.
 *   - A size-specific recipe must beat the item's general one, or a large
 *     pizza quietly deducts a small one's dough.
 *   - A batch must add its MEASURED yield, not the sum of what went in.
 *   - A void must put back exactly what the sale took, deals included.
 *   - Every movement must leave a ledger row, or a wrong count cannot be
 *     explained to the owner.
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blaze-recipe-'));
fs.copyFileSync(path.join(ROOT, 'pos_database.db'), path.join(dir, 'pos_database.db'));

process.env.POS_USER_DATA_PATH = dir;
process.env.PORT = '3397';
const API = 'http://127.0.0.1:3397/api';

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

  const stockOf = (id) => db.prepare('SELECT stock FROM ingredients WHERE id=?').get(id).stock;

  console.log('=== INGREDIENTS, INCLUDING ONES THE KITCHEN MAKES ===');
  const flour = (await call('POST', '/inventory', A, { name: 'RT Flour', unit: 'g', stock: 10000 })).body;
  const cheese = (await call('POST', '/inventory', A, { name: 'RT Cheese', unit: 'g', stock: 5000 })).body;
  const dough = (await call('POST', '/inventory', A, { name: 'RT Dough', unit: 'g', is_prepared: true })).body;
  ok('an ingredient is created with its opening stock', near(flour.stock, 10000), 'got ' + flour.stock);
  ok('a prepared item is flagged as made, not bought', dough.is_prepared === 1);

  const opening = (await call('GET', '/inventory/moves?ingredient_id=' + flour.id, A)).body;
  ok('even the opening stock is in the ledger', opening.length === 1 && near(opening[0].delta, 10000));

  console.log();
  console.log('=== A BATCH TURNS RAW STOCK INTO PREPARED STOCK ===');
  const prep = (await call('POST', '/inventory/prep-recipes', A, {
    code: 'PR-T', name: 'RT Dough batch',
    output_ingredient_id: dough.id, output_quantity: 4800,
    lines: [{ ingredient_id: flour.id, quantity_required: 3000 }],
  })).body;
  ok('a prep recipe is created', !!prep.id);

  const batch = await call('POST', '/inventory/batches', A, { prep_recipe_id: prep.id, batches: 1 });
  ok('the batch is recorded', batch.status === 201);
  ok('flour went down by what the recipe uses', near(stockOf(flour.id), 7000), 'got ' + stockOf(flour.id));
  ok('dough went up by the MEASURED yield, not the 3000 g that went in',
     near(stockOf(dough.id), 4800), 'got ' + stockOf(dough.id));

  await call('POST', '/inventory/batches', A, { prep_recipe_id: prep.id, batches: 1, output_quantity: 4500 });
  ok('a weighed yield overrides the recipe', near(stockOf(dough.id), 9300), 'got ' + stockOf(dough.id));

  console.log();
  console.log('=== A SALE DEDUCTS THE RECIPE FOR THE SIZE SOLD ===');
  // Any item that is sold in sizes: the point of the test is that the
  // size-specific recipe wins, so the item needs at least one variant.
  const pizza = db.prepare(`
    SELECT m.id, m.name, m.price FROM menu_items m
     WHERE m.active = 1 AND EXISTS (SELECT 1 FROM item_variants v WHERE v.menu_item_id = m.id)
     ORDER BY m.id LIMIT 1
  `).get() || db.prepare('SELECT id, name, price FROM menu_items WHERE active=1 ORDER BY id LIMIT 1').get();
  const variant = db.prepare('SELECT id, label, price FROM item_variants WHERE menu_item_id=? ORDER BY sort_order LIMIT 1').get(pizza.id);
  console.log('   using ' + pizza.name + (variant ? ' (' + variant.label + ')' : ' (no sizes)'));

  await call('PUT', '/inventory/recipes', A, {
    menu_item_id: pizza.id, variant_id: variant ? variant.id : null,
    lines: [{ ingredient_id: dough.id, quantity_required: 160 },
            { ingredient_id: cheese.id, quantity_required: 75 }],
  });
  // A general recipe for the same item, which must lose to the size above.
  await call('PUT', '/inventory/recipes', A, {
    menu_item_id: pizza.id, variant_id: null,
    lines: [{ ingredient_id: dough.id, quantity_required: 9999 }],
  });

  let d0 = stockOf(dough.id), c0 = stockOf(cheese.id);
  const line = { id: pizza.id, name: pizza.name, price: variant ? variant.price : pizza.price,
                 quantity: 2, variant_id: variant ? variant.id : null };
  const sale = await call('POST', '/orders', A, { items: [line], payment_method: 'Cash', order_type: 'Takeaway' });
  ok('the sale went through', sale.status === 200 || sale.status === 201);
  ok('dough -320, so the size recipe won over the general one',
     near(stockOf(dough.id), d0 - 320), 'got ' + stockOf(dough.id));
  ok('cheese -150', near(stockOf(cheese.id), c0 - 150), 'got ' + stockOf(cheese.id));

  console.log();
  console.log('=== VOIDING PUTS BACK EXACTLY WHAT THE SALE TOOK ===');
  await call('PUT', `/orders/${sale.body.id}/void`, A, { pin: PIN });
  ok('dough restored', near(stockOf(dough.id), d0), 'got ' + stockOf(dough.id));
  ok('cheese restored', near(stockOf(cheese.id), c0), 'got ' + stockOf(cheese.id));

  console.log();
  console.log('=== A DEAL TAKES ITS CONTENTS OUT OF STOCK ===');
  const dealId = db.prepare('INSERT INTO deals (name,price,active) VALUES (?,?,1)').run('RT Deal', 900).lastInsertRowid;
  db.prepare('INSERT INTO deal_items (deal_id,menu_item_id,quantity,variant_id) VALUES (?,?,?,?)')
    .run(dealId, pizza.id, 1, variant ? variant.id : null);

  d0 = stockOf(dough.id); c0 = stockOf(cheese.id);
  const dealSale = await call('POST', '/orders', A, {
    items: [{ id: dealId, name: 'RT Deal', price: 900, quantity: 1, is_deal: true }],
    payment_method: 'Cash', order_type: 'Takeaway',
  });
  ok('the deal sale went through', dealSale.status === 200 || dealSale.status === 201);
  ok('the pizza inside the deal came out of stock',
     near(stockOf(dough.id), d0 - 160), 'got ' + stockOf(dough.id));
  ok('and its cheese too', near(stockOf(cheese.id), c0 - 75), 'got ' + stockOf(cheese.id));

  await call('PUT', `/orders/${dealSale.body.id}/void`, A, { pin: PIN });
  ok('voiding the deal gives the contents back', near(stockOf(dough.id), d0), 'got ' + stockOf(dough.id));

  console.log();
  console.log('=== A DEAL FLAVOUR RESOLVES TO THE ITEM ACTUALLY ON SALE ===');
  /*
   * menu_items keeps every item the shop has ever sold; a menu replacement
   * retires rows rather than deleting them. So a till can hold three
   * "Fajita"s with only one on sale, and the chosen flavour has to land on
   * that one. It used to match the oldest, which no recipe points at, and the
   * pizza inside the deal silently deducted nothing.
   */
  const mkItem = (nm, cat, active) => db.prepare(
    'INSERT INTO menu_items (name,category,price,active,has_variants) VALUES (?,?,?,?,1)'
  ).run(nm, cat, 100, active).lastInsertRowid;
  const mkVar = (id, label) => db.prepare(
    'INSERT INTO item_variants (menu_item_id,label,price,sort_order) VALUES (?,?,?,0)'
  ).run(id, label, 100).lastInsertRowid;

  const deadId = mkItem('ZZ Flavour', 'Regular Pizza', 0);   // retired, lower id
  mkVar(deadId, 'Small');
  const liveId = mkItem('ZZ Flavour', 'Regular Pizza', 1);   // on sale, higher id
  const liveVar = mkVar(liveId, 'Small');
  const holderId = mkItem('ZZ Holder', 'Regular Pizza', 1);
  const holderVar = mkVar(holderId, 'Small');

  // Only the live one has a recipe, exactly as the importer leaves things.
  await call('PUT', '/inventory/recipes', A, {
    menu_item_id: liveId, variant_id: liveVar,
    lines: [{ ingredient_id: dough.id, quantity_required: 111 }],
  });

  const flavDeal = db.prepare("INSERT INTO deals (name,price,active) VALUES ('ZZ Deal',500,1)").run().lastInsertRowid;
  db.prepare('INSERT INTO deal_items (deal_id,menu_item_id,quantity,variant_id) VALUES (?,?,1,?)')
    .run(flavDeal, holderId, holderVar);

  // A local name: d0 is still holding the deal section's reading, which the
  // preview checks further down compare against.
  const flavBefore = stockOf(dough.id);
  const flavSale = await call('POST', '/orders', A, {
    items: [{ id: flavDeal, name: 'ZZ Deal (ZZ Flavour)', price: 500, quantity: 1, is_deal: true }],
    payment_method: 'Cash', order_type: 'Takeaway',
  });
  ok('the deal sold', flavSale.status === 200 || flavSale.status === 201);
  ok('the chosen flavour used the ON-SALE item\'s recipe, not a retired namesake',
     near(stockOf(dough.id), flavBefore - 111), 'got ' + stockOf(dough.id));

  console.log();
  console.log('=== WASTE, PREVIEW AND THE LEDGER ===');
  const before = stockOf(cheese.id);
  const waste = await call('POST', '/inventory/waste', A, { ingredient_id: cheese.id, quantity: 100, note: 'dropped' });
  ok('waste is accepted', waste.status === 201);
  ok('and leaves the store', near(stockOf(cheese.id), before - 100), 'got ' + stockOf(cheese.id));

  // Read the level immediately before, so this asserts what a preview does
  // rather than what every section above it happened to leave behind.
  const beforePreview = stockOf(dough.id);
  const preview = (await call('POST', '/inventory/preview', A, { items: [line] })).body;
  ok('a preview says what a basket needs', preview.needs.some(n => n.ingredient_id === dough.id && near(n.required, 320)));
  ok('and deducts nothing', near(stockOf(dough.id), beforePreview), 'got ' + stockOf(dough.id));

  const big = (await call('POST', '/inventory/preview', A, {
    items: [{ ...line, quantity: 100000 }],
  })).body;
  ok('and warns before an order that cannot be made', big.short.length > 0);

  const ledger = (await call('GET', '/inventory/moves?limit=500', A)).body;
  const reasons = {};
  ledger.forEach(m => { reasons[m.reason] = (reasons[m.reason] || 0) + 1; });
  ok('sales are in the ledger', reasons.sale > 0);
  ok('voids are in the ledger', reasons.void > 0);
  ok('batches are in the ledger, both sides', reasons.batch_in > 0 && reasons.batch_out > 0);
  ok('waste is in the ledger', reasons.waste > 0);
  ok('every row says who did it', ledger.every(m => m.staff_name));
  console.log('   ' + JSON.stringify(reasons));

  console.log();
  console.log('=== GUARDS ===');
  const del = await call('DELETE', '/inventory/' + dough.id, A);
  ok('an ingredient a recipe still needs cannot be deleted', del.status === 409);

  const badBatch = await call('POST', '/inventory/batches', A, { prep_recipe_id: prep.id, batches: 0 });
  ok('a batch of zero is refused', badBatch.status === 400);

  const mgr = db.prepare("SELECT id FROM staff WHERE role='Manager' AND active=1 ORDER BY id LIMIT 1").get();
  if (mgr) {
    db.prepare('UPDATE staff SET pin=? WHERE id=?').run(bcrypt.hashSync('3131', 10), mgr.id);
    const M = (await call('POST', '/staff/login', null, { pin: '3131', staff_id: mgr.id })).body.token;
    const asMgr = await call('PUT', '/inventory/recipes', M, { menu_item_id: pizza.id, lines: [] });
    ok('a manager cannot rewrite recipes', asMgr.status === 403);
    const mgrBatch = await call('POST', '/inventory/batches', M, { prep_recipe_id: prep.id, batches: 1 });
    ok('but can record a batch they made', mgrBatch.status === 201);
  }

  console.log();
  console.log(failures ? failures + ' FAILED' : 'all passed');
 } catch (e) {
  console.error('THREW:', e);
  failures += 1;
 } finally {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  process.exit(failures ? 1 : 0);
 }
})();
