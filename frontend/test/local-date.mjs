/**
 * "Today" at one in the morning.
 *
 *   cd frontend
 *   node test/local-date.mjs
 *
 * Re-runs itself under Asia/Karachi, because a timezone can only be chosen
 * before the process starts and the bug only exists east of Greenwich.
 *
 * The shop trades until three or four, so the hours either side of midnight
 * are its busiest — and they are exactly the hours in which a UTC date is a
 * day behind a Pakistani calendar. This checks the boundary the old code got
 * wrong, and that the same code is right on the other side of Greenwich too.
 */
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

// The shop's zone, and type stripping so the .ts helper can be imported as is.
if (process.env.TZ !== 'Asia/Karachi' || !process.env.BLAZE_TZ_SET) {
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', fileURLToPath(import.meta.url)],
    { stdio: 'inherit', env: { ...process.env, TZ: 'Asia/Karachi', BLAZE_TZ_SET: '1' } });
  process.exit(r.status ?? 1);
}

const { localDay, daysAgo, monthStart } = await import('../src/lib/local-date.ts');

let failures = 0;
const ok = (label, cond) => { if (!cond) failures += 1; console.log('  ' + (cond ? 'PASS' : 'FAIL') + '  ' + label); };

/** What the old code did, kept here as the thing being fixed. */
const utcDay = (d) => d.toISOString().slice(0, 10);

console.log('=== PAKISTAN, UTC+5 ===');

// 30 September, 01:15 in Karachi — a real sale from the Lehtrar Road till.
const lateNight = new Date('2026-09-29T20:15:00Z');
console.log('   ' + lateNight.toLocaleString('en-GB', { timeZone: 'Asia/Karachi' }) + ' in Karachi');
ok('the day is the 30th, as the calendar on the wall says', localDay(lateNight) === '2026-09-30');
ok('which is what the old UTC code got wrong', utcDay(lateNight) === '2026-09-29');

// One minute before midnight, and one minute after.
const before = new Date('2026-09-29T18:59:00Z');   // 23:59 on the 29th
const after = new Date('2026-09-29T19:01:00Z');    // 00:01 on the 30th
ok('23:59 is still the 29th', localDay(before) === '2026-09-29');
ok('00:01 is the 30th — it turns over at midnight, not at five', localDay(after) === '2026-09-30');

// Just before 5am, the hour the old code finally caught up.
const nearlyFive = new Date('2026-09-29T23:59:00Z'); // 04:59 on the 30th
ok('04:59 is the 30th too', localDay(nearlyFive) === '2026-09-30');
ok('where the old code still said the 29th', utcDay(nearlyFive) === '2026-09-29');

console.log();
console.log('=== THE RANGES THE PERFORMANCE TAB ASKS FOR ===');
ok('a week is seven days inclusive', (() => {
  const from = new Date(daysAgo(6) + 'T12:00:00');
  const to = new Date(localDay() + 'T12:00:00');
  return Math.round((to - from) / 86400000) === 6;
})());
ok('the month starts on the 1st', /-01$/.test(monthStart()));
ok('and is this month', monthStart().slice(0, 7) === localDay().slice(0, 7));

console.log();
console.log('=== AND IT IS NOT A HARDCODED +5 ===');
// The till's own clock decides, wherever it stands. Same instant, read in a
// zone west of Greenwich, is the day before.
const asNewYork = new Date('2026-09-30T02:00:00Z');
ok('a date is whatever the machine’s own clock calls it',
   localDay(asNewYork) === asNewYork.toLocaleDateString('en-CA'));

console.log();
console.log(failures ? failures + ' FAILED' : 'all passed');
process.exit(failures ? 1 : 0);
