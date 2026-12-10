// The bookings admin a client site shows at /admin/ (the page lives in the
// site's own repo). The data stays here, in the client-forms D1 database, and
// so does everything that reads or changes it:
//
//   POST   /admin/KEY/login         { email }        emails a six-digit code
//   POST   /admin/KEY/verify        { email, code }  → { token, email, expires }
//   GET    /admin/KEY/session                         who is signed in
//   POST   /admin/KEY/logout
//   GET    /admin/KEY/bookings?env=live|staging&q=&offset=   the site's submissions, a page at a time
//   GET    /admin/KEY/bookings/ID                    one, with its changes
//   PATCH  /admin/KEY/bookings/ID   { fields }       edit; repriced (pricing.js)
//   DELETE /admin/KEY/bookings/ID                    hide it; it stays recorded
//   GET    /admin/KEY/blackouts                      dates closed to bookings
//   POST   /admin/KEY/blackouts  { from, to, note }  close more dates; note: a line for customers
//   DELETE /admin/KEY/blackouts/ID                   open them again
//
// Who may sign in is the site's `admins` list in sites.js. A request is
// answered only for the site's own origins, and everything but login and
// verify needs `Authorization: Bearer <token>`. The token is random; only its
// SHA-256 is stored, as is the code's. Sessions last twelve hours.

import { SITES } from './sites.js';
import { reprice, priceOf } from './pricing.js';
import { blackoutsOf, readPeriod } from './blackout.js';
import { originOf } from './handler.js';

const RESEND = 'https://api.resend.com/emails';
const CODE_MINUTES = 10;
const CODE_TRIES = 5;
const SESSION_HOURS = 12;
const MAX_BODY = 64 * 1024;
const MAX_FIELDS = 80;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CODE_SENT = 'If that address can sign in, a code is on its way. It works for 10 minutes.';

const now = () => new Date().toISOString();
const later = (ms) => new Date(Date.now() + ms).toISOString();

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
  return String(n).padStart(6, '0');
}

function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function cors(origin) {
  return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
}

function reply(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(origin ? cors(origin) : {}) },
  });
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text); } catch { return null; }
}

// The fields as the admin sent them, cleaned the same way a submission is.
export function cleanFields(list) {
  if (!Array.isArray(list) || list.length > MAX_FIELDS) return null;
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  return list.map((f) => ({
    label: str(f && f.label, 200),
    value: str(f && f.value, 5000),
    type: str(f && f.type, 20) || 'text',
  })).filter((f) => f.label && f.value);
}

function booking(row, key) {
  let fields = [];
  try { fields = JSON.parse(row.fields); } catch { /* keep empty */ }
  return {
    id: row.id, form: row.form, page: row.page, live: !!row.live, email: row.email, fields, price: priceOf(key, row.form, fields),
    delivery: row.delivery, created_at: row.created_at, updated_at: row.updated_at || null, updated_by: row.updated_by || null,
  };
}

async function sendCode(env, site, email, code, fetchImpl) {
  const res = await fetchImpl(RESEND, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: `${site.name} website <${env.FROM_ADDRESS || 'noreply@brandingcentres.com'}>`,
      to: [email],
      subject: `${code} is your ${site.name} admin sign-in code`,
      text: `Your sign-in code for the ${site.name} bookings admin is ${code}.\n\nIt works for ${CODE_MINUTES} minutes. If you did not ask for it, ignore this email.`,
    }),
  });
  if (!res.ok) throw new Error(`resend ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
}

async function login(request, env, key, site, origin, fetchImpl) {
  const body = await readJson(request);
  const email = String((body && body.email) || '').trim().toLowerCase();
  if (!EMAIL.test(email)) return reply({ ok: false, message: 'Please enter your email address.' }, 400, origin);
  // The same answer whether or not the address may sign in, so the page says
  // nothing about who the admins are.
  if (!(site.admins || []).includes(email)) return reply({ ok: true, message: CODE_SENT }, 200, origin);
  if (!env.RESEND_API_KEY) {
    console.error('forms admin: RESEND_API_KEY missing');
    return reply({ ok: false, message: 'Sign-in is not available just now.' }, 503, origin);
  }
  const code = randomCode();
  await env.DB.prepare('DELETE FROM admin_codes WHERE site = ? AND email = ?').bind(key, email).run();
  await env.DB.prepare('INSERT INTO admin_codes (site, email, code_hash, tries, expires_at, created_at) VALUES (?, ?, ?, 0, ?, ?)')
    .bind(key, email, await sha256(`${key}:${email}:${code}`), later(CODE_MINUTES * 60000), now()).run();
  try {
    await sendCode(env, site, email, code, fetchImpl);
  } catch (err) {
    console.error('forms admin: could not send code', String(err));
    return reply({ ok: false, message: 'The code could not be sent. Please try again in a minute.' }, 502, origin);
  }
  return reply({ ok: true, message: CODE_SENT }, 200, origin);
}

async function verify(request, env, key, site, origin) {
  const body = await readJson(request);
  const email = String((body && body.email) || '').trim().toLowerCase();
  const code = String((body && body.code) || '').replace(/\s+/g, '');
  const wrong = () => reply({ ok: false, message: 'That code is not right, or it has run out. Ask for a new one.' }, 401, origin);
  if (!EMAIL.test(email) || !/^\d{6}$/.test(code) || !(site.admins || []).includes(email)) return wrong();
  const row = await env.DB.prepare('SELECT id, code_hash, tries, expires_at FROM admin_codes WHERE site = ? AND email = ? ORDER BY id DESC LIMIT 1')
    .bind(key, email).first();
  if (!row || row.expires_at < now() || row.tries >= CODE_TRIES) return wrong();
  if (row.code_hash !== await sha256(`${key}:${email}:${code}`)) {
    await env.DB.prepare('UPDATE admin_codes SET tries = tries + 1 WHERE id = ?').bind(row.id).run();
    return wrong();
  }
  await env.DB.prepare('DELETE FROM admin_codes WHERE site = ? AND email = ?').bind(key, email).run();
  const token = randomToken();
  const expires = later(SESSION_HOURS * 3600000);
  await env.DB.prepare('INSERT INTO admin_sessions (site, email, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(key, email, await sha256(token), expires, now()).run();
  return reply({ ok: true, token, email, expires }, 200, origin);
}

// The signed-in admin for this request, or null.
async function session(request, env, key, site) {
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,100})$/.exec(request.headers.get('Authorization') || '');
  if (!m) return null;
  const row = await env.DB.prepare('SELECT id, email, expires_at FROM admin_sessions WHERE token_hash = ? AND site = ?')
    .bind(await sha256(m[1]), key).first();
  // Someone taken off the admins list loses access at once.
  if (!row || row.expires_at < now() || !(site.admins || []).includes(row.email)) return null;
  return row;
}

// A page of the site's bookings, newest first. `q` searches every answer (and
// the booking number); `offset` pages through. → { bookings, total, offset }
async function list(env, key, url, origin) {
  const live = url.searchParams.get('env') === 'staging' ? 0 : 1;
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
  const offset = Math.max(0, Math.min(1000000, parseInt(url.searchParams.get('offset'), 10) || 0));
  const limit = Math.max(1, Math.min(200, parseInt(url.searchParams.get('limit'), 10) || 100));
  let where = 'site = ? AND live = ? AND deleted_at IS NULL';
  const args = [key, live];
  // A booking number typed into the search comes first, ahead of answers that contain its digits.
  const exact = /^\d{1,12}$/.test(q) ? Number(q) : -1;
  if (q) {
    // LIKE with the wildcards in the search text taken literally.
    where += " AND (fields LIKE ? ESCAPE '\\' OR id = ?)";
    args.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, exact);
  }
  const { results } = await env.DB.prepare(
    `SELECT id, form, page, live, email, fields, delivery, created_at, updated_at, updated_by FROM submissions
     WHERE ${where} ORDER BY id = ? DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
  ).bind(...args, exact, limit, offset).all();
  const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM submissions WHERE ${where}`).bind(...args).first();
  return reply({
    ok: true, bookings: results.map((r) => booking(r, key)), total: count ? count.n : results.length, offset,
    blackouts: await blackoutsOf(env.DB, key),
  }, 200, origin);
}

async function find(env, key, id) {
  return env.DB.prepare(
    'SELECT id, form, page, live, email, fields, delivery, created_at, updated_at, updated_by FROM submissions WHERE id = ? AND site = ? AND deleted_at IS NULL',
  ).bind(id, key).first();
}

async function changes(env, id) {
  const { results } = await env.DB.prepare(
    'SELECT action, by_email, before_fields, after_fields, created_at FROM submission_changes WHERE submission_id = ? ORDER BY id DESC LIMIT 100',
  ).bind(id).all();
  return results.map((r) => ({
    action: r.action, by: r.by_email, at: r.created_at,
    before: r.before_fields ? JSON.parse(r.before_fields) : null,
    after: r.after_fields ? JSON.parse(r.after_fields) : null,
  }));
}

async function logChange(env, id, action, by, before, after) {
  await env.DB.prepare(
    'INSERT INTO submission_changes (submission_id, action, by_email, before_fields, after_fields, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(id, action, by, before && JSON.stringify(before), after && JSON.stringify(after), now()).run();
}

async function one(request, env, key, id, who, origin) {
  const row = await find(env, key, id);
  if (!row) return reply({ ok: false, message: 'That booking is not here. It may have been deleted.' }, 404, origin);
  const before = booking(row, key);

  if (request.method === 'GET') return reply({ ok: true, booking: before, changes: await changes(env, id) }, 200, origin);

  if (request.method === 'DELETE') {
    await env.DB.prepare('UPDATE submissions SET deleted_at = ?, deleted_by = ? WHERE id = ?').bind(now(), who.email, id).run();
    await logChange(env, id, 'deleted', who.email, before.fields, null);
    return reply({ ok: true }, 200, origin);
  }

  // PATCH
  const body = await readJson(request);
  const edited = cleanFields(body && body.fields);
  if (!edited) return reply({ ok: false, message: 'Those changes could not be read.' }, 400, origin);
  if (!edited.length) return reply({ ok: false, message: 'A booking needs at least one answer. To remove it, delete the booking.' }, 400, origin);
  const priced = reprice(key, before.form, before.fields, edited);
  if (priced.error) return reply({ ok: false, message: `Not saved: ${priced.error}` }, 400, origin);
  if (JSON.stringify(priced.fields) === JSON.stringify(before.fields)) {
    return reply({ ok: true, booking: before, changes: await changes(env, id), repriced: false, unchanged: true }, 200, origin);
  }
  const visitor = (priced.fields.find((f) => f.type === 'email' && EMAIL.test(f.value)) || {}).value || null;
  await env.DB.prepare('UPDATE submissions SET fields = ?, email = ?, updated_at = ?, updated_by = ? WHERE id = ?')
    .bind(JSON.stringify(priced.fields), visitor, now(), who.email, id).run();
  await logChange(env, id, 'edited', who.email, before.fields, priced.fields);
  return reply({ ok: true, booking: booking(await find(env, key, id), key), changes: await changes(env, id), repriced: priced.repriced }, 200, origin);
}

export async function admin(request, env, key, rest, { fetchImpl }) {
  const site = SITES[key];
  const from = originOf(site, request.headers.get('Origin'));
  if (!from) return reply({ ok: false, message: 'Not allowed.' }, 403);
  const origin = `https://${from.host}`;
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: {
      ...cors(origin), 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400',
    } });
  }
  if (!env.DB) return reply({ ok: false, message: 'The admin is not available just now.' }, 503, origin);

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if ((rest === 'login' || rest === 'verify') && request.method === 'POST') {
    if (env.LIMITER) {
      const { success } = await env.LIMITER.limit({ key: `admin:${key}:${ip}` });
      if (!success) return reply({ ok: false, message: 'Too many tries. Please wait a minute.' }, 429, origin);
    }
    return rest === 'login' ? login(request, env, key, site, origin, fetchImpl) : verify(request, env, key, site, origin);
  }

  const who = await session(request, env, key, site);
  if (!who) return reply({ ok: false, signedOut: true, message: 'Please sign in.' }, 401, origin);

  if (rest === 'session' && request.method === 'GET') return reply({ ok: true, email: who.email }, 200, origin);
  if (rest === 'logout' && request.method === 'POST') {
    await env.DB.prepare('DELETE FROM admin_sessions WHERE id = ?').bind(who.id).run();
    return reply({ ok: true }, 200, origin);
  }
  if (rest === 'bookings' && request.method === 'GET') return list(env, key, new URL(request.url), origin);
  if (rest === 'blackouts' && request.method === 'GET') return reply({ ok: true, blackouts: await blackoutsOf(env.DB, key) }, 200, origin);
  if (rest === 'blackouts' && request.method === 'POST') {
    const period = readPeriod(await readJson(request));
    if (period.error) return reply({ ok: false, message: period.error }, 400, origin);
    await env.DB.prepare('INSERT INTO site_blackouts (site, from_date, to_date, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(key, period.from, period.to, period.note || null, who.email, now()).run();
    return reply({ ok: true, blackouts: await blackoutsOf(env.DB, key) }, 200, origin);
  }
  const bd = /^blackouts\/(\d{1,12})$/.exec(rest);
  if (bd && request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM site_blackouts WHERE id = ? AND site = ?').bind(Number(bd[1]), key).run();
    return reply({ ok: true, blackouts: await blackoutsOf(env.DB, key) }, 200, origin);
  }
  const m = /^bookings\/(\d{1,12})$/.exec(rest);
  if (m && ['GET', 'PATCH', 'DELETE'].includes(request.method)) return one(request, env, key, Number(m[1]), who, origin);
  return reply({ ok: false, message: 'Not found.' }, 404, origin);
}
