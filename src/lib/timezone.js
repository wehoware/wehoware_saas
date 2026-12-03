// Business-timezone utilities.
//
// The dashboard is a monitoring tool for physical shops — "Today" must mean
// the SHOP's today, not the viewer's. Staff in India and Canada looking at
// the same dashboard must see identical numbers, so all date-range math and
// display formatting is anchored to the business timezone (the ShopMonkey
// shop timezone) regardless of browser locale.

export const BUSINESS_TZ = "America/Toronto";

function partsInTz(date, tz) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = {};
  for (const p of dtf.formatToParts(date)) parts[p.type] = p.value;
  return parts;
}

function tzOffsetMs(date, tz) {
  const p = partsInTz(date, tz);
  const wallAsUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return wallAsUtc - date.getTime();
}

// UTC instant of 00:00 on wall-clock date y/m/d (month 1-12) in tz.
// Two refinement passes keep it correct across DST transitions.
export function wallMidnightToUtc(y, m, d, tz) {
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  let t = new Date(guess - tzOffsetMs(new Date(guess), tz));
  t = new Date(guess - tzOffsetMs(t, tz));
  return t;
}

// UTC instant of start-of-day in tz for the tz-calendar-day containing `instant`.
export function startOfDayInTz(instant, tz) {
  const p = partsInTz(instant, tz);
  return wallMidnightToUtc(+p.year, +p.month, +p.day, tz);
}

// Inclusive range [start, end] covering the wall-clock dates ymdFrom..ymdTo
// ("yyyy-mm-dd" strings) as calendar days in tz.
export function dateInputRangeInTz(ymdFrom, ymdTo, tz) {
  const [y1, m1, d1] = ymdFrom.split("-").map(Number);
  const [y2, m2, d2] = ymdTo.split("-").map(Number);
  const start = wallMidnightToUtc(y1, m1, d1, tz);
  const endWall = new Date(Date.UTC(y2, m2 - 1, d2 + 1));
  const end = new Date(wallMidnightToUtc(endWall.getUTCFullYear(), endWall.getUTCMonth() + 1, endWall.getUTCDate(), tz).getTime() - 1);
  return { start, end };
}

// "yyyy-mm-dd" calendar-day key of an instant in tz — for consistent day bucketing.
export function dayKeyInTz(instant, tz) {
  const p = partsInTz(instant, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

// UTC instant of 00:00 (shop wall time) on the calendar day `n` days before
// the tz-day containing `instant` — DST-safe because the subtraction happens
// in wall-date space, not milliseconds.
export function startOfDayMinusDaysInTz(instant, n, tz) {
  const p = partsInTz(instant, tz);
  const wall = new Date(Date.UTC(+p.year, +p.month - 1, +p.day - n, 0, 0, 0));
  return wallMidnightToUtc(wall.getUTCFullYear(), wall.getUTCMonth() + 1, wall.getUTCDate(), tz);
}
