const express = require('express');
const router = express.Router();
const db = require('../db/database');
const stock = require('../lib/stock');
const { isAdminRole } = require('../middleware/auth');

/**
 * Inventory: what is in the store, what it turns into, and why it moved.
 *
 * Three groups of endpoints, in the order the shop uses them:
 *
 *   - **Ingredients.** What is bought and what is prepared. Both are rows in
 *     the same table; `is_prepared` only says which side of the kitchen door
 *     it came from.
 *   - **Recipes.** A menu recipe says what a sale consumes. A prep recipe
 *     says what a batch consumes and what it produces.
 *   - **Movements.** Batches, waste, corrections, and the ledger that
 *     explains every number on this screen.
 *
 * Nothing here writes to `ingredients.stock` directly. Every change goes
 * through lib/stock so that it lands in the ledger — a stock level that can
 * change without leaving a trace is a stock level nobody can trust.
 */

const who = (req) => ({
  staffId: (req.user && req.user.staffId) || null,
  name: (req.user && req.user.name) || null,
});

/** Recipes are shop set-up, not day-to-day work: managers do not edit them. */
function requireAdmin(req, res, next) {
  if (!req.user || isAdminRole(req.user.role)) return next();
  return res.status(403).json({ error: 'Only an administrator can change recipes' });
}

const fail = (res, err, fallback) => {
  const status = err && err.status ? err.status : 500;
  if (status === 500) console.error(fallback, err);
  res.status(status).json({ error: status === 500 ? fallback : err.message });
};

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

/* =================================================================== stock = */

// GET all ingredients
router.get('/', (req, res) => {
  try {
    res.json(db.prepare(`
      SELECT id, code, name, unit, stock, low_stock_threshold, cost_per_unit,
             COALESCE(is_prepared, 0) AS is_prepared
        FROM ingredients
       ORDER BY COALESCE(is_prepared, 0) ASC, name ASC
    `).all());
  } catch (error) {
    fail(res, error, 'Failed to fetch inventory');
  }
});

// GET low stock count, for the POS banner
router.get('/low-stock', (req, res) => {
  try {
    const row = db.prepare(
      'SELECT COUNT(*) AS count FROM ingredients WHERE stock <= low_stock_threshold'
    ).get();
    res.json({ count: row.count });
  } catch (error) {
    fail(res, error, 'Failed to fetch low stock count');
  }
});

// POST a new ingredient. Opening stock is recorded as a movement, not written
// straight in, so even the first number has a reason beside it.
router.post('/', (req, res) => {
  const { name, unit, stock: opening, low_stock_threshold, cost_per_unit, is_prepared, code } = req.body || {};
  if (!name || !unit) return res.status(400).json({ error: 'Name and unit are required' });

  try {
    const created = db.transaction(() => {
      const id = db.prepare(`
        INSERT INTO ingredients (name, unit, stock, low_stock_threshold, cost_per_unit, is_prepared, code)
        VALUES (?, ?, 0, ?, ?, ?, ?)
      `).run(
        String(name).trim(), String(unit).trim(),
        num(low_stock_threshold) || 0, num(cost_per_unit) || 0,
        is_prepared ? 1 : 0, (code && String(code).trim()) || null,
      ).lastInsertRowid;

      const start = num(opening);
      if (start) {
        stock.moveStock(id, start, {
          reason: 'correction', ref_type: 'manual', note: 'Opening stock', who: who(req),
        });
      }
      return id;
    })();

    res.status(201).json(db.prepare('SELECT * FROM ingredients WHERE id = ?').get(created));
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(400).json({ error: 'An ingredient with this name already exists' });
    }
    fail(res, error, 'Failed to add ingredient');
  }
});

/* ================================================================= recipes = */

const recipeLines = db.prepare(`
  SELECT ri.ingredient_id, ri.quantity_required, i.name, i.unit, COALESCE(i.is_prepared,0) AS is_prepared
    FROM recipe_ingredients ri
    JOIN ingredients i ON i.id = ri.ingredient_id
   WHERE ri.recipe_id = ?
   ORDER BY i.name
`);

// GET every menu recipe, with the item and size it belongs to.
router.get('/recipes', (req, res) => {
  try {
    const where = req.query.menu_item_id ? 'WHERE r.menu_item_id = ?' : '';
    const params = req.query.menu_item_id ? [Number(req.query.menu_item_id)] : [];
    const rows = db.prepare(`
      SELECT r.id, r.menu_item_id, r.variant_id,
             m.name AS menu_item_name, m.category,
             v.label AS variant_label
        FROM recipes r
        LEFT JOIN menu_items    m ON m.id = r.menu_item_id
        LEFT JOIN item_variants v ON v.id = r.variant_id
        ${where}
       ORDER BY m.category, m.name, v.sort_order
    `).all(...params);
    res.json(rows.map(r => ({ ...r, lines: recipeLines.all(r.id) })));
  } catch (error) {
    fail(res, error, 'Failed to fetch recipes');
  }
});

/*
 * PUT a menu recipe: the whole ingredient list for one item-and-size, at once.
 *
 * Replacing the lines wholesale rather than patching them one by one is what
 * makes this safe to call from a form — there is no way to end up with a
 * half-saved recipe, and sending an empty list is how a recipe is cleared.
 */
router.put('/recipes', requireAdmin, (req, res) => {
  const { menu_item_id, variant_id, lines } = req.body || {};
  if (!menu_item_id) return res.status(400).json({ error: 'menu_item_id is required' });
  if (!Array.isArray(lines)) return res.status(400).json({ error: 'lines must be a list' });

  const clean = lines
    .map(l => ({ ingredient_id: Number(l.ingredient_id), quantity_required: Number(l.quantity_required) }))
    .filter(l => l.ingredient_id && Number.isFinite(l.quantity_required) && l.quantity_required > 0);

  try {
    const recipeId = db.transaction(() => {
      const vId = variant_id == null || variant_id === '' ? null : Number(variant_id);
      const existing = db.prepare(
        'SELECT id FROM recipes WHERE menu_item_id = ? AND variant_id IS ?'
      ).get(Number(menu_item_id), vId);

      const id = existing
        ? existing.id
        : db.prepare('INSERT INTO recipes (menu_item_id, variant_id) VALUES (?, ?)')
            .run(Number(menu_item_id), vId).lastInsertRowid;

      db.prepare('DELETE FROM recipe_ingredients WHERE recipe_id = ?').run(id);
      const add = db.prepare(
        'INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity_required) VALUES (?, ?, ?)'
      );
      clean.forEach(l => add.run(id, l.ingredient_id, l.quantity_required));
      return id;
    })();

    res.json({ id: recipeId, lines: recipeLines.all(recipeId) });
  } catch (error) {
    fail(res, error, 'Failed to save recipe');
  }
});

router.delete('/recipes/:id', requireAdmin, (req, res) => {
  try {
    const out = db.prepare('DELETE FROM recipes WHERE id = ?').run(req.params.id);
    if (!out.changes) return res.status(404).json({ error: 'Recipe not found' });
    res.json({ success: true });
  } catch (error) {
    fail(res, error, 'Failed to delete recipe');
  }
});

/* ============================================================ prep recipes = */

const prepLines = db.prepare(`
  SELECT pri.ingredient_id, pri.quantity_required, i.name, i.unit
    FROM prep_recipe_ingredients pri
    JOIN ingredients i ON i.id = pri.ingredient_id
   WHERE pri.prep_recipe_id = ?
   ORDER BY i.name
`);

router.get('/prep-recipes', (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT p.*, i.name AS output_name, i.unit AS output_unit, i.stock AS output_stock
        FROM prep_recipes p
        LEFT JOIN ingredients i ON i.id = p.output_ingredient_id
       ORDER BY p.code, p.name
    `).all();
    res.json(rows.map(p => ({ ...p, lines: prepLines.all(p.id) })));
  } catch (error) {
    fail(res, error, 'Failed to fetch prep recipes');
  }
});

/** Shared by create and update: the lines are always replaced as a whole. */
function savePrepLines(prepRecipeId, lines) {
  db.prepare('DELETE FROM prep_recipe_ingredients WHERE prep_recipe_id = ?').run(prepRecipeId);
  const add = db.prepare(
    'INSERT INTO prep_recipe_ingredients (prep_recipe_id, ingredient_id, quantity_required) VALUES (?, ?, ?)'
  );
  (lines || [])
    .map(l => ({ ingredient_id: Number(l.ingredient_id), quantity_required: Number(l.quantity_required) }))
    .filter(l => l.ingredient_id && Number.isFinite(l.quantity_required) && l.quantity_required > 0)
    .forEach(l => add.run(prepRecipeId, l.ingredient_id, l.quantity_required));
}

router.post('/prep-recipes', requireAdmin, (req, res) => {
  const { code, name, output_ingredient_id, output_quantity, notes, lines } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (!output_ingredient_id) return res.status(400).json({ error: 'An output ingredient is required' });
  if (!(num(output_quantity) > 0)) {
    return res.status(400).json({ error: 'Output quantity must be greater than zero' });
  }

  try {
    const id = db.transaction(() => {
      const newId = db.prepare(`
        INSERT INTO prep_recipes (code, name, output_ingredient_id, output_quantity, notes)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        (code && String(code).trim()) || null, String(name).trim(),
        Number(output_ingredient_id), num(output_quantity), notes || null,
      ).lastInsertRowid;

      // Whatever a prep recipe makes is by definition made, not bought.
      db.prepare('UPDATE ingredients SET is_prepared = 1 WHERE id = ?').run(Number(output_ingredient_id));
      savePrepLines(newId, lines);
      return newId;
    })();

    res.status(201).json(db.prepare('SELECT * FROM prep_recipes WHERE id = ?').get(id));
  } catch (error) {
    fail(res, error, 'Failed to create prep recipe');
  }
});

router.put('/prep-recipes/:id', requireAdmin, (req, res) => {
  const { code, name, output_ingredient_id, output_quantity, notes, active, lines } = req.body || {};
  try {
    const row = db.prepare('SELECT * FROM prep_recipes WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Prep recipe not found' });

    db.transaction(() => {
      const outId = output_ingredient_id !== undefined
        ? Number(output_ingredient_id) : row.output_ingredient_id;
      db.prepare(`
        UPDATE prep_recipes
           SET code = ?, name = ?, output_ingredient_id = ?, output_quantity = ?,
               notes = ?, active = ?
         WHERE id = ?
      `).run(
        code !== undefined ? (code && String(code).trim()) || null : row.code,
        name !== undefined ? String(name).trim() : row.name,
        outId,
        output_quantity !== undefined ? num(output_quantity) : row.output_quantity,
        notes !== undefined ? notes || null : row.notes,
        active !== undefined ? (active ? 1 : 0) : row.active,
        req.params.id,
      );
      db.prepare('UPDATE ingredients SET is_prepared = 1 WHERE id = ?').run(outId);
      if (Array.isArray(lines)) savePrepLines(Number(req.params.id), lines);
    })();

    res.json(db.prepare('SELECT * FROM prep_recipes WHERE id = ?').get(req.params.id));
  } catch (error) {
    fail(res, error, 'Failed to update prep recipe');
  }
});

router.delete('/prep-recipes/:id', requireAdmin, (req, res) => {
  try {
    const out = db.prepare('DELETE FROM prep_recipes WHERE id = ?').run(req.params.id);
    if (!out.changes) return res.status(404).json({ error: 'Prep recipe not found' });
    res.json({ success: true });
  } catch (error) {
    fail(res, error, 'Failed to delete prep recipe');
  }
});

/* =============================================================== movements = */

/*
 * POST a batch the kitchen has made.
 *
 * Any signed-in member of staff may record one: it is the person at the mixer
 * who knows a batch happened, and making them fetch a manager is how you end
 * up with a week of production entered from memory on a Friday.
 */
router.post('/batches', (req, res) => {
  const { prep_recipe_id, batches, output_quantity, note } = req.body || {};
  if (!prep_recipe_id) return res.status(400).json({ error: 'prep_recipe_id is required' });
  try {
    const result = db.transaction(() => stock.produceBatch({
      prepRecipeId: Number(prep_recipe_id),
      batches: batches === undefined ? 1 : Number(batches),
      outputQuantity: output_quantity,
      note, who: who(req),
    }))();
    res.status(201).json(result);
  } catch (error) {
    fail(res, error, 'Failed to record batch');
  }
});

// GET recent production.
router.get('/batches', (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    res.json(db.prepare(`
      SELECT b.*, p.name AS recipe_name, p.code AS recipe_code,
             i.name AS output_name, i.unit AS output_unit
        FROM prep_batches b
        LEFT JOIN prep_recipes p ON p.id = b.prep_recipe_id
        LEFT JOIN ingredients  i ON i.id = p.output_ingredient_id
       ORDER BY b.id DESC
       LIMIT ?
    `).all(limit));
  } catch (error) {
    fail(res, error, 'Failed to fetch batches');
  }
});

// POST stock thrown away.
router.post('/waste', (req, res) => {
  const { ingredient_id, quantity, note } = req.body || {};
  if (!ingredient_id) return res.status(400).json({ error: 'ingredient_id is required' });
  try {
    const move = db.transaction(() => stock.recordWaste({
      ingredientId: Number(ingredient_id), quantity, note, who: who(req),
    }))();
    res.status(201).json(move);
  } catch (error) {
    fail(res, error, 'Failed to record waste');
  }
});

/*
 * GET the ledger.
 *
 * The answer to "why does the system think we have 2 kg of cheese": every
 * movement, newest first, with what caused it and who was on the till.
 */
router.get('/moves', (req, res) => {
  try {
    const clauses = [];
    const params = [];
    if (req.query.ingredient_id) { clauses.push('sm.ingredient_id = ?'); params.push(Number(req.query.ingredient_id)); }
    if (req.query.reason)        { clauses.push('sm.reason = ?');        params.push(String(req.query.reason)); }
    if (req.query.from)          { clauses.push('DATE(sm.created_at) >= DATE(?)'); params.push(req.query.from); }
    if (req.query.to)            { clauses.push('DATE(sm.created_at) <= DATE(?)'); params.push(req.query.to); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Number(req.query.limit) || 200, 1000);

    res.json(db.prepare(`
      SELECT sm.*, i.name AS ingredient_name, i.unit
        FROM stock_moves sm
        LEFT JOIN ingredients i ON i.id = sm.ingredient_id
        ${where}
       ORDER BY sm.id DESC
       LIMIT ?
    `).all(...params, limit));
  } catch (error) {
    fail(res, error, 'Failed to fetch stock movements');
  }
});

/*
 * POST a basket to see what it would consume.
 *
 * Nothing is deducted. This is for showing "there is not enough cheese for
 * this order" while it can still be acted on, rather than as a negative
 * number after the customer has left.
 */
router.post('/preview', (req, res) => {
  const { items } = req.body || {};
  if (!Array.isArray(items)) return res.status(400).json({ error: 'items must be a list' });
  try {
    const needs = stock.previewDemand(items);
    res.json({ needs, short: needs.filter(n => n.short_by > 0) });
  } catch (error) {
    fail(res, error, 'Failed to preview stock');
  }
});

/* ======================================================= one ingredient = */
/*
 * These come last on purpose.
 *
 * Express matches routes in the order they are declared, and '/:id' is a
 * single path segment like any other -- so declared earlier it also swallows
 * PUT /recipes, which then silently edited an ingredient called "recipes"
 * and answered 404 instead of saving a recipe. Every fixed path is
 * registered above this line; the wildcard sits below it.
 */

// PUT the details of an ingredient. Never its stock — that is a movement.
router.put('/:id', (req, res) => {
  const { name, unit, low_stock_threshold, cost_per_unit, is_prepared, code } = req.body || {};
  try {
    const row = db.prepare('SELECT * FROM ingredients WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Ingredient not found' });

    db.prepare(`
      UPDATE ingredients
         SET name = ?, unit = ?, low_stock_threshold = ?, cost_per_unit = ?,
             is_prepared = ?, code = ?
       WHERE id = ?
    `).run(
      name !== undefined ? String(name).trim() : row.name,
      unit !== undefined ? String(unit).trim() : row.unit,
      low_stock_threshold !== undefined ? num(low_stock_threshold) || 0 : row.low_stock_threshold,
      cost_per_unit !== undefined ? num(cost_per_unit) || 0 : row.cost_per_unit,
      is_prepared !== undefined ? (is_prepared ? 1 : 0) : (row.is_prepared || 0),
      code !== undefined ? (code && String(code).trim()) || null : row.code,
      req.params.id,
    );
    res.json(db.prepare('SELECT * FROM ingredients WHERE id = ?').get(req.params.id));
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(400).json({ error: 'An ingredient with this name already exists' });
    }
    fail(res, error, 'Failed to update ingredient');
  }
});

/*
 * PUT a stock change.
 *
 * The body shape the old screens send is kept as-is — { action, amount } or
 * { stock } — but it is now an adjustment with a reason rather than an
 * overwrite. Setting a level files the difference as a correction, which is
 * what a physical count actually is.
 */
router.put('/:id/stock', (req, res) => {
  const { action, amount, stock: absolute, reason, note } = req.body || {};
  const mode = action === 'add' || action === 'subtract' ? action
    : absolute !== undefined ? 'set' : null;
  if (!mode) return res.status(400).json({ error: 'Invalid stock update request' });

  try {
    const move = db.transaction(() => stock.adjustStock({
      ingredientId: Number(req.params.id),
      mode,
      amount: mode === 'set' ? absolute : amount,
      reason, note, who: who(req),
    }))();
    res.json({ ...db.prepare('SELECT * FROM ingredients WHERE id = ?').get(req.params.id), move });
  } catch (error) {
    fail(res, error, 'Failed to update stock');
  }
});

// PUT just the low-stock threshold.
router.put('/:id/threshold', (req, res) => {
  const { threshold } = req.body || {};
  if (threshold === undefined) return res.status(400).json({ error: 'Threshold is required' });
  try {
    const row = db.prepare('SELECT * FROM ingredients WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Ingredient not found' });
    db.prepare('UPDATE ingredients SET low_stock_threshold = ? WHERE id = ?')
      .run(num(threshold) || 0, req.params.id);
    res.json(db.prepare('SELECT * FROM ingredients WHERE id = ?').get(req.params.id));
  } catch (error) {
    fail(res, error, 'Failed to update threshold');
  }
});

// DELETE an ingredient, but never one a recipe still depends on: that would
// silently stop the recipe deducting anything at all.
router.delete('/:id', requireAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const used = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM recipe_ingredients      WHERE ingredient_id = ?) AS in_menu,
        (SELECT COUNT(*) FROM prep_recipe_ingredients WHERE ingredient_id = ?) AS in_prep,
        (SELECT COUNT(*) FROM prep_recipes            WHERE output_ingredient_id = ?) AS made_by
    `).get(id, id, id);

    if (used.in_menu || used.in_prep || used.made_by) {
      return res.status(409).json({
        error: 'This ingredient is still used by a recipe. Remove it from the recipes first.',
        used,
      });
    }
    const out = db.prepare('DELETE FROM ingredients WHERE id = ?').run(id);
    if (!out.changes) return res.status(404).json({ error: 'Ingredient not found' });
    res.json({ success: true });
  } catch (error) {
    fail(res, error, 'Failed to delete ingredient');
  }
});

module.exports = router;
