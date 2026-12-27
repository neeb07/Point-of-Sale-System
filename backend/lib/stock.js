const db = require('../db/database');
const { dealStockUnits } = require('./deal-contents');

/**
 * The one place stock is allowed to move.
 *
 * Inventory goes wrong in restaurants for a dull reason: stock gets changed
 * from several places, each slightly differently, and none of them records
 * why. Months later the count is out by nine kilos and nobody can say where
 * it went. So every path in this system -- a sale, a void, a batch of dough,
 * a dropped tray, a delivery from the supplier -- comes through `moveStock`,
 * and every one of them writes a row to the ledger saying what moved and
 * what caused it.
 *
 * Nothing here opens a transaction. A sale already runs inside one, and
 * nesting is how you end up with half a deduction committed. Callers that are
 * not already in a transaction wrap these in one themselves.
 */

/* ------------------------------------------------------------------ core -- */

const readStock = db.prepare('SELECT id, name, unit, stock FROM ingredients WHERE id = ?');
const writeStock = db.prepare('UPDATE ingredients SET stock = ? WHERE id = ?');
const writeMove = db.prepare(`
  INSERT INTO stock_moves
    (ingredient_id, delta, balance_after, reason, ref_type, ref_id, note, staff_id, staff_name)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const REASONS = new Set([
  'sale', 'void', 'batch_in', 'batch_out', 'waste', 'purchase', 'correction',
]);

/**
 * Move one ingredient by `delta` and record why.
 *
 * Returns the ledger row's shape, or null when there is nothing to do (a zero
 * move, or an ingredient that has since been deleted -- a recipe pointing at
 * a removed ingredient must not abort a sale that is already paid for).
 */
function moveStock(ingredientId, delta, meta = {}) {
  const qty = Number(delta);
  if (!ingredientId || !Number.isFinite(qty) || qty === 0) return null;

  const ing = readStock.get(ingredientId);
  if (!ing) return null;

  const reason = REASONS.has(meta.reason) ? meta.reason : 'correction';
  // Rounded to the milligram. Without it, repeated floating-point addition
  // leaves stock at 449.99999999999994 g and every report shows the noise.
  const balanceAfter = Math.round((Number(ing.stock || 0) + qty) * 1000) / 1000;

  writeStock.run(balanceAfter, ingredientId);
  writeMove.run(
    ingredientId, qty, balanceAfter, reason,
    meta.ref_type || null, meta.ref_id || null, meta.note || null,
    (meta.who && meta.who.staffId) || null,
    (meta.who && meta.who.name) || null,
  );

  return {
    ingredient_id: ingredientId, name: ing.name, unit: ing.unit,
    delta: qty, balance_after: balanceAfter,
  };
}

/* --------------------------------------------------------------- recipes -- */

/*
 * Which recipe applies to a sold line.
 *
 * A menu item may carry a recipe per size and/or one general recipe. The
 * size-specific one must win: a large pizza that silently fell back to the
 * generic recipe would deduct a small pizza's dough on every sale. The old
 * query returned whichever row the engine happened to produce first, which
 * was correct only by luck.
 */
const recipeForStmt = db.prepare(`
  SELECT id FROM recipes
   WHERE menu_item_id = ? AND (variant_id IS ? OR variant_id IS NULL)
   ORDER BY (variant_id IS NULL) ASC
   LIMIT 1
`);
const recipeLinesStmt = db.prepare(
  'SELECT ingredient_id, quantity_required FROM recipe_ingredients WHERE recipe_id = ?'
);

function recipeIdFor(menuItemId, variantId) {
  if (menuItemId == null) return null;
  const row = recipeForStmt.get(menuItemId, variantId == null ? null : variantId);
  return row ? row.id : null;
}

/**
 * What one sold line puts through the kitchen, as menu items.
 *
 * A plain item is itself. A deal is whatever is inside it -- see
 * `dealStockUnits`. This is the only difference between the two, and keeping
 * it in one function is what stops the sale path and the void path from
 * drifting apart.
 */
function unitsForLine(line) {
  const qty = Number(line.quantity) || 0;
  if (qty <= 0) return [];
  const isDeal = line.is_deal === 1 || line.is_deal === true;
  const id = line.menu_item_id != null ? line.menu_item_id : line.id;
  if (!isDeal) {
    return [{ menu_item_id: id, variant_id: line.variant_id || null, quantity: qty }];
  }
  return dealStockUnits(id, line.name).map((c) => ({
    menu_item_id: c.menu_item_id,
    variant_id: c.variant_id || null,
    quantity: (Number(c.quantity) || 0) * qty,
  }));
}

/** Every ingredient a set of lines consumes, already totalled per ingredient. */
function ingredientDemand(lines) {
  const need = new Map();
  (lines || []).forEach((line) => {
    unitsForLine(line).forEach((u) => {
      const recipeId = recipeIdFor(u.menu_item_id, u.variant_id);
      if (!recipeId) return;
      recipeLinesStmt.all(recipeId).forEach((ri) => {
        const amount = (Number(ri.quantity_required) || 0) * u.quantity;
        if (!amount) return;
        need.set(ri.ingredient_id, (need.get(ri.ingredient_id) || 0) + amount);
      });
    });
  });
  return need;
}

/* ----------------------------------------------------------------- sales -- */

/**
 * Take a completed sale out of stock.
 *
 * Returns anything that has gone negative, so the till can warn. It does not
 * refuse the sale: the food has already been handed over, and a POS that
 * rejects a paid order because a count is stale is worse than a wrong count.
 */
function consumeForOrder(orderId, lines, who) {
  const short = [];
  ingredientDemand(lines).forEach((amount, ingredientId) => {
    const move = moveStock(ingredientId, -amount, {
      reason: 'sale', ref_type: 'order', ref_id: orderId, who,
    });
    if (move && move.balance_after < 0) short.push(move);
  });
  return short;
}

/** Put a voided sale's ingredients back, mirroring the deduction exactly. */
function restoreForOrder(orderId, lines, who) {
  ingredientDemand(lines).forEach((amount, ingredientId) => {
    moveStock(ingredientId, amount, {
      reason: 'void', ref_type: 'order', ref_id: orderId, who,
    });
  });
}

/* --------------------------------------------------------------- batches -- */

const prepRecipeStmt = db.prepare('SELECT * FROM prep_recipes WHERE id = ?');
const prepLinesStmt = db.prepare(
  'SELECT ingredient_id, quantity_required FROM prep_recipe_ingredients WHERE prep_recipe_id = ?'
);
const insertBatchStmt = db.prepare(`
  INSERT INTO prep_batches (prep_recipe_id, batches, output_quantity, staff_id, staff_name, note)
  VALUES (?, ?, ?, ?, ?, ?)
`);

/**
 * Record that the kitchen made something: raw stock out, prepared stock in.
 *
 * `outputQuantity` may be given to override the recipe's yield, because the
 * yield on paper is an estimate and what came out of the pot is a fact. When
 * the kitchen weighs a batch, that number should be the one recorded.
 */
function produceBatch({ prepRecipeId, batches = 1, outputQuantity, note, who }) {
  const recipe = prepRecipeStmt.get(prepRecipeId);
  if (!recipe) throw Object.assign(new Error('Prep recipe not found'), { status: 404 });

  const multiplier = Number(batches);
  if (!Number.isFinite(multiplier) || multiplier <= 0) {
    throw Object.assign(new Error('Batches must be greater than zero'), { status: 400 });
  }

  const produced = outputQuantity == null || outputQuantity === ''
    ? (Number(recipe.output_quantity) || 0) * multiplier
    : Number(outputQuantity);
  if (!Number.isFinite(produced) || produced <= 0) {
    throw Object.assign(new Error('Output quantity must be greater than zero'), { status: 400 });
  }

  const batchId = insertBatchStmt.run(
    prepRecipeId, multiplier, produced,
    (who && who.staffId) || null, (who && who.name) || null, note || null,
  ).lastInsertRowid;

  const short = [];
  prepLinesStmt.all(prepRecipeId).forEach((pl) => {
    const amount = (Number(pl.quantity_required) || 0) * multiplier;
    const move = moveStock(pl.ingredient_id, -amount, {
      reason: 'batch_out', ref_type: 'prep_batch', ref_id: batchId, who,
      note: recipe.name,
    });
    if (move && move.balance_after < 0) short.push(move);
  });

  moveStock(recipe.output_ingredient_id, produced, {
    reason: 'batch_in', ref_type: 'prep_batch', ref_id: batchId, who, note: recipe.name,
  });

  return { batch_id: batchId, produced, short };
}

/* -------------------------------------------------------------- by hand -- */

/** Stock thrown away: burnt, dropped, spoiled. Always needs a reason. */
function recordWaste({ ingredientId, quantity, note, who }) {
  const qty = Math.abs(Number(quantity));
  if (!Number.isFinite(qty) || qty <= 0) {
    throw Object.assign(new Error('Quantity must be greater than zero'), { status: 400 });
  }
  const move = moveStock(ingredientId, -qty, {
    reason: 'waste', ref_type: 'manual', note: note || null, who,
  });
  if (!move) throw Object.assign(new Error('Ingredient not found'), { status: 404 });
  return move;
}

/**
 * A delivery in, or a correction after a physical count.
 *
 * `mode` is 'add', 'subtract' or 'set'. A count is filed as a correction with
 * the difference, not as a silent overwrite, so the ledger still adds up.
 */
function adjustStock({ ingredientId, mode, amount, reason, note, who }) {
  const ing = readStock.get(ingredientId);
  if (!ing) throw Object.assign(new Error('Ingredient not found'), { status: 404 });

  const value = Number(amount);
  if (!Number.isFinite(value)) {
    throw Object.assign(new Error('A numeric amount is required'), { status: 400 });
  }

  let delta;
  if (mode === 'set') delta = value - Number(ing.stock || 0);
  else if (mode === 'subtract') delta = -Math.abs(value);
  else delta = Math.abs(value);

  if (delta === 0) return { ingredient_id: ingredientId, delta: 0, balance_after: ing.stock };

  const chosen = reason || (mode === 'set' ? 'correction' : delta > 0 ? 'purchase' : 'correction');
  return moveStock(ingredientId, delta, {
    reason: chosen, ref_type: 'manual', note: note || null, who,
  });
}

/* ----------------------------------------------------------------- views -- */

/**
 * What a basket would consume, without consuming it.
 *
 * Lets a screen show "this order will take you below zero on cheese" before
 * the sale, which is the warning worth having -- after the fact it is just a
 * negative number.
 */
function previewDemand(lines) {
  const out = [];
  ingredientDemand(lines).forEach((amount, ingredientId) => {
    const ing = readStock.get(ingredientId);
    if (!ing) return;
    out.push({
      ingredient_id: ingredientId, name: ing.name, unit: ing.unit,
      required: amount, in_stock: ing.stock,
      short_by: amount > ing.stock ? Math.round((amount - ing.stock) * 1000) / 1000 : 0,
    });
  });
  return out.sort((a, b) => b.short_by - a.short_by || a.name.localeCompare(b.name));
}

module.exports = {
  moveStock,
  recipeIdFor,
  unitsForLine,
  ingredientDemand,
  consumeForOrder,
  restoreForOrder,
  produceBatch,
  recordWaste,
  adjustStock,
  previewDemand,
};
