/**
 * Dates as the shop reads them: the calendar on the wall, not UTC.
 *
 * `new Date().toISOString().slice(0, 10)` is the wrong answer to "what is
 * today" everywhere east of Greenwich. In Pakistan it names *yesterday* from
 * midnight until 5am — and this shop's busiest hours are 11pm to 3am, so a
 * screen asking for "today's" figures after midnight was showing the day
 * before for the whole of the late shift. Sales appeared not to reset at
 * midnight; they had, and the screen was asking the wrong question.
 *
 * The till's own clock decides. That is the same clock that stamps every
 * order (SQLite's datetime('now','localtime')), so a figure and the sales
 * behind it can never disagree — which is why this does not convert to a
 * fixed zone. The dashboard warns if that clock is out of step.
 */

/** A date as YYYY-MM-DD in local time. en-CA is the locale that formats that way. */
export function localDay(date: Date = new Date()): string {
  return date.toLocaleDateString('en-CA');
}

/** Local YYYY-MM-DD, n days ago. */
export function daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return localDay(d);
}

/** Local YYYY-MM-DD for the first of the current month. */
export function monthStart(): string {
  const now = new Date();
  return localDay(new Date(now.getFullYear(), now.getMonth(), 1));
}
