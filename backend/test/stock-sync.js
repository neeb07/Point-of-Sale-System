/**
 * The stock ledger reaches the cloud.
 *
 *   cd backend
 *   node scripts/run-script.js test/stock-sync.js
 *
 * Runs against a throwaway copy of the database and a stand-in cloud on
 * loopback — no Supabase, no network. What it cannot check is the Postgres
 * half: that the cloud stores and reports these rows identically to the till is
 * `cloud/test/verify-against-till.js`, which needs a scratch project.
 *
 * What is worth protecting here:
 *
 *   - The ledger must actually be pushed. A stock level is self-correcting —
 *     a missed send is fixed by the next one — but a movement that never
 *     arrives leaves a permanent hole the dashboard cannot explain. This is
 *     the check that would have caught the ledger simply never being queued.
 *   - A row is marked synced only on a confirmed 200. A refused batch must
 *     stay pending and go again.
 *   - Re-sending must be harmless, and a quiet till must send nothing at all.
 *   - The stock levels must follow the movements in the SAME pass. Four
 *     minutes apart, the dashboard shows a ledger row against a level that
 *     has not moved yet, and the owner reads that as the report being wrong.
 */
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const bcrypt = require('bcryptjs');

let failures = 0;
const ok = (l, c, extra) => {
  if (!c) failures += 1;
  console.log('  ' + (c ? 'PASS' : 'FAIL') + '  ' + l + (!c && extra ? '  -> ' + extra : ''));
};

const ROOT = path.join(__dirname, '..');
const CLOUD_PORT = 4477;
const TILL_PORT = 3399;
const API = `http://127.0.0.1:${TILL_PORT}/api`;

function sourceDb() {
  const names = ['blaze-pos', 'Blaze-POS'];
  for (const n of names) {
    const d = process.platform === 'win32' ? path.join(process.env.APPDATA || '', n)
      : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', n)
      : path.join(os.homedir(), '.config', n);
    const f = path.join(d, 'pos_database.db');
    try { if (fs.existsSync(f)) return f; } catch (e) {}
  }
  return path.join(ROOT, 'pos_database.db');
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blaze-stocksync-'));
fs.copyFileSync(sourceDb(), path.join(dir, 'pos_database.db'));
fs.writeFileSync(path.join(dir, 'cloud-sync.json'), JSON.stringify({
  enabled: true, cloud_url: `http://127.0.0.1:${CLOUD_PORT}`,
  branch_id: 1, branch_name: 'E-18 Branch', api_key: 'test-key',
}, null, 2));

process.env.POS_USER_DATA_PATH = dir;
process.env.PORT = String(TILL_PORT);

/*
 * The stand-in cloud.
 *
 * Records every batch in the order it was asked to take it, which is what lets
 * the "levels followed the movements in the same pass" check below be a real
 * check rather than a hopeful one. `refuse` makes it answer 500, for the
 * nothing-is-marked-synced-on-a-failure case.
 */
const batches = [];
let refuse = false;
const cloud = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url === '/api/ingest/batch') {
      if (refuse) { res.writeHead(500); return res.end('{"error":"no"}'); }
      try {
        // The whole body, not just table and rows: the `complete` flag the
        // till sets with the ingredient list is part of what is under test.
        const parsed = JSON.parse(body);
        batches.push(parsed);
        const rows = parsed.rows || [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, accepted: rows.length }));
      } catch (e) { res.writeHead(400); return res.end('{}'); }
    }
    // Heartbeats, version checks and anything else the till tries: accepted
    // and ignored, so they cannot fail the run.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
});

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
const tableOf = (t) => batches.filter(b => b.table === t);
const rowsOf = (t) => tableOf(t).flatMap(b => b.rows);

(async () => {
 try {
  await new Promise(r => cloud.listen(CLOUD_PORT, '127.0.0.1', r));

  require(path.join(ROOT, 'server'));
  if (!await waitFor(`${API}/health`)) { console.log('till would not start'); process.exit(1); }

  const db = require(path.join(ROOT, 'db', 'database'));
  const push = require(path.join(ROOT, 'sync', 'push'));

  db.prepare("UPDATE shifts SET status='closed', closed_at=datetime('now','localtime') WHERE status='open'").run();
  db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('tax_rate','0'),('delivery_price','0')").run();

  const PIN = '7272';
  const owner = db.prepare("SELECT id FROM staff WHERE role IN ('Owner','Admin') AND active=1 ORDER BY id LIMIT 1").get();
  db.prepare('UPDATE staff SET pin=? WHERE id=?').run(bcrypt.hashSync(PIN, 10), owner.id);
  const A = (await call('POST', '/staff/login', null, { pin: PIN, staff_id: owner.id })).body.token;
  await call('POST', '/shifts/open', A, { opening_cash: 1000 });

  // Drain whatever history the copied database brought with it, so the
  // assertions below describe the one sale this test rings up.
  for (let i = 0; i < 60; i++) {
    const r = await push.syncOnce();
    if (r.skipped !== 'already running') break;
    await new Promise(r2 => setTimeout(r2, 250));
  }
  const backlog = db.prepare("SELECT COUNT(*) n FROM stock_moves WHERE sync_state='pending'").get().n;
  ok('the existing ledger backfills to the cloud', backlog === 0, `${backlog} still pending`);
  console.log(`   backfilled ${rowsOf('stock_moves').length} movements from this till's history`);

  batches.length = 0;

  /* ----------------------------------------------------------- a sale -- */
  console.log('\nA sale sends its movements up');
  const target = db.prepare(`
    SELECT r.id AS recipe_id, m.id AS item_id, m.name, m.price, r.variant_id
      FROM recipes r JOIN menu_items m ON m.id = r.menu_item_id
     WHERE m.active = 1
       AND (SELECT COUNT(*) FROM recipe_ingredients WHERE recipe_id = r.id) > 0
     ORDER BY m.id LIMIT 1
  `).get();
  if (!target) { console.log('no recipes on this database — import them first'); process.exit(1); }

  const recipeLines = db.prepare(
    'SELECT ingredient_id, quantity_required FROM recipe_ingredients WHERE recipe_id = ?'
  ).all(target.recipe_id);
  const price = target.variant_id
    ? db.prepare('SELECT price FROM item_variants WHERE id=?').get(target.variant_id).price
    : target.price;

  const sale = await call('POST', '/orders', A, {
    items: [{ id: target.item_id, variant_id: target.variant_id || null,
              name: target.name, price: price || 100, quantity: 2 }],
    payment_method: 'Cash', order_type: 'Takeaway',
  });
  const orderId = sale.body.id;
  ok('the sale was recorded', !!orderId, JSON.stringify(sale.body).slice(0, 150));

  const res = await push.syncOnce();
  ok('the push reports movements sent', res.ok && res.sent.stock_moves === recipeLines.length,
    JSON.stringify(res.sent));

  const sent = rowsOf('stock_moves');
  ok('one movement per recipe ingredient reached the cloud',
    sent.length === recipeLines.length, `${sent.length} of ${recipeLines.length}`);

  const first = sent[0] || {};
  ok('each row carries the fields the cloud stores',
    sent.length > 0 && sent.every(r =>
      r.id != null && r.ingredient_id != null && r.delta != null &&
      r.balance_after != null && r.reason === 'sale' &&
      r.ref_type === 'order' && r.ref_id === orderId && r.created_at),
    JSON.stringify(first).slice(0, 220));
  ok('and nothing it does not — no sync_state on the wire',
    sent.every(r => r.sync_state === undefined));
  ok('the quantities match the recipe',
    sent.every(r => {
      const line = recipeLines.find(l => l.ingredient_id === r.ingredient_id);
      return line && Math.abs(Math.abs(r.delta) - line.quantity_required * 2) < 0.001;
    }),
    JSON.stringify(sent.map(r => [r.ingredient_id, r.delta])).slice(0, 200));

  ok('the rows are marked synced on the till',
    db.prepare("SELECT COUNT(*) n FROM stock_moves WHERE sync_state='pending'").get().n === 0);
  ok('and the queue is empty', push.status().queue_depth === 0);

  /* -------------------------------------------- levels ride along too -- */
  console.log('\nThe stock levels follow in the same pass');
  const order = batches.map(b => b.table);
  const movesAt = order.lastIndexOf('stock_moves');
  const levelsAt = order.lastIndexOf('ingredients');
  ok('the levels were sent too', levelsAt !== -1, 'batches: ' + order.join(' -> '));
  ok('and after the movements, not four minutes later',
    levelsAt > movesAt, 'batches: ' + order.join(' -> '));
  const ingRows = rowsOf('ingredients');
  ok('the levels carry is_prepared, so prepped items are distinguishable',
    ingRows.length > 0 && ingRows.every(r => r.is_prepared !== undefined));
  ok('a level matches what the ledger said it would be',
    sent.every(m => {
      const level = ingRows.find(r => r.id === m.ingredient_id);
      return level && Math.abs(level.stock - m.balance_after) < 0.001;
    }));

  /* ------------------------------------ what is gone must go up too -- */
  console.log('\nA retired ingredient is declared gone, not left behind');
  /*
   * The till cannot say "this one was deleted" — it just stops sending it. So
   * it marks the push `complete` when the whole list fits in one request, and
   * only then may the cloud remove what is outside it. Without the flag a
   * retired ingredient kept its last stock figure on the dashboard forever,
   * which after the opening reset is the only number on the screen.
   */
  const ingBatch = tableOf('ingredients').slice(-1)[0] || {};
  ok('the push says it is the whole list', ingBatch.complete === true,
    JSON.stringify(Object.keys(ingBatch)));
  ok('and the list really is whole',
    (ingBatch.rows || []).length === db.prepare('SELECT COUNT(*) n FROM ingredients').get().n,
    `${(ingBatch.rows || []).length} sent`);

  // A chunked push must NOT claim completeness: a cloud that pruned on the
  // first chunk of three would delete two thirds of the shop's stock.
  const total = db.prepare('SELECT COUNT(*) n FROM ingredients').get().n;
  ok('a list that fits in one request is the normal case here',
    total <= push.BATCH_SIZE, `${total} ingredients vs batch size ${push.BATCH_SIZE}`);

  /* ------------------------------------------------- nothing to send -- */
  console.log('\nA quiet till sends nothing');
  batches.length = 0;
  const idle = await push.syncOnce();
  ok('an idle pass does not touch the network', idle.idle === true && batches.length === 0,
    JSON.stringify(idle) + ' / ' + batches.length + ' batches');

  /* -------------------------------------------- a refused batch waits -- */
  console.log('\nA refused batch stays pending');
  db.transaction(() => {
    const stock = require(path.join(ROOT, 'lib', 'stock'));
    stock.recordWaste({ ingredientId: recipeLines[0].ingredient_id, quantity: 7,
                        note: 'sync test', who: { id: owner.id, name: 'Test' } });
  })();
  refuse = true;
  const failed = await push.syncOnce();
  ok('the push reports the failure', failed.ok === false, JSON.stringify(failed));
  ok('nothing was marked synced',
    db.prepare("SELECT COUNT(*) n FROM stock_moves WHERE sync_state='pending'").get().n === 1);

  refuse = false;
  batches.length = 0;
  const retried = await push.syncOnce();
  ok('and it goes again on the next pass', retried.ok === true && retried.sent.stock_moves === 1,
    JSON.stringify(retried.sent));
  ok('the waste arrived with its reason and note',
    rowsOf('stock_moves').some(r => r.reason === 'waste' && r.note === 'sync test'));
  ok('the queue drains to empty', push.status().queue_depth === 0);

  /*
   * The recipes, which head office reads but cannot edit.
   *
   * These matter more than their size suggests. They are the only reference
   * table too long to fit one request, so "this is the whole list" cannot be
   * inferred from the rows in hand -- the last chunk carries the ids to keep
   * instead. Get that wrong in either direction and the dashboard either
   * keeps recipes that were deleted or loses nine tenths of the ones that
   * were not.
   */
  console.log('\nThe recipes go up too');
  batches.length = 0;
  const ref = await push.pushReference();
  ok('the reference pass succeeds', ref.ok === true, JSON.stringify(ref));

  const lineBatches = tableOf('recipe_lines');
  const sentLines = rowsOf('recipe_lines');
  const expected = db.prepare(`
    SELECT COUNT(*) c FROM recipe_ingredients ri
      JOIN recipes r ON r.id = ri.recipe_id
      JOIN menu_items m ON m.id = r.menu_item_id AND m.active = 1`).get().c;

  ok('every recipe line reached the cloud', sentLines.length === expected,
    `${sentLines.length} of ${expected}`);
  ok('a line carries the item by NAME, not by the till\'s own id',
    sentLines.every(r => typeof r.item_name === 'string' && r.item_name.length > 0)
    && sentLines.every(r => r.ingredient_id != null),
    JSON.stringify(sentLines[0]));
  ok('and its quantity', sentLines.every(r => Number(r.quantity_required) > 0));

  // Exactly one chunk may claim completeness, and it must carry every id --
  // not just its own hundred.
  const complete = lineBatches.filter(b => b.complete === true);
  ok('exactly one batch claims to be the whole list', complete.length === 1,
    `${complete.length} of ${lineBatches.length} batches`);
  ok('and it carries the ids of every line, not just its own',
    complete.length === 1 && Array.isArray(complete[0].keep)
    && complete[0].keep.length === expected,
    complete.length === 1 ? `keep=${(complete[0].keep || []).length} expected=${expected}` : '');
  ok('the other chunks claim nothing',
    lineBatches.filter(b => b.complete !== true).every(b => b.keep === undefined));

  // Recipes belong to the live menu: a retired item's recipe would collide by
  // name with whatever replaced it.
  const retired = db.prepare(`
    SELECT COUNT(*) c FROM recipe_ingredients ri
      JOIN recipes r ON r.id = ri.recipe_id
      JOIN menu_items m ON m.id = r.menu_item_id AND m.active = 0`).get().c;
  ok('recipes for retired items stay behind', retired === 0 || sentLines.length === expected,
    `${retired} retired line(s) exist and none were sent`);

  console.log(failures === 0 ? '\nAll good.' : `\n${failures} failed.`);
  cloud.close();
  process.exit(failures === 0 ? 0 : 1);
 } catch (e) {
  console.error(e);
  process.exit(1);
 }
})();
