// "Fetch all" (the sync job): which periods to fetch for one account, from
// the periods already fetched (the files in transactions/<c>/<account>/).
// The PHP side computes missing() for GET /api/bank/fetches
// (bankFetchMissing() in src/common/bank.php): keep the two in step.
//
// Plan:
//   1. history not complete (nothing fetched from HISTORY_FROM) ->
//      [HISTORY_FROM, the day before the earliest fetched day] (or today)
//   2. each gap between the fetched periods, and after the last one
//   3. always the settle window [min(today, end of coverage) - SETTLE_DAYS,
//      today]: reservations and pending rows settle or vanish, so the recent
//      past is fetched again every time, and after a long pause also the
//      SETTLE_DAYS before the last covered day (where the old reservations are)
// merged, then cut into chunks: at each 1 January and at the settle window's
// start, so no fetch spans more than a calendar year (bank page limits;
// keepalive runs between chunks). Chunks newest first: the settle window
// comes first, then the rest newest -> oldest.
// Dates are YYYY-MM-DD (UTC days; the bank's dates are Oslo days, so between
// 00:00 and 01:00/02:00 Oslo time "today" is yesterday there: the next sync
// gets those rows).
export const HISTORY_FROM = '2000-01-01';
export const SETTLE_DAYS = 30;

export type Period = { from: string; to: string };

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().substring(0, 10);
}

function validDay(s: unknown): s is string {
  return typeof s === 'string' && DAY_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && addDays(s, 0) === s;
}

// Periods -> merged periods, oldest first: overlapping and back-to-back
// ones join; bad or reversed ones are skipped.
export function mergePeriods(periods: Period[]): Period[] {
  const ps = periods
    .filter((p) => p && validDay(p.from) && validDay(p.to) && p.from <= p.to)
    .map((p) => ({ from: p.from, to: p.to }))
    .sort((a, b) => a.from.localeCompare(b.from));
  const out: Period[] = [];
  for (const p of ps) {
    const last = out.at(-1);
    if (last && p.from <= addDays(last.to, 1)) {
      if (p.to > last.to) last.to = p.to;
    } else {
      out.push(p);
    }
  }
  return out;
}

// What is missing: history before the first fetched day, the gaps between
// fetched periods and after the last one, up to today. Oldest first.
export function gaps(fetched: Period[], today: string): Period[] {
  const cov = mergePeriods(fetched).filter((p) => p.from <= today);
  if (cov.length === 0) return [{ from: HISTORY_FROM, to: today }];
  const out: Period[] = [];
  if (cov[0].from > HISTORY_FROM) out.push({ from: HISTORY_FROM, to: addDays(cov[0].from, -1) });
  for (let i = 0; i + 1 < cov.length; i++) out.push({ from: addDays(cov[i].to, 1), to: addDays(cov[i + 1].from, -1) });
  const end = cov.at(-1)!.to;
  if (end < today) out.push({ from: addDays(end, 1), to: today });
  return out;
}

// The first day of the settle window: SETTLE_DAYS before today, or before
// the last covered day when that is earlier (a long pause between syncs).
export function settleFrom(fetched: Period[], today: string): string {
  const cov = mergePeriods(fetched).filter((p) => p.from <= today);
  const end = cov.length > 0 && cov.at(-1)!.to < today ? cov.at(-1)!.to : today;
  return addDays(end, -SETTLE_DAYS);
}

// Cuts periods at each 1 January and at the given days (a chunk starts there).
export function chunk(periods: Period[], cuts: string[] = []): Period[] {
  const out: Period[] = [];
  for (const p of periods) {
    let from = p.from;
    while (from <= p.to) {
      let next = `${Number(from.substring(0, 4)) + 1}-01-01`;
      for (const c of cuts) if (c > from && c < next) next = c;
      const to = addDays(next, -1) < p.to ? addDays(next, -1) : p.to;
      out.push({ from, to });
      from = addDays(to, 1);
    }
  }
  return out;
}

// The periods a sync fetches for one account, newest first.
export function syncPlan(fetched: Period[], today: string): Period[] {
  const start = settleFrom(fetched, today);
  const merged = mergePeriods([...gaps(fetched, today), { from: start, to: today }]);
  return chunk(merged, [start]).sort((a, b) => b.from.localeCompare(a.from));
}

// The gaps without the last SETTLE_DAYS days (refetched anyway): what is
// really missing. Used for the fetch status (GET /api/bank/fetches). Not
// the plan's longer settle window after a pause: the tail gap after the
// last covered day is missing however the plan fetches it.
export function missing(fetched: Period[], today: string): Period[] {
  const settleFrom = addDays(today, -SETTLE_DAYS);
  return gaps(fetched, today)
    .filter((p) => p.from < settleFrom)
    .map((p) => ({ from: p.from, to: p.to < settleFrom ? p.to : addDays(settleFrom, -1) }));
}
