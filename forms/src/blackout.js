// Blackout periods: dates a site takes no bookings for. They are kept in the
// site_blackouts table and set by staff in the site's bookings admin.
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

// The site's blackout periods that have not ended, earliest first:
// [{ id, from, to, note }]. `note` is an optional line for customers that the
// booking form shows under the notice. An empty list if the database cannot be read.
export async function blackoutsOf(db, key) {
  if (!db) return [];
  try {
    const today = new Date().toISOString().slice(0, 10);
    const { results } = await db.prepare(
      'SELECT id, from_date, to_date, note FROM site_blackouts WHERE site = ? AND to_date >= ? ORDER BY from_date, id',
    ).bind(key, today).all();
    return results.map((r) => ({ id: r.id, from: r.from_date, to: r.to_date, note: r.note || '' }));
  } catch (err) {
    console.error('forms: could not read blackouts', err);
    return [];
  }
}

const isDay = (v) => {
  if (!DAY.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

// A period as staff typed it → { from, to, note } or { error }.
export function readPeriod(body) {
  const from = String((body && body.from) || '').trim();
  const to = String((body && body.to) || '').trim() || from;
  if (!isDay(from) || !isDay(to)) return { error: 'Enter the dates as 2027-01-10.' };
  if (to < from) return { error: 'The last day is before the first day.' };
  const note = String((body && body.note) || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return { from, to, note };
}
