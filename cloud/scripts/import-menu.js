/**
 * Load the shop's menu into the cloud, once.
 *
 *   DATABASE_URL=... node scripts/import-menu.js
 *
 * The cloud becomes the menu's owner, so it needs the current menu to start
 * from. This reads `backend/db/menu-data.js` — the same file that seeds a fresh
 * till — so both sides begin identical rather than the cloud starting empty and
 * wiping every branch on the first snapshot.
 *
 * The menu is per branch now, so this loads the same starting menu into **every
 * active branch**. The two begin identical and diverge as the owner edits each
 * on the dashboard. Pair the branches first — there is nothing to import into
 * otherwise.
 *
 * Refuses to run twice. Re-importing would duplicate every item, and since the
 * tills pull whatever is here, that would land on the shop floor.
 */
const path = require('path');
const db = require('../db/pg');
const { createSchema } = require('../db/schema');
const { MENU, DEALS } = require(path.join(__dirname, '..', '..', 'backend', 'db', 'menu-data.js'));

(async () => {
  await createSchema(db);

  const existing = await db.one('SELECT COUNT(*)::int AS n FROM menu_items');
  if (existing.n > 0) {
    console.error(`\n  The cloud already holds ${existing.n} menu items.`);
    console.error('  Refusing to import again — edit on the dashboard instead.\n');
    process.exit(1);
  }

  const branches = await db.q('SELECT id, name FROM branches WHERE active = 1 ORDER BY id');
  if (!branches.length) {
    console.error('\n  No active branches to import into. Pair a branch first.\n');
    process.exit(1);
  }

  /** Load the whole menu into one branch, and move its version off zero. */
  async function importInto(client, branchId) {
    const itemIds = new Map();
    const variantIds = new Map();
    const warnings = [];

    for (const m of MENU) {
      const hasVariants = Array.isArray(m.v) && m.v.length > 0;
      const r = await client.query(`
        INSERT INTO menu_items (name, category, price, has_variants, description, active, branch_id)
        VALUES ($1,$2,$3,$4,$5,1,$6) RETURNING id
      `, [m.n, m.c, hasVariants ? 0 : (m.p || 0), hasVariants ? 1 : 0, m.d || null, branchId]);
      itemIds.set(m.n, r.rows[0].id);

      if (hasVariants) {
        for (const [i, [label, price]] of m.v.entries()) {
          const v = await client.query(
            'INSERT INTO item_variants (menu_item_id, label, price, sort_order) VALUES ($1,$2,$3,$4) RETURNING id',
            [r.rows[0].id, label, price, i]);
          variantIds.set(`${m.n} ${label}`, v.rows[0].id);
        }
      }
    }

    for (const d of DEALS) {
      const r = await client.query(`
        INSERT INTO deals (name, description, price, deal_group, active, branch_id)
        VALUES ($1,$2,$3,$4,1,$5) RETURNING id
      `, [d.n, d.d, d.p, d.g, branchId]);

      for (const [itemName, qty, variantLabel] of d.items) {
        const itemId = itemIds.get(itemName);
        if (!itemId) { warnings.push(`${d.n}: no menu item "${itemName}"`); continue; }
        const variantId = variantLabel ? (variantIds.get(`${itemName} ${variantLabel}`) || null) : null;
        if (variantLabel && !variantId) warnings.push(`${d.n}: "${itemName}" has no variant "${variantLabel}"`);
        await client.query(
          'INSERT INTO deal_items (deal_id, menu_item_id, quantity, variant_id) VALUES ($1,$2,$3,$4)',
          [r.rows[0].id, itemId, qty, variantId]);
      }
    }

    // Starts at 1, not 0: a till that has never synced records 0, so any
    // imported menu must look newer than "no menu at all".
    await client.query(`
      INSERT INTO branch_menu_version (branch_id, version, updated_at)
      VALUES ($1, 1, NOW())
      ON CONFLICT (branch_id) DO UPDATE
        SET version = GREATEST(branch_menu_version.version, 0) + 1, updated_at = NOW()
    `, [branchId]);

    return warnings;
  }

  const result = await db.tx(async (client) => {
    const warnings = [];
    for (const b of branches) {
      const w = await importInto(client, b.id);
      w.forEach(line => warnings.push(`[${b.name}] ${line}`));
    }
    return { items: MENU.length, deals: DEALS.length, warnings };
  });

  const names = branches.map(b => b.name).join(', ');
  console.log(`\n  Imported ${result.items} menu items and ${result.deals} deals into ${branches.length} branch(es): ${names}.`);
  console.log('  Each branch now has its own copy; tills will pull it on their next heartbeat.');
  if (result.warnings.length) {
    console.log('\n  Warnings:');
    result.warnings.forEach(w => console.log('    - ' + w));
  }
  console.log('');
  await db.close();
})().catch(async (err) => {
  console.error(`\n  ${err.message}\n`);
  process.exit(1);
});
