const db = require('../db/database');

/**
 * What is inside a deal.
 *
 * A deal is sold as one line — "Pizza Deal 2" — but the kitchen has to make
 * the pizza, the wings and the drink, a customer wants to see what the price
 * covered, and the reports have to count the burger that went out inside it.
 * The contents are read from the deal's current definition rather than stored
 * per order: the definition is what the shop sells today, and a deal edited
 * later is a rare thing to reprint.
 *
 * This lives in its own module because two very different callers need the
 * exact same answer: the order routes (receipts, kitchen copies) and the
 * reports (item and category sales). Keeping one implementation means a deal
 * can never be exploded one way for the receipt and another way for the
 * report.
 */

const dealContentsStmt = db.prepare(`
  SELECT di.quantity, mi.name, mi.category, iv.label AS variant_label
    FROM deal_items di
    LEFT JOIN menu_items    mi ON mi.id = di.menu_item_id
    LEFT JOIN item_variants iv ON iv.id = di.variant_id
   WHERE di.deal_id = ?
   ORDER BY di.id
`);
const dealNameStmt = db.prepare('SELECT name FROM deals WHERE id = ?');
const isPizzaLine = (category) => /pizza/i.test(String(category || ''));

/**
 * The flavours chosen for a deal's pizzas, read back from the order line.
 *
 * The till appends them to the deal's name when the cashier picks them —
 * "Platter Deal 1 (Vegetable Pizza, Tikka)" — and that name is what the order
 * stores, so this is the one place they survive. The deal's definition names
 * a placeholder pizza for pricing and size; the receipt must show what was
 * actually chosen, never the placeholder.
 */
function chosenFlavours(dealId, lineName) {
  const deal = dealNameStmt.get(dealId);
  if (!deal || !lineName) return [];
  const prefix = `${deal.name} (`;
  const s = String(lineName);
  if (!s.startsWith(prefix) || !s.endsWith(')')) return [];
  return s.slice(prefix.length, -1).split(',').map(x => x.trim()).filter(Boolean);
}

/**
 * One entry per physical thing in the deal, with flavours resolved.
 *
 * Names are built the same way the till names a directly-sold item — base
 * name with the size variant in parentheses, e.g. "Chicken Tikka (Small)" —
 * so a flavour sold inside a deal lands on the *same* report row as the same
 * pizza sold on its own, rather than splitting into a near-duplicate. Each
 * entry also carries the item's menu `category`, which the sales reports need
 * and the receipt simply ignores.
 */
function explode(dealId, lineName) {
  const flavours = chosenFlavours(dealId, lineName);
  let slot = 0;
  return dealContentsStmt.all(dealId).flatMap((r) => {
    const qty = Number(r.quantity) || 1;
    const size = r.variant_label ? ` (${r.variant_label})` : '';
    const category = r.category || 'Uncategorized';
    if (!isPizzaLine(r.category)) return [{ name: (r.name || 'Item') + size, quantity: qty, category }];
    // One entry per pizza, each with the flavour picked for that slot; a
    // slot with no choice recorded is a pizza of that size, not the
    // placeholder the deal was priced against.
    const out = [];
    for (let n = 0; n < qty; n++) {
      const flavour = flavours[slot++];
      out.push({ name: (flavour || 'Pizza') + size, quantity: 1, category });
    }
    return out;
  });
}

/** The receipt/kitchen view: name and quantity only, output shape unchanged. */
function dealContents(dealId, lineName) {
  try {
    return explode(dealId, lineName).map(({ name, quantity }) => ({ name, quantity }));
  } catch (e) { return []; }
}

/** The reports view: the same contents, each tagged with its menu category. */
function dealComponentRows(dealId, lineName) {
  try { return explode(dealId, lineName); } catch (e) { return []; }
}

/**
 * Attach `contents` to every deal line; other lines are returned as they are.
 *
 * `print_name` is the deal's bare name for the receipt: the flavours are
 * listed inside the contents, so repeating them in the line above would say
 * the same thing twice. `name` keeps the flavours, because it is what the
 * order stores and what the flavours are read back from.
 */
function withDealContents(items) {
  return (items || []).map((i) => {
    const isDeal = i.is_deal === 1 || i.is_deal === true;
    const dealId = i.menu_item_id != null ? i.menu_item_id : i.id;
    if (!isDeal || dealId == null) return i;
    const deal = dealNameStmt.get(dealId);
    return { ...i, contents: dealContents(dealId, i.name), print_name: (deal && deal.name) || i.name };
  });
}

module.exports = { dealContents, dealComponentRows, withDealContents, chosenFlavours, isPizzaLine };
