// The bookings admin (forms/src/admin.js) against a real SQLite database made
// from forms/schema.sql, behind a small D1-shaped wrapper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHandler } from '../forms/src/handler.js';
import { SITES } from '../forms/src/sites.js';
import { quote, reprice, PRICING } from '../forms/src/pricing.js';

const CLIENT = readFileSync(new URL('../forms/src/client.js', import.meta.url), 'utf8');
const SCHEMA = readFileSync(new URL('../forms/schema.sql', import.meta.url), 'utf8');
const MIGRATION = readFileSync(new URL('../forms/migrations/0001-admin.sql', import.meta.url), 'utf8');
const LIVE = 'https://aerospot.ca';
const BASE = 'https://forms.10xid.com/admin/aerospot';
const ADMIN = SITES.aerospot.admins[0];

function d1(sql = SCHEMA) {
  const db = new DatabaseSync(':memory:');
  db.exec(sql);
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    run: async () => { const r = db.prepare(q).run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }; },
    all: async () => ({ results: db.prepare(q).all(...args) }),
    first: async () => db.prepare(q).get(...args) ?? null,
  });
  return { raw: db, prepare: (q) => stmt(q) };
}

function fakeFetch() {
  const sent = [];
  return { sent, fetchImpl: async (url, init) => { sent.push(JSON.parse(init.body)); return new Response('{"id":"em"}'); } };
}

const FORM13 = 'Calculate Self Parking Form';
const BOOKING = [
  { label: 'What type of parking you looking to book?', value: 'Self Parking', type: 'radio' },
  { label: 'Check in Date', value: '2027-01-10', type: 'text' },
  { label: 'Check In Time', value: '09:00:00 AM', type: 'text' },
  { label: 'Check Out Date', value: '2027-01-14', type: 'text' },
  { label: 'Check Out Time', value: '05:00:00 PM', type: 'text' },
  { label: 'Total Cost', value: '71.25', type: 'calculated' },
  { label: 'Total', value: '71.25', type: 'calculated' },
  { label: 'First Name', value: 'Mira', type: 'text' },
  { label: 'Email', value: 'mira@example.com', type: 'email' },
  { label: 'Plate Number', value: 'ABCD 123', type: 'text' },
];

function seed(db, { site = 'aerospot', live = 1, form = FORM13, fields = BOOKING } = {}) {
  const r = db.raw.prepare(`INSERT INTO submissions (site, form, page, origin, live, email, fields, delivery, created_at)
    VALUES (?, ?, 'https://aerospot.ca/', 'https://aerospot.ca', ?, 'mira@example.com', ?, 'sent', '2026-12-09T10:00:00Z')`)
    .run(site, form, live, JSON.stringify(fields));
  return Number(r.lastInsertRowid);
}

function setup() {
  const db = d1();
  db.raw.exec("INSERT INTO site_blackouts (site, from_date, to_date, created_at) VALUES ('aerospot', '2026-12-28', '2027-01-31', 'x'), ('hazelgreen', '2026-12-01', '2026-12-31', 'x')");
  const { fetchImpl, sent } = fakeFetch();
  const handle = createHandler(CLIENT, { fetchImpl });
  const env = { DB: db, RESEND_API_KEY: 're_test', FROM_ADDRESS: 'noreply@brandingcentres.com' };
  const call = (path, { method = 'GET', body, token, origin = LIVE } = {}) => handle(new Request(`${BASE}/${path}`, {
    method, headers: { Origin: origin, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  const signIn = async (email = ADMIN) => {
    await call('login', { method: 'POST', body: { email } });
    const code = sent.at(-1).text.match(/\b(\d{6})\b/)[1];
    const res = await call('verify', { method: 'POST', body: { email, code } });
    return (await res.json()).token;
  };
  return { db, sent, call, signIn };
}

test('the migration brings a database made before the admin up to the schema', () => {
  const old = SCHEMA.split('updated_at TEXT,')[0].replace(/,\s*$/, '\n);');
  const db = new DatabaseSync(':memory:');
  db.exec(old.slice(0, old.indexOf(');') + 2));
  db.exec(MIGRATION);
  db.exec(SCHEMA);
  const cols = db.prepare("SELECT name FROM pragma_table_info('submissions')").all().map((c) => c.name);
  for (const c of ['updated_at', 'updated_by', 'deleted_at', 'deleted_by']) assert.ok(cols.includes(c), c);
});

test('only an admin gets a code, and the answer is the same either way', async () => {
  const { call, sent } = setup();
  const a = await call('login', { method: 'POST', body: { email: ADMIN.toUpperCase() } });
  const b = await call('login', { method: 'POST', body: { email: 'stranger@example.com' } });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(await a.json(), await b.json());
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, [ADMIN]);
  assert.match(sent[0].subject, /^\d{6} is your Aerospot Airport Parking admin sign-in code$/);
});

test('a wrong code counts against five tries; the right one gives a session', async () => {
  const { call, sent } = setup();
  await call('login', { method: 'POST', body: { email: ADMIN } });
  const code = sent[0].text.match(/\b(\d{6})\b/)[1];
  const bad = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) assert.equal((await call('verify', { method: 'POST', body: { email: ADMIN, code: bad } })).status, 401);
  assert.equal((await call('verify', { method: 'POST', body: { email: ADMIN, code } })).status, 401, 'locked after five wrong tries');
  await call('login', { method: 'POST', body: { email: ADMIN } });
  const fresh = sent[1].text.match(/\b(\d{6})\b/)[1];
  const ok = await call('verify', { method: 'POST', body: { email: ADMIN, code: fresh } });
  assert.equal(ok.status, 200);
  const { token } = await ok.json();
  assert.equal((await (await call('session', { token })).json()).email, ADMIN);
  assert.equal((await call('verify', { method: 'POST', body: { email: ADMIN, code: fresh } })).status, 401, 'a code works once');
});

test('without a session, or from another origin, nothing is shown', async () => {
  const { db, call, signIn } = setup();
  seed(db);
  assert.equal((await call('bookings')).status, 401);
  assert.equal((await call('bookings', { token: 'x'.repeat(43) })).status, 401);
  const token = await signIn();
  const evil = await call('bookings', { token, origin: 'https://evil.example' });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('Access-Control-Allow-Origin'), null);
});

test('the list shows this site’s live bookings, staging behind env=staging, never another site’s', async () => {
  const { db, call, signIn } = setup();
  const live = seed(db);
  const staging = seed(db, { live: 0 });
  seed(db, { site: 'hazelgreen' });
  const token = await signIn();
  const a = await (await call('bookings', { token })).json();
  assert.deepEqual(a.bookings.map((b) => b.id), [live]);
  assert.equal(a.bookings[0].fields[1].value, '2027-01-10');
  assert.deepEqual(a.blackouts, [{ id: 1, from: '2026-12-28', to: '2027-01-31', note: '' }]);
  const b = await (await call('bookings?env=staging', { token })).json();
  assert.deepEqual(b.bookings.map((x) => x.id), [staging]);
});

test('editing a date reprices the booking and records who changed what', async () => {
  const { db, call, signIn } = setup();
  const id = seed(db);
  const token = await signIn();
  const fields = BOOKING.map((f) => (f.label === 'Check Out Date' ? { ...f, value: '2027-01-19' } : f));
  const res = await call(`bookings/${id}`, { method: 'PATCH', token, body: { fields } });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.repriced, true);
  const val = (l) => out.booking.fields.find((f) => f.label === l).value;
  // 10th to 19th, both days counted: 10 days at $14.25, more than 5, so 30% off.
  assert.equal(val('Total Cost'), '142.50');
  assert.equal(val('30% Discount'), '42.75');
  assert.equal(val('Total'), '99.75');
  assert.deepEqual(out.booking.fields.slice(5, 8).map((f) => f.label), ['Total Cost', '30% Discount', 'Total']);
  assert.equal(out.booking.updated_by, ADMIN);
  assert.equal(out.changes[0].action, 'edited');
  assert.equal(out.changes[0].before.find((f) => f.label === 'Total').value, '71.25');
});

test('switching to valet swaps in the valet price lines, where the old ones were', async () => {
  const { db, call, signIn } = setup();
  const id = seed(db);
  const token = await signIn();
  const fields = BOOKING.map((f, i) => (i === 0 ? { ...f, value: 'Valet Parking' } : f));
  const out = await (await call(`bookings/${id}`, { method: 'PATCH', token, body: { fields } })).json();
  const labels = out.booking.fields.map((f) => f.label);
  // 5 days is not more than 5: no discount line, and the total is the cost.
  assert.deepEqual(labels.slice(5, 7), ['Total Cost - Valet', 'Total - Valet']);
  assert.ok(!labels.includes('Total'));
  assert.equal(out.booking.fields[6].value, '81.25');
});

test('removing an answer saves without it; a price typed by hand stays when the dates do not change', async () => {
  const { db, call, signIn } = setup();
  const id = seed(db);
  const token = await signIn();
  const fields = BOOKING.filter((f) => f.label !== 'Plate Number').map((f) => (f.label === 'Total' ? { ...f, value: '40.00' } : f));
  const out = await (await call(`bookings/${id}`, { method: 'PATCH', token, body: { fields } })).json();
  assert.equal(out.repriced, false);
  assert.ok(!out.booking.fields.some((f) => f.label === 'Plate Number'));
  assert.equal(out.booking.fields.find((f) => f.label === 'Total').value, '40.00');
});

test('a booking saved with no price lines gets them; one that cannot be priced is saved as it is', async () => {
  const { db, call, signIn } = setup();
  const bare = BOOKING.filter((f) => f.type !== 'calculated');
  const id = seed(db, { fields: bare });
  const noDates = seed(db, { fields: bare.filter((f) => !/date/i.test(f.label)) });
  const token = await signIn();
  const out = await (await call(`bookings/${id}`, { method: 'PATCH', token, body: { fields: bare } })).json();
  assert.equal(out.repriced, true);
  assert.deepEqual(out.booking.fields.slice(5, 7).map((f) => [f.label, f.value]), [['Total Cost', '71.25'], ['Total', '71.25']]);
  const fields = bare.filter((f) => !/date/i.test(f.label)).map((f) => (f.label === 'First Name' ? { ...f, value: 'Mia' } : f));
  const res = await call(`bookings/${noDates}`, { method: 'PATCH', token, body: { fields } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).repriced, false);
});

test('each booking comes with its price: the saved lines, else the price the form would give', async () => {
  const { db, call, signIn } = setup();
  const saved = seed(db);
  const bare = seed(db, { fields: BOOKING.filter((f) => f.type !== 'calculated').map((f) => (f.label === 'Check Out Date' ? { ...f, value: '2027-01-16' } : f)) });
  const none = seed(db, { form: 'Contact', fields: [{ label: 'Message', value: 'Hi', type: 'textarea' }] });
  const token = await signIn();
  const list = (await (await call('bookings', { token })).json()).bookings;
  const by = (id) => list.find((b) => b.id === id).price;
  assert.deepEqual(by(saved), { saved: true, lines: [{ label: 'Total Cost', value: '71.25' }, { label: 'Total', value: '71.25' }] });
  assert.deepEqual(by(bare), { saved: false, lines: [{ label: 'Total Cost', value: '99.75' }, { label: '30% Discount', value: '29.93' }, { label: 'Total', value: '69.82' }] });
  assert.equal(by(none), null);
});

test('prices typed by hand are saved as they are', async () => {
  const { db, call, signIn } = setup();
  const id = seed(db);
  const token = await signIn();
  const fields = BOOKING.map((f) => (f.label === 'Total Cost' ? { ...f, value: '60.00' } : f.label === 'Total' ? { ...f, value: '60.00' } : f));
  const out = await (await call(`bookings/${id}`, { method: 'PATCH', token, body: { fields } })).json();
  assert.equal(out.repriced, false);
  assert.deepEqual(out.booking.price.lines.map((l) => l.value), ['60.00', '60.00']);
});

test('dates that cannot be priced are refused, and nothing changes', async () => {
  const { db, call, signIn } = setup();
  const id = seed(db);
  const token = await signIn();
  const fields = BOOKING.map((f) => (f.label === 'Check Out Date' ? { ...f, value: '2027-01-02' } : f));
  const res = await call(`bookings/${id}`, { method: 'PATCH', token, body: { fields } });
  assert.equal(res.status, 400);
  assert.match((await res.json()).message, /before the check-in date/);
  const row = db.raw.prepare('SELECT fields, updated_at FROM submissions WHERE id = ?').get(id);
  assert.equal(row.updated_at, null);
  assert.deepEqual(JSON.parse(row.fields), BOOKING);
});

test('deleting hides the booking from the admin but keeps the record and who deleted it', async () => {
  const { db, call, signIn } = setup();
  const id = seed(db);
  const token = await signIn();
  assert.equal((await call(`bookings/${id}`, { method: 'DELETE', token })).status, 200);
  assert.deepEqual((await (await call('bookings', { token })).json()).bookings, []);
  assert.equal((await call(`bookings/${id}`, { token })).status, 404);
  const row = db.raw.prepare('SELECT deleted_by, fields FROM submissions WHERE id = ?').get(id);
  assert.equal(row.deleted_by, ADMIN);
  assert.deepEqual(JSON.parse(row.fields), BOOKING);
  assert.equal(db.raw.prepare('SELECT action FROM submission_changes WHERE submission_id = ?').get(id).action, 'deleted');
});

test('another site’s booking cannot be read, edited or deleted through this site', async () => {
  const { db, call, signIn } = setup();
  const other = seed(db, { site: 'hazelgreen' });
  const token = await signIn();
  for (const method of ['GET', 'PATCH', 'DELETE']) {
    const res = await call(`bookings/${other}`, { method, token, body: method === 'PATCH' ? { fields: BOOKING } : undefined });
    assert.equal(res.status, 404, method);
  }
});

test('signing out ends the session, and so does leaving the admins list', async () => {
  const { call, signIn } = setup();
  const token = await signIn();
  assert.equal((await call('logout', { method: 'POST', token })).status, 200);
  assert.equal((await call('session', { token })).status, 401);
  const again = await signIn();
  const admins = SITES.aerospot.admins;
  SITES.aerospot.admins = admins.filter((a) => a !== ADMIN);
  try { assert.equal((await call('session', { token: again })).status, 401); } finally { SITES.aerospot.admins = admins; }
});

test('the preflight allows the admin’s methods for the site’s own origins only', async () => {
  const { call } = setup();
  const ok = await call('bookings', { method: 'OPTIONS' });
  assert.equal(ok.status, 204);
  assert.match(ok.headers.get('Access-Control-Allow-Methods'), /PATCH/);
  assert.match(ok.headers.get('Access-Control-Allow-Headers'), /Authorization/);
  assert.equal((await call('bookings', { method: 'OPTIONS', origin: 'https://evil.example' })).status, 403);
});

test('a site without admins has no admin', async () => {
  const handle = createHandler(CLIENT, fakeFetch());
  const res = await handle(new Request('https://forms.10xid.com/admin/hazelgreen/login', { method: 'POST', headers: { Origin: 'https://hazelgreencleaners.ca' } }), {});
  assert.equal(res.status, 404);
});

test('the price rules match the old site’s calculator', () => {
  const r = PRICING.aerospot;
  const f = (type, a, b) => [
    { label: 'What type of parking you looking to book?', value: type },
    { label: 'Check in Date', value: a }, { label: 'Check Out Date', value: b },
  ];
  // Checked on aerospot.ca on 2026-12-05: Jan 10 to Feb 14 self parking showed 513.00 / 153.90 / 359.10.
  assert.deepEqual(quote(r[FORM13], f('Self Parking', '2027-01-10', '2027-02-14')).total, '359.10');
  assert.deepEqual(quote(r[FORM13], f('Valet Parking', '2027-01-10', '2027-02-14')).total, '409.50');
  // Checked on the form on 2026-12-09: 5 days shows no discount; 7 days rounds the discount first.
  assert.deepEqual(quote(r[FORM13], f('Self Parking', '2027-01-10', '2027-01-14')), { days: 5, cost: '71.25', discount: null, total: '71.25', labels: r[FORM13].labels['Self Parking'] });
  assert.equal(quote(r[FORM13], f('Self Parking', '2027-01-10', '2027-01-16')).total, '69.82');
  assert.equal(quote(r[FORM13], f('Valet Parking', '2027-01-10', '2027-01-16')).total, '79.62');
  // The standalone forms count nights, and discount more than 3.
  assert.deepEqual(quote(r['Calculate Self Parking'], f('', '2027-01-10', '2027-01-13')).total, '60.00');
  assert.equal(quote(r['Calculate Self Parking'], f('', '2027-01-10', '2027-01-14')).total, '56.00');
  assert.equal(quote(r['Calculate Valet Parking'], f('', '2027-01-10', '2027-01-14')).total, '31.50');
  assert.equal(reprice('hazelgreen', 'Contact', BOOKING, []).repriced, false);
});

test('staff add and remove blackout dates; the booking form and the service follow them', async () => {
  const { db, call, signIn } = setup();
  const handle = createHandler(CLIENT, fakeFetch());
  const env = { DB: db };
  const pub = async () => (await (await handle(new Request('https://forms.10xid.com/blackouts/aerospot'), env)).json()).blackouts;
  assert.deepEqual(await pub(), [{ from: '2026-12-28', to: '2027-01-31', note: '' }]);
  const token = await signIn();
  assert.equal((await call('blackouts', { method: 'POST', token, body: { from: '2027-03-10', to: '2027-03-01' } })).status, 400);
  assert.equal((await call('blackouts', { method: 'POST', token, body: { from: '2027-02-30' } })).status, 400);
  const added = await (await call('blackouts', { method: 'POST', token, body: { from: '2027-03-01', to: '2027-03-10', note: '  Cars out   by March 1. ' } })).json();
  assert.equal(added.blackouts[1].note, 'Cars out by March 1.');
  assert.deepEqual(added.blackouts.map((p) => [p.from, p.to]), [['2026-12-28', '2027-01-31'], ['2027-03-01', '2027-03-10']]);
  assert.deepEqual((await pub()).length, 2);
  // Removing the first one opens those dates again, here and for the booking form.
  const first = added.blackouts[0].id;
  const left = await (await call(`blackouts/${first}`, { method: 'DELETE', token })).json();
  assert.deepEqual(left.blackouts.map((p) => p.from), ['2027-03-01']);
  assert.deepEqual(await pub(), [{ from: '2027-03-01', to: '2027-03-10', note: 'Cars out by March 1.' }]);
  // Another site's blackout cannot be removed from here, and is never listed.
  const other = db.raw.prepare("SELECT id FROM site_blackouts WHERE site = 'hazelgreen'").get().id;
  await call(`blackouts/${other}`, { method: 'DELETE', token });
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM site_blackouts WHERE id = ?').get(other).n, 1);
  // Without a session nothing changes.
  assert.equal((await call('blackouts', { method: 'POST', body: { from: '2027-04-01' } })).status, 401);
});

test('the list pages through bookings and searches every answer, wildcards taken literally', async () => {
  const { db, call, signIn } = setup();
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(seed(db, { fields: BOOKING.map((f) => (f.label === 'Plate Number' ? { ...f, value: `PLATE ${i}` } : f)) }));
  seed(db, { fields: [{ label: 'First Name', value: '50% off_sale', type: 'text' }] });
  const token = await signIn();
  const p1 = await (await call('bookings?limit=2', { token })).json();
  assert.equal(p1.total, 6);
  assert.equal(p1.bookings.length, 2);
  const p3 = await (await call('bookings?limit=2&offset=4', { token })).json();
  assert.equal(p3.bookings.length, 2);
  assert.equal(new Set([...p1.bookings, ...p3.bookings].map((b) => b.id)).size, 4);
  const plate = await (await call(`bookings?q=${encodeURIComponent('plate 3')}`, { token })).json();
  assert.deepEqual(plate.bookings.map((b) => b.id), [ids[3]]);
  assert.equal((await (await call(`bookings?q=${ids[1]}`, { token })).json()).bookings[0].id, ids[1]);
  // % and _ are searched as characters, not wildcards.
  assert.equal((await (await call(`bookings?q=${encodeURIComponent('50%')}`, { token })).json()).total, 1);
  assert.equal((await (await call(`bookings?q=${encodeURIComponent('5_%')}`, { token })).json()).total, 0);
});
