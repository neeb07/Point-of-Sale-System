const express = require('express');
const router = express.Router();
const db = require('../db/database');

const { isAdminRole } = require('../middleware/auth');
const { localToday } = require('../db/local-date');
const { dealComponentRows } = require('../lib/deal-contents');

/**
 * Narrow a report to what the caller is entitled to, and to what they asked for.
 *
 * Two filters, both applied here so that every query in this file gets them
 * without twelve chances to forget one:
 *
 * 1. **Who.** An administrator sees the whole shop. A manager sees only the
 *    sales they rang up themselves, so with a manager per branch neither can
 *    read the other's figures — or the shop's combined total. This comes from
 *    the session, never from a query parameter: the client cannot ask to see
 *    somebody else's numbers.
 *
 * 2. **Where.** An administrator may narrow to one branch with `?branch=<id>`.
 *    A manager cannot: they are already restricted to their own sales, and
 *    letting them pass a branch would only ever return their own figures or an
 *    empty report, so the parameter is ignored for them.
 *
 * `alias` is the table reference used by the calling query — most say
 * `FROM orders`, the joined ones alias it to `o`.
 */
function scopeOrders(req, alias = 'orders') {
  const isAdmin = !req.user || isAdminRole(req.user.role);
  if (!isAdmin) {
    return { sql: ` AND ${alias}.cashier_id = ?`, params: [req.user.staffId] };
  }

  const branch = Number(req.query.branch);
  if (!branch) return { sql: '', params: [] };
  return { sql: ` AND ${alias}.branch_id = ?`, params: [branch] };
}

/**
 * The same two filters, for the expenses table.
 *
 * Kept separate from `scopeOrders` because the columns differ — an expense is
 * attributed by `staff_id`, an order by `cashier_id` — and conflating them
 * would silently return every branch's spending on a scoped report.
 */
function scopeExpenses(req, alias = 'expenses') {
  const isAdmin = !req.user || isAdminRole(req.user.role);
  if (!isAdmin) {
    return { sql: ` AND ${alias}.staff_id = ?`, params: [req.user.staffId] };
  }
  const branch = Number(req.query.branch);
  if (!branch) return { sql: '', params: [] };
  return { sql: ` AND ${alias}.branch_id = ?`, params: [branch] };
}

function getDateRange(req) {
  // Local wall-clock, not toISOString's UTC — at UTC+5 that named yesterday
  // for the first five hours of every trading day.
  const today = localToday();
  const from = req.query.from || today;
  const to = req.query.to || today;
  return { from, to };
}

// KPI summary
router.get('/kpi', (req, res) => {
  const { from, to } = getDateRange(req);
  const scope = scopeOrders(req);
  const expScope = scopeExpenses(req);
  try {
    const summary = db.prepare(`
      SELECT
        COUNT(*) as total_orders,
        COALESCE(SUM(total), 0) as total_revenue,
        COALESCE(AVG(total), 0) as avg_order_value,
        COALESCE(SUM(discount), 0) as total_discounts
      FROM orders
      WHERE DATE(created_at) BETWEEN DATE(?) AND DATE(?)
      AND status != 'voided'${scope.sql}
    `).get(from, to, ...scope.params);

    const prevFrom = new Date(from);
    prevFrom.setDate(prevFrom.getDate() - (new Date(to) - new Date(from)) / 86400000 - 1);
    const prevTo = new Date(from);
    prevTo.setDate(prevTo.getDate() - 1);

    const prev = db.prepare(`
      SELECT COALESCE(SUM(total), 0) as total_revenue, COUNT(*) as total_orders
      FROM orders
      WHERE DATE(created_at) BETWEEN DATE(?) AND DATE(?)
      AND status != 'voided'${scope.sql}
    `).get(prevFrom.toISOString().split('T')[0], prevTo.toISOString().split('T')[0], ...scope.params);

    /*
     * Expenses belong on the headline, not in a corner.
     *
     * Takings alone flatter the day: a shop can ring up 40,000 and still be
     * down if 9,000 went out on fuel and supplies. `net_revenue` is what the
     * owner actually keeps, and it is the figure the KPI row leads with.
     *
     * Every expense counts here, not only the ones paid out of the drawer —
     * the drawer flag is about reconciling the till, whereas this is about
     * what the day cost. That distinction is preserved in the split below so
     * the two questions never get confused.
     */
    const expenses = db.prepare(`
      SELECT
        COALESCE(SUM(amount), 0) AS total_expenses,
        COALESCE(SUM(CASE WHEN from_drawer = 1 THEN amount ELSE 0 END), 0) AS drawer_expenses,
        COUNT(*) AS expense_count
      FROM expenses
      WHERE DATE(created_at) BETWEEN DATE(?) AND DATE(?)${expScope.sql}
    `).get(from, to, ...expScope.params);

    const revenueTrend = prev.total_revenue > 0
      ? (((summary.total_revenue - prev.total_revenue) / prev.total_revenue) * 100).toFixed(1)
      : 0;
    const ordersTrend = prev.total_orders > 0
      ? (((summary.total_orders - prev.total_orders) / prev.total_orders) * 100).toFixed(1)
      : 0;

    // Where the food went: dine-in, takeaway or delivery, with what the riders
    // brought in. Orders from before takeaway existed are dine-in.
    const byType = db.prepare(`
      SELECT
        COALESCE(order_type, 'Dine-in') AS order_type,
        COUNT(*) AS orders,
        COALESCE(SUM(total), 0) AS revenue,
        COALESCE(SUM(delivery_charge), 0) AS delivery_charges
      FROM orders
      WHERE DATE(created_at) BETWEEN DATE(?) AND DATE(?)
      AND status != 'voided'${scope.sql}
      GROUP BY COALESCE(order_type, 'Dine-in')
    `).all(from, to, ...scope.params);

    res.json({
      ...summary,
      ...expenses,
      by_type: byType,
      net_revenue: summary.total_revenue - expenses.total_expenses,
      revenue_trend: revenueTrend,
      orders_trend: ordersTrend,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Revenue over time
router.get('/revenue-over-time', (req, res) => {
  const { from, to } = getDateRange(req);
  const groupBy = req.query.groupBy || 'day';
  const scope = scopeOrders(req);
  try {
    let query;
    if (groupBy === 'hour') {
      query = `
        SELECT strftime('%H:00', created_at) as period,
               COALESCE(SUM(total), 0) as revenue,
               COUNT(*) as orders
        FROM orders
        WHERE DATE(created_at) BETWEEN DATE(?) AND DATE(?)
        AND status != 'voided'${scope.sql}
        GROUP BY strftime('%H', created_at)
        ORDER BY strftime('%H', created_at)
      `;
    } else if (groupBy === 'month') {
      query = `
        SELECT strftime('%Y-%m', created_at) as period,
               COALESCE(SUM(total), 0) as revenue,
               COUNT(*) as orders
        FROM orders
        WHERE DATE(created_at) BETWEEN DATE(?) AND DATE(?)
        AND status != 'voided'${scope.sql}
        GROUP BY strftime('%Y-%m', created_at)
        ORDER BY period
      `;
    } else {
      query = `
        SELECT DATE(created_at) as period,
               COALESCE(SUM(total), 0) as revenue,
               COUNT(*) as orders
        FROM orders
        WHERE DATE(created_at) BETWEEN DATE(?) AND DATE(?)
        AND status != 'voided'${scope.sql}
        GROUP BY DATE(created_at)
        ORDER BY DATE(created_at)
      `;
    }
    const data = db.prepare(query).all(from, to, ...scope.params);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Top selling items
router.get('/top-items', (req, res) => {
  const { from, to } = getDateRange(req);
  const scope = scopeOrders(req, 'o');
  try {
    // Every sold line in range — direct items and deal lines alike. Deals are
    // exploded into their contents below so a burger sold inside a deal counts
    // toward that burger, which is what the owner asked for. The money is left
    // on the line that actually carried it: a deal's price stays on the deal's
    // own row, and its contents contribute *quantity only*, never a slice of
    // invented revenue. So an item sold only inside deals shows a sold count
    // with no revenue of its own, which is the honest figure.
    const rows = db.prepare(`
      SELECT oi.name, oi.price, oi.quantity, oi.order_id, oi.is_deal, oi.menu_item_id
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      WHERE DATE(o.created_at) BETWEEN DATE(?) AND DATE(?)
      AND o.status != 'voided'${scope.sql}
    `).all(from, to, ...scope.params);

    const agg = new Map(); // name -> { name, total_qty, total_revenue, orders:Set }
    const bump = (name, qty, revenue, orderId) => {
      let e = agg.get(name);
      if (!e) { e = { name, total_qty: 0, total_revenue: 0, orders: new Set() }; agg.set(name, e); }
      e.total_qty += qty;
      e.total_revenue += revenue;
      e.orders.add(orderId);
    };

    for (const r of rows) {
      const qty = Number(r.quantity) || 0;
      // The line as sold: the deal keeps its own row and all of its money.
      bump(r.name, qty, (Number(r.price) || 0) * qty, r.order_id);
      // ...and a deal's contents add their quantity to the matching items.
      if (r.is_deal === 1) {
        for (const c of dealComponentRows(r.menu_item_id, r.name)) {
          bump(c.name, (Number(c.quantity) || 0) * qty, 0, r.order_id);
        }
      }
    }

    const ranked = [...agg.values()]
      .map(e => ({ name: e.name, total_qty: e.total_qty, total_revenue: e.total_revenue, order_count: e.orders.size }))
      // Tie-broken deliberately. Ordering by total_qty alone means items that
      // sold the same number of units come back in whatever order the engine
      // happens to produce, so the tenth row — and therefore every percentage,
      // which is computed against the ten — could change between runs for no
      // reason at all.
      .sort((a, b) =>
        b.total_qty - a.total_qty ||
        b.total_revenue - a.total_revenue ||
        a.name.localeCompare(b.name))
      .slice(0, 10);

    const totalRevenue = ranked.reduce((s, i) => s + i.total_revenue, 0);
    const result = ranked.map(i => ({
      ...i,
      percentage: totalRevenue > 0 ? ((i.total_revenue / totalRevenue) * 100).toFixed(1) : 0
    }));

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Sales by category
router.get('/by-category', (req, res) => {
  const { from, to } = getDateRange(req);
  const scope = scopeOrders(req, 'o');
  try {
    // A deal records the *deal's* id in order_items.menu_item_id, which shares
    // an id space with menu_items. A plain JOIN therefore matched a deal to an
    // unrelated menu item and filed its revenue under that item's category.
    // Deals are now grouped under their own bucket, and the join is a LEFT
    // JOIN so an item deleted from the menu after the sale still appears
    // rather than dropping out of the report entirely.
    // Two sources, summed by category:
    //   1. Every sold line — a deal's price lands in the 'Deals' bucket, a
    //      plain item's in its own category.
    //   2. Each deal's contents — their quantity is added to their real
    //      category, with no revenue, since the deal's money is already
    //      counted once under 'Deals'. A deal's pizza contents stay in the
    //      pizza category whatever flavour was picked, so this needs no
    //      flavour parsing — the item's category is enough.
    const data = db.prepare(`
      SELECT category, SUM(total_qty) AS total_qty, SUM(total_revenue) AS total_revenue FROM (
        SELECT
          CASE
            WHEN oi.is_deal = 1 THEN 'Deals'
            ELSE COALESCE(m.category, 'Uncategorized')
          END AS category,
          oi.quantity AS total_qty,
          oi.price * oi.quantity AS total_revenue
        FROM order_items oi
        JOIN orders o ON oi.order_id = o.id
        LEFT JOIN menu_items m ON oi.menu_item_id = m.id AND oi.is_deal = 0
        WHERE DATE(o.created_at) BETWEEN DATE(?) AND DATE(?)
        AND o.status != 'voided'${scope.sql}

        UNION ALL

        SELECT
          COALESCE(cm.category, 'Uncategorized') AS category,
          oi.quantity * di.quantity AS total_qty,
          0 AS total_revenue
        FROM order_items oi
        JOIN orders o ON oi.order_id = o.id
        JOIN deal_items di ON di.deal_id = oi.menu_item_id
        JOIN menu_items cm ON cm.id = di.menu_item_id
        WHERE oi.is_deal = 1
        AND DATE(o.created_at) BETWEEN DATE(?) AND DATE(?)
        AND o.status != 'voided'${scope.sql}
      )
      GROUP BY category
      ORDER BY total_revenue DESC
    `).all(from, to, ...scope.params, from, to, ...scope.params);

    const totalRevenue = data.reduce((s, i) => s + i.total_revenue, 0);
    const result = data.map(i => ({
      ...i,
      percentage: totalRevenue > 0 ? ((i.total_revenue / totalRevenue) * 100).toFixed(1) : 0
    }));

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Hourly heatmap — last 7 days by default
router.get('/hourly-heatmap', (req, res) => {
  const scope = scopeOrders(req);
  try {
    const data = db.prepare(`
      SELECT
        CASE strftime('%w', created_at)
          WHEN '0' THEN 'Sun'
          WHEN '1' THEN 'Mon'
          WHEN '2' THEN 'Tue'
          WHEN '3' THEN 'Wed'
          WHEN '4' THEN 'Thu'
          WHEN '5' THEN 'Fri'
          WHEN '6' THEN 'Sat'
        END as day,
        strftime('%w', created_at) as day_num,
        CAST(strftime('%H', created_at) AS INTEGER) as hour,
        COUNT(*) as orders,
        COALESCE(SUM(total), 0) as revenue
      FROM orders
      WHERE DATE(created_at) >= DATE('now', '-30 days')
      AND status != 'voided'${scope.sql}
      GROUP BY day_num, hour
      ORDER BY day_num, hour
    `).all(...scope.params);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cashier performance
router.get('/cashier-performance', (req, res) => {
  const { from, to } = getDateRange(req);
  const scope = scopeOrders(req, 'o');
  try {
    const data = db.prepare(`
      SELECT
        o.cashier_id,
        o.cashier_name,
        COUNT(*) as total_orders,
        COALESCE(SUM(o.total), 0) as total_revenue,
        COALESCE(AVG(o.total), 0) as avg_order_value,
        COALESCE(SUM(o.discount), 0) as total_discounts
      FROM orders o
      WHERE DATE(o.created_at) BETWEEN DATE(?) AND DATE(?)
      AND o.status != 'voided'${scope.sql}
      GROUP BY o.cashier_id, o.cashier_name
      ORDER BY total_revenue DESC
    `).all(from, to, ...scope.params);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Detailed report — one row per order. Backs the Reports table and the
 * "Detailed" CSV export.
 *
 * Previously this returned `o.*` plus `items_summary`, but both the table and
 * the exporter read `row.subtotal` and `row.items`. Neither existed:
 * `subtotal` is not a column on `orders` (only total/discount/delivery_charge
 * are), and the concatenated item list was named `items_summary`. The result
 * was `undefined.toLocaleString()` — a hard render crash on the Detailed tab —
 * and `undefined.replace()` in the exporter, so the CSV never downloaded.
 *
 * `subtotal` is now derived from the order's own line items, which is the
 * authoritative figure: total = subtotal - discount + delivery_charge.
 *
 * Voided orders are excluded by default so these rows reconcile with the KPI
 * cards and every other report; pass include_voided=1 to audit them.
 */
router.get('/detailed', (req, res) => {
  const { from, to } = getDateRange(req);
  const includeVoided = req.query.include_voided === '1' || req.query.include_voided === 'true';
  const scope = scopeOrders(req, 'o');

  try {
    const orders = db.prepare(`
      SELECT
        o.id,
        o.created_at,
        o.cashier_id,
        o.cashier_name,
        o.order_type,
        o.table_number,
        o.payment_method,
        o.status,
        o.discount,
        o.tax_rate,
        o.tax_amount,
        o.is_employee,
        o.employee_discount,
        o.employee_discount_rate,
        o.voided_by,
        o.customer_name,
        o.customer_phone,
        o.customer_address,
        o.delivery_charge,
        o.total,
        br.name AS branch_name,
        COALESCE(SUM(oi.price * oi.quantity), 0) AS subtotal,
        COALESCE(SUM(oi.quantity), 0)            AS total_qty,
        COUNT(oi.id)                             AS line_count,
        GROUP_CONCAT(oi.name || ' x' || oi.quantity, ', ') AS items
      FROM orders o
      LEFT JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN branches br ON br.id = o.branch_id
      WHERE DATE(o.created_at) BETWEEN DATE(?) AND DATE(?)
        ${includeVoided ? '' : "AND o.status != 'voided'"}${scope.sql}
      GROUP BY o.id
      ORDER BY o.created_at ASC
    `).all(from, to, ...scope.params);

    // GROUP_CONCAT returns NULL for an order with no line items.
    res.json(orders.map(o => ({ ...o, items: o.items || '' })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Line-item report — one row per item sold, rather than per order.
 *
 * This is what makes an item-level CSV possible: which dish sold, when, at
 * what unit price, on whose till. Category is resolved through menu_items and
 * falls back to 'Deal / Removed Item' when the id does not resolve, which is
 * the case for deals (they record the deal's id, not a menu item's) and for
 * items deleted from the menu after the sale.
 *
 * A deal is followed by its contents, one nested "↳" row each, so the burger
 * inside a deal appears in the item list. Those rows carry quantity but no
 * money — the deal's own row above them already holds the price — so the
 * column totals still add up to the real takings.
 */
router.get('/line-items', (req, res) => {
  const { from, to } = getDateRange(req);
  const includeVoided = req.query.include_voided === '1' || req.query.include_voided === 'true';
  const scope = scopeOrders(req, 'o');

  try {
    const rows = db.prepare(`
      SELECT
        o.id            AS order_id,
        o.created_at,
        o.cashier_name,
        o.order_type,
        o.table_number,
        o.payment_method,
        o.status,
        br.name         AS branch_name,
        oi.name         AS item_name,
        oi.is_deal,
        oi.menu_item_id,
        CASE
          WHEN oi.is_deal = 1 THEN 'Deals'
          ELSE COALESCE(m.category, 'Removed Item')
        END AS category,
        oi.quantity,
        oi.price        AS unit_price,
        (oi.price * oi.quantity) AS line_total
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      LEFT JOIN menu_items m ON oi.menu_item_id = m.id AND oi.is_deal = 0
      LEFT JOIN branches br ON br.id = o.branch_id
      WHERE DATE(o.created_at) BETWEEN DATE(?) AND DATE(?)
        ${includeVoided ? '' : "AND o.status != 'voided'"}${scope.sql}
      ORDER BY o.created_at ASC, oi.id ASC
    `).all(from, to, ...scope.params);

    const out = [];
    for (const r of rows) {
      const { is_deal, menu_item_id, ...row } = r;
      out.push(row);
      if (is_deal === 1) {
        for (const c of dealComponentRows(menu_item_id, r.item_name)) {
          out.push({
            order_id: r.order_id,
            created_at: r.created_at,
            cashier_name: r.cashier_name,
            order_type: r.order_type,
            table_number: r.table_number,
            payment_method: r.payment_method,
            status: r.status,
            branch_name: r.branch_name,
            item_name: `↳ ${c.name}`,
            category: c.category,
            quantity: (Number(c.quantity) || 0) * (Number(r.quantity) || 0),
            unit_price: 0,
            line_total: 0,
          });
        }
      }
    }

    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Daily summary
router.get('/daily', (req, res) => {
  const { from, to } = getDateRange(req);
  const scope = scopeOrders(req);
  const expScope = scopeExpenses(req);
  try {
    /*
     * The day-by-day summary, with what was spent set against what was taken.
     *
     * The list of days is a UNION of both tables rather than just the sales
     * table. A day the shop was shut but still paid a supplier has expenses
     * and no orders; driving the report off orders alone would drop that day
     * entirely and quietly overstate the period's net.
     */
    const data = db.prepare(`
      WITH days AS (
        SELECT DISTINCT DATE(created_at) AS date FROM orders
         WHERE DATE(created_at) BETWEEN DATE(?) AND DATE(?)
           AND status != 'voided'${scope.sql}
        UNION
        SELECT DISTINCT DATE(created_at) AS date FROM expenses
         WHERE DATE(created_at) BETWEEN DATE(?) AND DATE(?)${expScope.sql}
      )
      SELECT
        d.date,
        COALESCE(o.total_orders, 0)     AS total_orders,
        COALESCE(o.total_revenue, 0)    AS total_revenue,
        COALESCE(o.total_discounts, 0)  AS total_discounts,
        COALESCE(o.avg_order_value, 0)  AS avg_order_value,
        COALESCE(x.total_expenses, 0)   AS total_expenses,
        COALESCE(x.drawer_expenses, 0)  AS drawer_expenses,
        COALESCE(o.total_revenue, 0) - COALESCE(x.total_expenses, 0) AS net_revenue
      FROM days d
      LEFT JOIN (
        SELECT DATE(created_at) AS date,
               COUNT(*) AS total_orders,
               SUM(total) AS total_revenue,
               SUM(discount) AS total_discounts,
               AVG(total) AS avg_order_value
          FROM orders
         WHERE status != 'voided'${scope.sql}
         GROUP BY DATE(created_at)
      ) o ON o.date = d.date
      LEFT JOIN (
        SELECT DATE(created_at) AS date,
               SUM(amount) AS total_expenses,
               SUM(CASE WHEN from_drawer = 1 THEN amount ELSE 0 END) AS drawer_expenses
          FROM expenses
         WHERE 1 = 1${expScope.sql}
         GROUP BY DATE(created_at)
      ) x ON x.date = d.date
      ORDER BY d.date DESC
    `).all(
      from, to, ...scope.params,
      from, to, ...expScope.params,
      ...scope.params,
      ...expScope.params
    );
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Expenses grouped by what the money went on.
 *
 * The mirror image of Sales by Category: that answers where the money came
 * from, this answers where it went. Together they are the whole day.
 */
router.get('/expenses-by-category', (req, res) => {
  const { from, to } = getDateRange(req);
  const scope = scopeExpenses(req);
  try {
    res.json(db.prepare(`
      SELECT
        category,
        COUNT(*) AS entries,
        COALESCE(SUM(amount), 0) AS total,
        COALESCE(SUM(CASE WHEN from_drawer = 1 THEN amount ELSE 0 END), 0) AS from_drawer_total
      FROM expenses
      WHERE DATE(created_at) BETWEEN DATE(?) AND DATE(?)${scope.sql}
      GROUP BY category
      ORDER BY total DESC
    `).all(from, to, ...scope.params));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Every expense in the period, line by line.
 *
 * Feeds both the on-screen table and the CSV/Excel export, so the owner can
 * account for each payout individually — who recorded it, what for, whether it
 * came out of the till, and which branch it belongs to.
 */
router.get('/expenses-detail', (req, res) => {
  const { from, to } = getDateRange(req);
  const scope = scopeExpenses(req, 'e');
  try {
    res.json(db.prepare(`
      SELECT
        e.id,
        e.created_at,
        e.category,
        e.description,
        e.amount,
        e.from_drawer,
        e.staff_name,
        e.shift_id,
        b.name AS branch_name
      FROM expenses e
      LEFT JOIN branches b ON b.id = e.branch_id
      WHERE DATE(e.created_at) BETWEEN DATE(?) AND DATE(?)${scope.sql}
      ORDER BY e.created_at DESC, e.id DESC
    `).all(from, to, ...scope.params));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
