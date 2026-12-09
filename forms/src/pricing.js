// Price rules for forms that work out a price, so that a booking edited in a
// site's admin gets the price the form itself would have shown. Keyed by site,
// then by the form's name as eForm gives it (client.js, eformName).
//
// Each rule copies the form's own formulas from the old WordPress site:
//   days      'inclusive' counts both the check-in and the check-out day
//             (eForm: O1-O0 + 1); 'between' counts the nights (O1-O0)
//   rates     the daily rate for each answer to the parking-type question,
//             or `default` where the form has no such question
//   discount  the percentage taken off the cost, only on stays of more
//             than `over` days (counted as `days` says). eForm shows the
//             discount line only then; on a shorter stay the total is the cost.
//             The discount is rounded to the cent before it is taken off, as
//             eForm does: 7 days at $14.25 is 99.75 - 29.93 = 69.82.
//   labels    the titles the form shows its three results under, per answer
//
// A form with no rule here is never repriced: its answers are saved as edited.

const PLAIN = { cost: 'Total Cost', discount: '30% Discount', total: 'Total' };

export const PRICING = {
  aerospot: {
    // Home page and /booking/ (eForm form 13).
    'Calculate Self Parking Form': {
      days: 'inclusive',
      type: 'What type of parking you looking to book?',
      rates: { 'Self Parking': 14.25, 'Valet Parking': 16.25 },
      discount: 30,
      over: 5,
      labels: {
        'Self Parking': PLAIN,
        'Valet Parking': { cost: 'Total Cost - Valet', discount: '30% Discount - Valet', total: 'Total - Valet' },
      },
    },
    // /self-parking/ (form 15) and /valet-booking/ (form 16).
    'Calculate Self Parking': { days: 'between', rates: { default: 20.0 }, discount: 30, over: 3, labels: { default: PLAIN } },
    'Calculate Valet Parking': { days: 'between', rates: { default: 11.25 }, discount: 30, over: 3, labels: { default: PLAIN } },
  },
};

const CHECK_IN = /^check ?in date$/i;
const CHECK_OUT = /^check ?out date$/i;

const day = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const d = new Date(t);
  return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? t / 86400000 : null;
};

const money = (cents) => (cents / 100).toFixed(2);

// The answers that decide the price: { checkIn, checkOut, type }.
export function priceInputs(rule, fields) {
  const find = (re) => (fields.find((f) => re.test(f.label)) || {}).value || '';
  return {
    checkIn: find(CHECK_IN),
    checkOut: find(CHECK_OUT),
    type: rule && rule.type ? find(new RegExp(`^${rule.type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')) : '',
  };
}

// The price for these answers → { days, cost, discount (null when none),
// total, labels } or
// { error } when the answers cannot be priced.
export function quote(rule, fields) {
  const { checkIn, checkOut, type } = priceInputs(rule, fields);
  const a = day(checkIn);
  const b = day(checkOut);
  if (a == null || b == null) return { error: 'The check-in and check-out dates must be dates, like 2027-01-10.' };
  const key = rule.type ? type : 'default';
  const rate = rule.rates[key];
  if (rate == null) return { error: `"${type || '(blank)'}" is not a parking type this form prices.` };
  const days = b - a + (rule.days === 'inclusive' ? 1 : 0);
  if (days < (rule.days === 'inclusive' ? 1 : 0) || b < a) return { error: 'The check-out date is before the check-in date.' };
  const cost = Math.round(days * rate * 100);
  const discount = days > rule.over ? Math.round((cost * rule.discount) / 100) : null;
  return {
    days, cost: money(cost), discount: discount == null ? null : money(discount),
    total: money(cost - (discount || 0)), labels: rule.labels[key],
  };
}

// Every result label the rule can write, for any answer.
const allLabels = (rule) => new Set(Object.values(rule.labels).flatMap((l) => [l.cost, l.discount, l.total]));

// The fields with the price worked out again, when the answers it depends on
// changed between `before` and `after`. → { fields, repriced, error? }
// Prices the admin typed in by hand are kept unless the dates or the parking
// type changed.
export function reprice(siteKey, form, before, after) {
  const rule = (PRICING[siteKey] || {})[form];
  if (!rule) return { fields: after, repriced: false };
  const was = priceInputs(rule, before);
  const now = priceInputs(rule, after);
  const drop = allLabels(rule);
  // Bookings sent before the forms script passed the price on have none: a
  // save gives them one, if the answers can be priced.
  const priced = after.some((f) => drop.has(f.label));
  if (priced && was.checkIn === now.checkIn && was.checkOut === now.checkOut && was.type === now.type) return { fields: after, repriced: false };
  const q = quote(rule, after);
  if (q.error) return priced ? { fields: after, repriced: false, error: q.error } : { fields: after, repriced: false };
  const at = after.findIndex((f) => drop.has(f.label));
  const kept = after.filter((f) => !drop.has(f.label));
  const lines = [
    { label: q.labels.cost, value: q.cost, type: 'calculated' },
    q.discount != null && { label: q.labels.discount, value: q.discount, type: 'calculated' },
    { label: q.labels.total, value: q.total, type: 'calculated' },
  ].filter(Boolean);
  // Where the price was, else just after the check-out time (or date).
  let pos = at >= 0 ? after.slice(0, at).filter((f) => !drop.has(f.label)).length : -1;
  if (pos < 0) {
    const anchor = Math.max(kept.findIndex((f) => /^check ?out time$/i.test(f.label)), kept.findIndex((f) => CHECK_OUT.test(f.label)));
    pos = anchor >= 0 ? anchor + 1 : kept.length;
  }
  return { fields: [...kept.slice(0, pos), ...lines, ...kept.slice(pos)], repriced: true };
}

// The price to show for a booking: the lines saved on it, or, for one sent
// before the forms script passed the price on, the price the form would have
// shown (not saved until the booking is). → { saved, lines: [{ label, value }] } or null
export function priceOf(siteKey, form, fields) {
  const rule = (PRICING[siteKey] || {})[form];
  const labels = rule ? allLabels(rule) : new Set();
  const saved = fields.filter((f) => f.type === 'calculated' || labels.has(f.label));
  if (saved.length) return { saved: true, lines: saved.map((f) => ({ label: f.label, value: f.value })) };
  if (!rule) return null;
  const q = quote(rule, fields);
  if (q.error) return null;
  const lines = [{ label: q.labels.cost, value: q.cost }];
  if (q.discount != null) lines.push({ label: q.labels.discount, value: q.discount });
  lines.push({ label: q.labels.total, value: q.total });
  return { saved: false, lines };
}
