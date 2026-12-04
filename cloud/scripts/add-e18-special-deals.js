/**
 * Add the four "Special Deals" to the E-18 branch only.
 *
 *   cd cloud && node scripts/add-e18-special-deals.js
 *
 * Transcribed from the printed Special Deals card. These belong to E-18
 * (branch 1) alone; Lehtrar Road's menu is untouched, which is exactly what the
 * per-branch menu was built for.
 *
 * Two things the card needs that the menu did not have:
 *
 *   - A "Small" size on the Blaze Special pizzas, at Rs 850, because Deal 1 is a
 *     Small Blaze Special and the line only had Medium/Large/X-Large.
 *   - The pizza and pasta lines are left for the customer to flavour at the
 *     till. The deal line points at one item purely to carry its category and
 *     size; the till's flavour picker then offers every flavour in that
 *     category (see frontend MenuPanel.tsx). So "Blaze Special Pizza" on the
 *     card becomes "any Blaze Special flavour, chosen when the order is rung
 *     up", and likewise for the stuffed-crust pizza and the pasta.
 *
 * Idempotent: re-running skips a size or a deal that is already there and does
 * not bump the version for nothing, so it is safe against the live database.
 */
const db = require('../db/pg');

const BRANCH = 1; // E-18 Branch

// Representative items only — the flavour is chosen at the till. The size on
// each pizza/pasta line is what the deal is priced for.
const DEALS = [
  { n: 'Special Deal 1', p: 1150,
    d: '1 Small Blaze Special Pizza + 3 Wings + 500ml Drink',
    items: [
      { item: 'Donner Special', qty: 1, variant: 'Small' },   // any Blaze Special flavour
      { item: 'Crispy Wings',   qty: 1, variant: '3 Pieces' },
      { item: '500ml Drink',    qty: 1, variant: 'Option A' },
    ] },
  { n: 'Special Deal 2', p: 1850,
    d: '1 Medium Blaze Special Pizza + Loaded Fries + 1 Liter Cold Drink',
    items: [
      { item: 'Donner Special', qty: 1, variant: 'Medium' },  // any Blaze Special flavour
      { item: 'Loaded Fries',   qty: 1, variant: 'F1' },
      { item: '1 Liter Drink',  qty: 1, variant: 'Option A' },
    ] },
  { n: 'Special Deal 3', p: 1600,
    d: '1 Mexican Sandwich + 1 Euro Sandwich + 1 Liter Cold Drink',
    items: [
      { item: 'Mexican Sandiwch', qty: 1, variant: null },    // spelling as stored in the menu
      { item: 'Euro Sandwich',    qty: 1, variant: null },
      { item: '1 Liter Drink',    qty: 1, variant: 'Option A' },
    ] },
  { n: 'Special Deal 4', p: 1990,
    d: '1 Medium Stuffed-Crust Pizza + Pasta + 1 Liter Cold Drink',
    items: [
      { item: 'Kabab Crust',        qty: 1, variant: 'Medium' }, // any Stuff Crust flavour
      { item: 'Creamy Baked Pasta', qty: 1, variant: 'F1' },     // any Pasta flavour
      { item: '1 Liter Drink',      qty: 1, variant: 'Option A' },
    ] },
];

async function itemId(client, name) {
  const r = await client.query(
    'SELECT id FROM menu_items WHERE branch_id = $1 AND name = $2 AND active = 1', [BRANCH, name]);
  if (!r.rows.length) throw new Error(`Menu item not found in E-18: "${name}"`);
  return r.rows[0].id;
}

async function variantId(client, menuItemId, label) {
  const r = await client.query(
    'SELECT id FROM item_variants WHERE menu_item_id = $1 AND label = $2', [menuItemId, label]);
  if (!r.rows.length) throw new Error(`Variant "${label}" not found for item ${menuItemId}`);
  return r.rows[0].id;
}

(async () => {
  const report = { smallAdded: [], smallSkipped: [], dealsAdded: [], dealsSkipped: [] };

  await db.tx(async (client) => {
    // 1. A Small (Rs 850) size on every Blaze Special pizza, so any flavour the
    //    customer picks for Deal 1 has the size the deal is priced for.
    const blaze = await client.query(
      "SELECT id, name FROM menu_items WHERE branch_id = $1 AND category = 'Blaze Special' AND active = 1 ORDER BY name",
      [BRANCH]);
    for (const row of blaze.rows) {
      const has = await client.query(
        "SELECT 1 FROM item_variants WHERE menu_item_id = $1 AND label = 'Small'", [row.id]);
      if (has.rows.length) { report.smallSkipped.push(row.name); continue; }
      // Put Small first, ahead of Medium/Large/X-Large.
      await client.query('UPDATE item_variants SET sort_order = sort_order + 1 WHERE menu_item_id = $1', [row.id]);
      await client.query(
        "INSERT INTO item_variants (menu_item_id, label, price, sort_order) VALUES ($1, 'Small', 850, 0)", [row.id]);
      report.smallAdded.push(row.name);
    }

    // 2. The four deals, with their lines.
    for (const d of DEALS) {
      const exists = await client.query(
        'SELECT 1 FROM deals WHERE branch_id = $1 AND name = $2 AND active = 1', [BRANCH, d.n]);
      if (exists.rows.length) { report.dealsSkipped.push(d.n); continue; }

      const dr = await client.query(
        "INSERT INTO deals (name, description, price, deal_group, active, branch_id) VALUES ($1,$2,$3,'Special Deals',1,$4) RETURNING id",
        [d.n, d.d, d.p, BRANCH]);
      const dealId = dr.rows[0].id;

      for (const line of d.items) {
        const iid = await itemId(client, line.item);
        const vid = line.variant ? await variantId(client, iid, line.variant) : null;
        await client.query(
          'INSERT INTO deal_items (deal_id, menu_item_id, quantity, variant_id) VALUES ($1,$2,$3,$4)',
          [dealId, iid, line.qty, vid]);
      }
      report.dealsAdded.push(d.n);
    }

    // 3. Move E-18's menu version only if something actually changed, so the
    //    E-18 till pulls the new menu and nothing happens on a no-op re-run.
    if (report.smallAdded.length || report.dealsAdded.length) {
      const v = await client.query(`
        INSERT INTO branch_menu_version (branch_id, version, updated_at)
        VALUES ($1, 1, NOW())
        ON CONFLICT (branch_id) DO UPDATE
          SET version = branch_menu_version.version + 1, updated_at = NOW()
        RETURNING version
      `, [BRANCH]);
      report.version = v.rows[0].version;
    }
  });

  console.log('\n  E-18 Special Deals');
  console.log('  Small size added to: ' + (report.smallAdded.join(', ') || '(none — already present)'));
  if (report.smallSkipped.length) console.log('  Small already on:    ' + report.smallSkipped.join(', '));
  console.log('  Deals added:         ' + (report.dealsAdded.join(', ') || '(none — already present)'));
  if (report.dealsSkipped.length) console.log('  Deals already there: ' + report.dealsSkipped.join(', '));
  if (report.version != null) console.log(`  E-18 menu version is now ${report.version}; the E-18 till will pull on its next heartbeat.`);
  else console.log('  Nothing changed; version left as is.');
  console.log('');
  await db.close();
})().catch(async (err) => {
  console.error('\n  Failed:', err.message, '\n');
  try { await db.close(); } catch (e) {}
  process.exit(1);
});
