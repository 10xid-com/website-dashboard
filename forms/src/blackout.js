// Blackout periods: dates a site takes no bookings for (sites.js, `blackouts`).
// A booking is refused if any day of the stay, check-in to check-out with
// both days counted, falls inside one. The site's booking form blocks the same
// dates in its calendar; this is the check that cannot be got around.

const CHECK_IN = /^check ?in date$/i;
const CHECK_OUT = /^check ?out date$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const value = (fields, re) => {
  const f = fields.find((x) => re.test(x.label));
  const v = f ? String(f.value).trim() : '';
  return DAY.test(v) ? v : '';
};

// The blackout this booking falls in, or null. Dates are YYYY-MM-DD, so they
// compare as text. A booking with only one date is checked on that date.
export function blackoutFor(blackouts, fields) {
  if (!blackouts || !blackouts.length) return null;
  const a = value(fields, CHECK_IN);
  const b = value(fields, CHECK_OUT) || a;
  const start = a || b;
  if (!start) return null;
  const [from, to] = start <= b ? [start, b] : [b, start];
  return blackouts.find((p) => from <= p.to && to >= p.from) || null;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const longDate = (d) => {
  const [y, m, day] = d.split('-').map(Number);
  return `${MONTHS[m - 1]} ${day}, ${y}`;
};

export const blackoutMessage = (p) =>
  `We are not taking bookings from ${longDate(p.from)} to ${longDate(p.to)}. Please choose dates outside that period.`;
