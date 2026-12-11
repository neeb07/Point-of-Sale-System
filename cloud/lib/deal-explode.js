/**
 * Exploding a deal into its items, cloud-side.
 *
 * The till resolves menu ids to names and categories at push time because an
 * id means a different product at each branch (see backend/sync/push.js). So a
 * deal reaches the cloud as a single order line — "Pizza Deal 1 (Chicken
 * Tikka)" — with no usable link back to what it contains. To count the burger
 * sold inside it, the cloud re-derives the contents from its OWN copy of the
 * menu, matching the deal by branch and name rather than by id.
 *
 * The match is name-based on purpose: it is the only key that survives the
 * trip from till to cloud, and the menu is the cloud's own, so the name it
 * stored is the name the till printed. Flavours chosen at the till are parsed
 * back out of the line exactly as the till's own reports do, so a pizza sold
 * in a deal counts under the flavour that was actually made.
 */

const isPizza = (c) => /pizza/i.test(String(c || ''));

/**
 * Load every deal's definition once, indexed for name matching.
 *
 * Deals are few, so one query up front beats a lookup per sold line. The
 * result is opaque — pass it to `explodeRow`.
 */
async function loadDeals(db) {
  const rows = await db.q(`
    SELECT d.branch_id, d.name AS deal_name,
           di.id AS di_id, di.quantity,
           mi.name AS item_name, mi.category, iv.label AS variant_label
    FROM deals d
    JOIN deal_items di ON di.deal_id = d.id
    LEFT JOIN menu_items   mi ON mi.id = di.menu_item_id
    LEFT JOIN item_variants iv ON iv.id = di.variant_id
    ORDER BY d.id, di.id
  `);

  const byKey = new Map();         // `${branch}::${name}` -> component rows (ordered)
  const namesByBranch = new Map(); // branch -> [deal names]
  for (const r of rows) {
    const key = `${r.branch_id}::${r.deal_name}`;
    if (!byKey.has(key)) {
      byKey.set(key, []);
      if (!namesByBranch.has(r.branch_id)) namesByBranch.set(r.branch_id, []);
      namesByBranch.get(r.branch_id).push(r.deal_name);
    }
    byKey.get(key).push(r);
  }
  return { byKey, namesByBranch };
}

/** Find the deal a sold line came from: an exact name, else a "name (…)" prefix. */
function matchDeal(index, branchId, lineName) {
  const exact = index.byKey.get(`${branchId}::${lineName}`);
  if (exact) return { name: lineName, comps: exact };
  const names = index.namesByBranch.get(branchId) || [];
  for (const name of names) {
    const prefix = `${name} (`;
    if (lineName.startsWith(prefix) && lineName.endsWith(')')) {
      return { name, comps: index.byKey.get(`${branchId}::${name}`) };
    }
  }
  return null;
}

function flavoursFrom(lineName, dealName) {
  const prefix = `${dealName} (`;
  if (!lineName.startsWith(prefix) || !lineName.endsWith(')')) return [];
  return lineName.slice(prefix.length, -1).split(',').map(x => x.trim()).filter(Boolean);
}

/**
 * The contents of one deal order line: `[{ name, quantity, category }]`.
 *
 * Names and sizes are built the same way the till names a directly-sold item,
 * so a deal's pizza lands on the same report row as that pizza sold on its
 * own. Returns an empty list for a line that matches no deal (a deal removed
 * from the menu since the sale, say) rather than guessing.
 */
function explodeRow(index, branchId, lineName) {
  const m = matchDeal(index, branchId, String(lineName || ''));
  if (!m) return [];
  const flavours = flavoursFrom(String(lineName || ''), m.name);
  let slot = 0;
  const out = [];
  for (const r of m.comps) {
    const qty = Number(r.quantity) || 1;
    const size = r.variant_label ? ` (${r.variant_label})` : '';
    const category = r.category || 'Uncategorized';
    if (!isPizza(r.category)) { out.push({ name: (r.item_name || 'Item') + size, quantity: qty, category }); continue; }
    for (let n = 0; n < qty; n++) {
      const flavour = flavours[slot++];
      out.push({ name: (flavour || 'Pizza') + size, quantity: 1, category });
    }
  }
  return out;
}

module.exports = { loadDeals, explodeRow };
