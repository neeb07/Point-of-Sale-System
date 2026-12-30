/**
 * Point a script at the database the app is actually using.
 *
 * REQUIRE THIS FIRST, before ../db/database — it works by setting
 * POS_USER_DATA_PATH, and the database module reads that once, on load.
 *
 * There are two databases on a developer's machine and it is very easy to
 * read the wrong one. The Electron app runs the backend with
 * POS_USER_DATA_PATH set to app.getPath('userData'), so the shop's real
 * trading lives under AppData. A script started by hand has no such variable
 * and falls back to backend/pos_database.db — a stale copy that still holds
 * an old seed. Diagnosing "nothing deducted" against that file produces a
 * confident, completely wrong answer: no recipes, no movements, ingredients
 * nobody has sold in months.
 *
 * So these scripts prefer the app's database and say out loud which one they
 * opened. An explicit POS_USER_DATA_PATH always wins, for pointing at a
 * backup or a copy.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

/** Where Electron keeps userData for this app, per platform. */
function candidates() {
  // app.getName() returns package.json "name" unless a root-level
  // productName overrides it; ours is "blaze-pos". The capitalised form is
  // listed too so a future rename does not quietly break this.
  const names = ['blaze-pos', 'Blaze-POS'];
  return names.map(n => {
    if (process.platform === 'win32') return path.join(process.env.APPDATA || '', n);
    if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', n);
    return path.join(os.homedir(), '.config', n);
  });
}

if (process.env.POS_USER_DATA_PATH) {
  console.log('Database: POS_USER_DATA_PATH is set — ' + process.env.POS_USER_DATA_PATH);
} else {
  // Newest first: if somebody has both, the one being traded on is the one
  // that was written to most recently.
  const found = candidates()
    .map(dir => ({ dir, file: path.join(dir, 'pos_database.db') }))
    .filter(c => { try { return fs.existsSync(c.file); } catch (e) { return false; } })
    .map(c => ({ ...c, at: fs.statSync(c.file).mtimeMs }))
    .sort((a, b) => b.at - a.at);

  if (found.length) {
    process.env.POS_USER_DATA_PATH = found[0].dir;
    console.log('Database: the app\'s own — ' + found[0].dir);
    console.log('          (last written ' + new Date(found[0].at).toLocaleString() + ')');
  } else {
    console.log('Database: no app database found; using the one beside the backend.');
    console.log('          If the shop has traded, this is NOT that data.');
  }
  console.log('          Override with POS_USER_DATA_PATH=<folder>');
}

module.exports = { dataDir: () => process.env.POS_USER_DATA_PATH || path.join(__dirname, '..') };
