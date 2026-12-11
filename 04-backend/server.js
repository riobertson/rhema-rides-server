/*
  RHEMA RIDES — LIVE NOTIFICATION SERVER  (ready to activate)
  ------------------------------------------------------------
  This small server turns the SIMULATED texts + email in booking-store.js
  into REAL ones, AND receives ride requests from the AI phone line (Vapi).
  It is written and ready — it just needs the account keys (below) to go live.

  It can send:
    • TEXT #1  -> the DRIVER   (new-booking / new-request alert)  via textbee (free SMS)
    • EMAIL    -> the DRIVER   (full record)                      via Resend
    • TEXT #2  -> the CLIENT   (confirmation / "we'll confirm")    via textbee (free SMS)

  Endpoints:
    POST /api/booking   -> website booking form (fires "you're booked ✓")
    POST /api/vapi      -> AI phone line (Vapi custom tools): quote_fare + submit_ride_request
    POST /api/request   -> plain ride REQUEST (same as vapi, non-Vapi shape) — handy for testing
    GET  /health        -> uptime check

  ---------------------------------------------------------------------------
  ONE-TIME SETUP (when the keys are ready)
  ---------------------------------------------------------------------------
  1. Install:   npm init -y && npm install express      (Node 18+; uses built-in fetch)
  2. .env:      TEXTBEE_API_KEY, TEXTBEE_DEVICE_ID  (textbee.dev — the Android)
                RESEND_API_KEY                       (resend.com)
                DRIVER_PHONE, DRIVER_EMAIL           (defaulted below)
  3. Deploy this to a Node host (Render/Railway/Fly — free tiers work) so it has
     a public HTTPS URL, then point the Vapi tool's Server URL at  <that-url>/api/vapi
  4. Missing keys are skipped gracefully, so SMS and email can be turned on
     independently and you can test everything before the keys exist.
*/

const express = require('express');
const { quoteForMiles } = require('./pricing');
const app = express();
app.use(express.json());

/* ---- allow the dashboard (hosted on a different domain) to call this API ---- */
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const CONFIG = {
  business:     'Rhema Rides',
  driverPhone:  process.env.DRIVER_PHONE  || '(469) 360-0916',
  driverEmail:  process.env.DRIVER_EMAIL  || 'michaelherron@rhemataxservices.com',
  emailFrom:    process.env.EMAIL_FROM    || 'bookings@rhemarides.com',
  textbeeKey:   process.env.TEXTBEE_API_KEY  || '',
  textbeeDevice:process.env.TEXTBEE_DEVICE_ID || '',
  resendKey:    process.env.RESEND_API_KEY || '',
  // Twilio SMS (Option B) — if these are set, SMS goes through Twilio instead of textbee.
  twilioSid:    process.env.TWILIO_ACCOUNT_SID || '',
  twilioToken:  process.env.TWILIO_AUTH_TOKEN  || '',
  twilioFrom:   process.env.TWILIO_FROM_NUMBER || '',
  // Supabase (shared bookings database) — powers the cross-device dashboard.
  supabaseUrl:  process.env.SUPABASE_URL || '',
  supabaseKey:  process.env.SUPABASE_SERVICE_KEY || '',
  dashToken:    process.env.DASHBOARD_TOKEN || '',
  // Square payments — authorize the card at booking, capture when the ride is completed.
  // If SQUARE_ACCESS_TOKEN + SQUARE_LOCATION_ID are set, /api/pay-and-book takes payments.
  squareToken:    process.env.SQUARE_ACCESS_TOKEN || '',
  squareLocation: process.env.SQUARE_LOCATION_ID || '',
  squareEnv:      (process.env.SQUARE_ENV || 'sandbox').toLowerCase(), // 'sandbox' | 'production'
};

/* ===========================================================
   SQUARE — hold-then-capture payments
   Flow: authorize (hold) the card when the rider books, then
   capture (release to Michael) when he marks the ride complete.
   Cancelling a ride voids the hold so the rider is never charged.
   All calls no-op-safe: if keys aren't set, payments are skipped.
   Auth holds last ~6 days; capture within that window.
   =========================================================== */
function squareOn() { return !!(CONFIG.squareToken && CONFIG.squareLocation); }
function squareBase() {
  return CONFIG.squareEnv === 'production'
    ? 'https://connect.squareup.com'
    : 'https://connect.squareupsandbox.com';
}
function squareHeaders() {
  return {
    'Content-Type': 'application/json',
    'Square-Version': '2025-01-23',
    Authorization: 'Bearer ' + CONFIG.squareToken,
  };
}

// Authorize (hold) a card. sourceId = the token from the Web Payments SDK on the site.
async function squareAuthorize(opts) {
  const body = {
    source_id: opts.sourceId,
    idempotency_key: (opts.ref || 'ride') + '-' + Date.now(),
    amount_money: { amount: opts.amountCents, currency: 'USD' },
    autocomplete: false, // <-- hold, do NOT capture yet
    location_id: CONFIG.squareLocation,
    reference_id: opts.ref || undefined,
    note: opts.note || undefined,
  };
  const resp = await fetch(squareBase() + '/v2/payments', {
    method: 'POST', headers: squareHeaders(), body: JSON.stringify(body),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = (data.errors && data.errors[0] && data.errors[0].detail) || ('square ' + resp.status);
    return { ok: false, error: msg };
  }
  return { ok: true, paymentId: data.payment && data.payment.id, status: data.payment && data.payment.status };
}

// Capture a held payment (money moves to Michael). Call when the ride is completed.
async function squareComplete(paymentId) {
  const resp = await fetch(squareBase() + '/v2/payments/' + encodeURIComponent(paymentId) + '/complete', {
    method: 'POST', headers: squareHeaders(), body: '{}',
  });
  if (!resp.ok) throw new Error('square capture failed ' + resp.status + ' ' + await resp.text().catch(() => ''));
  return true;
}

// Void a held payment (rider is not charged). Call when a ride is declined/cancelled.
async function squareCancel(paymentId) {
  const resp = await fetch(squareBase() + '/v2/payments/' + encodeURIComponent(paymentId) + '/cancel', {
    method: 'POST', headers: squareHeaders(), body: '{}',
  });
  if (!resp.ok) throw new Error('square void failed ' + resp.status + ' ' + await resp.text().catch(() => ''));
  return true;
}

/* ---- send one SMS — Twilio if configured, otherwise textbee ----
   Provider is chosen automatically:
     • If TWILIO_* env vars are set  -> send via Twilio (business number, texts anyone incl. the driver)
     • else if TEXTBEE_* are set     -> send via textbee (free, from the gateway phone's SIM)
     • else                          -> skip gracefully (logged) */
async function sendText(toPhone, message) {
  if (CONFIG.twilioSid && CONFIG.twilioToken && CONFIG.twilioFrom) {
    return sendTextTwilio(toPhone, message);
  }
  if (CONFIG.textbeeKey && CONFIG.textbeeDevice) {
    return sendTextTextbee(toPhone, message);
  }
  console.log('[SMS skipped — no SMS provider configured] ->', toPhone, '::', message);
}

/* ---- Twilio SMS (from the business number; can text the driver too) ---- */
async function sendTextTwilio(toPhone, message) {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${CONFIG.twilioSid}/Messages.json`;
  const form = new URLSearchParams({ To: toPhone, From: CONFIG.twilioFrom, Body: message });
  const auth = Buffer.from(`${CONFIG.twilioSid}:${CONFIG.twilioToken}`).toString('base64');
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + auth,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    console.error('[Twilio SMS failed]', resp.status, '->', toPhone, '::', detail);
  }
}

/* ---- textbee SMS (free, sends from the gateway phone's Android SIM) ---- */
async function sendTextTextbee(toPhone, message) {
  const resp = await fetch(`https://api.textbee.dev/api/v1/gateway/devices/${CONFIG.textbeeDevice}/send-sms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': CONFIG.textbeeKey },
    body: JSON.stringify({ recipients: [toPhone], message }),
  });
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    console.error('[textbee SMS failed]', resp.status, '->', toPhone, '::', detail);
  }
}

/* ---- send the driver email through Resend ---- */
async function sendEmail(subject, body) {
  if (!CONFIG.resendKey) {
    console.log('[email skipped — no Resend key] ->', CONFIG.driverEmail, '::', subject);
    return;
  }
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CONFIG.resendKey}` },
    body: JSON.stringify({ from: CONFIG.emailFrom, to: CONFIG.driverEmail, subject, text: body }),
  });
}

/* ---- short request/booking id like R-7Q3K8 ---- */
function genId(prefix) {
  const s = Math.random().toString(36).slice(2, 7).toUpperCase();
  return (prefix || 'R') + '-' + s;
}

/* ===========================================================
   SUPABASE — shared bookings database (powers the dashboard)
   Uses the REST (PostgREST) API with the service key. If the
   keys aren't set, these no-op gracefully so the server still
   runs and sends notifications.
   =========================================================== */
function supaHeaders() {
  return {
    'Content-Type': 'application/json',
    apikey: CONFIG.supabaseKey,
    Authorization: 'Bearer ' + CONFIG.supabaseKey,
  };
}

// Estimate a ride's duration (minutes) from distance, matching the site's logic.
function estimateDurationSrv(miles) {
  var m = Number(miles);
  if (!m || isNaN(m)) return 45;
  return Math.max(15, Math.round(m * 2.5));
}

// Normalize a booking's "when" into an ISO timestamp (or null if unparseable).
function whenToISO(when) {
  if (!when) return null;
  var t = Date.parse(when);
  return isNaN(t) ? null : new Date(t).toISOString();
}

/* Returns a conflicting booking, or null. A slot is taken if any booking that
   is NOT declined/cancelled overlaps the requested [start, start+duration).
   Checks the SHARED database, so it catches bookings from any device or the
   phone line — this is the authoritative overbooking guard. */
async function findConflict(whenISO, durationMin, excludeRef) {
  if (!CONFIG.supabaseUrl || !CONFIG.supabaseKey || !whenISO) return null;
  var start = Date.parse(whenISO);
  if (isNaN(start)) return null;
  var end = start + (Number(durationMin) || 45) * 60000;
  // Pull active bookings whose start is within a 6-hour window either side.
  var lo = new Date(start - 6 * 3600000).toISOString();
  var hi = new Date(start + 6 * 3600000).toISOString();
  var url = CONFIG.supabaseUrl + '/rest/v1/rhema_bookings' +
    '?select=ref,name,when_ts,duration_min,status' +
    '&when_ts=gte.' + encodeURIComponent(lo) +
    '&when_ts=lte.' + encodeURIComponent(hi) +
    '&status=not.in.(Declined,Cancelled,declined,cancelled)';
  var resp = await fetch(url, { headers: supaHeaders() });
  if (!resp.ok) return null; // fail-open on read errors (don't block a booking on a glitch)
  var rows = await resp.json().catch(function () { return []; });
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (!r.when_ts) continue;
    if (excludeRef && r.ref === excludeRef) continue;
    var es = Date.parse(r.when_ts);
    if (isNaN(es)) continue;
    var ee = es + (Number(r.duration_min) || 45) * 60000;
    if (start < ee && es < end) return r; // overlap
  }
  return null;
}

/* ===========================================================
   DRIVER TIME BLOCKS (rhema_blocks) — the driver marks ranges
   (a day, or weeks at a time) as unavailable. Bookings that fall
   inside a block are rejected, same as a booking conflict.
   =========================================================== */
async function listBlocksSrv() {
  if (!CONFIG.supabaseUrl || !CONFIG.supabaseKey) return [];
  const url = CONFIG.supabaseUrl + '/rest/v1/rhema_blocks?select=*&order=start_ts.asc';
  const resp = await fetch(url, { headers: supaHeaders() });
  if (!resp.ok) return [];
  return resp.json().catch(function () { return []; });
}
async function addBlockSrv(b) {
  const url = CONFIG.supabaseUrl + '/rest/v1/rhema_blocks';
  const resp = await fetch(url, {
    method: 'POST',
    headers: Object.assign(supaHeaders(), { Prefer: 'return=representation' }),
    body: JSON.stringify({ start_ts: b.start_ts, end_ts: b.end_ts, reason: b.reason || null }),
  });
  if (!resp.ok) throw new Error('block save failed ' + resp.status);
  const rows = await resp.json().catch(function () { return []; });
  return rows[0] || null;
}
async function deleteBlockSrv(id) {
  const url = CONFIG.supabaseUrl + '/rest/v1/rhema_blocks?id=eq.' + encodeURIComponent(id);
  const resp = await fetch(url, { method: 'DELETE', headers: Object.assign(supaHeaders(), { Prefer: 'return=minimal' }) });
  if (!resp.ok) throw new Error('block delete failed ' + resp.status);
}
// Returns a blocking range that overlaps the requested time, or null.
async function findBlock(whenISO, durationMin) {
  if (!CONFIG.supabaseUrl || !CONFIG.supabaseKey || !whenISO) return null;
  const start = Date.parse(whenISO);
  if (isNaN(start)) return null;
  const end = start + (Number(durationMin) || 45) * 60000;
  const rows = await listBlocksSrv(); // blocks are few; fetch all and check overlap
  for (let i = 0; i < rows.length; i++) {
    const bs = Date.parse(rows[i].start_ts), be = Date.parse(rows[i].end_ts);
    if (isNaN(bs) || isNaN(be)) continue;
    if (start < be && bs < end) return rows[i];
  }
  return null;
}

// Save one booking/request into the rhema_bookings table.
async function saveBooking(b, source) {
  if (!CONFIG.supabaseUrl || !CONFIG.supabaseKey) {
    console.log('[DB skipped — no Supabase key] ->', source, b.id || '');
    return;
  }
  const row = {
    ref:        b.id || null,
    source:     source || 'website',
    status:     'new',
    name:       b.name || null,
    phone:      b.phone || null,
    email:      b.email || null,
    pickup:     b.pickup || null,
    dropoff:    b.dropoff || null,
    when_text:  b.when || null,
    passengers: (b.passengers != null ? String(b.passengers) : null),
    miles:      (b.miles != null && b.miles !== '' ? Number(b.miles) : null),
    price:      (b.price != null && b.price !== '' ? Number(b.price) : null),
    notes:      b.notes || null,
    payment_status: b.paymentStatus || null,
    payment_id:     b.paymentId || null,
    amount_cents:   (b.amountCents != null && b.amountCents !== '' ? Number(b.amountCents) : null),
    when_ts:        whenToISO(b.when),
    duration_min:   (b.durationMin != null && b.durationMin !== '' ? Number(b.durationMin) : estimateDurationSrv(b.miles)),
  };
  try {
    const resp = await fetch(CONFIG.supabaseUrl + '/rest/v1/rhema_bookings', {
      method: 'POST',
      headers: Object.assign(supaHeaders(), { Prefer: 'return=minimal' }),
      body: JSON.stringify(row),
    });
    if (!resp.ok) console.error('[Supabase save failed]', resp.status, await resp.text().catch(() => ''));
  } catch (err) {
    console.error('[Supabase save error]', String(err));
  }
}

// Read all bookings (newest first) for the dashboard.
async function listBookings() {
  if (!CONFIG.supabaseUrl || !CONFIG.supabaseKey) return [];
  const url = CONFIG.supabaseUrl +
    '/rest/v1/rhema_bookings?select=*&order=created_at.desc&limit=500';
  const resp = await fetch(url, { headers: supaHeaders() });
  if (!resp.ok) throw new Error('list failed ' + resp.status);
  return resp.json();
}

// Fetch one booking row by its database id (for capture/void on status change).
async function getBooking(id) {
  if (!CONFIG.supabaseUrl || !CONFIG.supabaseKey) return null;
  const url = CONFIG.supabaseUrl + '/rest/v1/rhema_bookings?id=eq.' +
    encodeURIComponent(id) + '&select=*&limit=1';
  const resp = await fetch(url, { headers: supaHeaders() });
  if (!resp.ok) return null;
  const rows = await resp.json().catch(() => []);
  return rows[0] || null;
}

// Patch arbitrary fields on a booking by id (status, payment_status, etc.).
async function patchBooking(id, fields) {
  if (!CONFIG.supabaseUrl || !CONFIG.supabaseKey) return;
  const url = CONFIG.supabaseUrl + '/rest/v1/rhema_bookings?id=eq.' + encodeURIComponent(id);
  const resp = await fetch(url, {
    method: 'PATCH',
    headers: Object.assign(supaHeaders(), { Prefer: 'return=minimal' }),
    body: JSON.stringify(fields),
  });
  if (!resp.ok) throw new Error('patch failed ' + resp.status);
}

// Update a booking's status by its database id.
async function updateBookingStatus(id, status) {
  if (!CONFIG.supabaseUrl || !CONFIG.supabaseKey) return;
  const url = CONFIG.supabaseUrl + '/rest/v1/rhema_bookings?id=eq.' + encodeURIComponent(id);
  const resp = await fetch(url, {
    method: 'PATCH',
    headers: Object.assign(supaHeaders(), { Prefer: 'return=minimal' }),
    body: JSON.stringify({ status: status }),
  });
  if (!resp.ok) throw new Error('update failed ' + resp.status);
}

/* ===========================================================
   WEBSITE BOOKING (confirmed) — "you're booked ✓"
   =========================================================== */
function buildMessages(b) {
  const priceTxt = b.price ? ('$' + b.price) : 'TBD';
  const driverSms =
    CONFIG.business + ': New booking ' + b.id + ' from ' + b.name +
    '. ' + (b.pickup || '?') + ' → ' + (b.dropoff || '?') +
    (b.when ? (' @ ' + b.when) : '') + '. Fare ' + priceTxt +
    '. Call ' + b.phone + '.';
  const emailSubject = 'New booking ' + b.id + ' — ' + b.name;
  const emailBody =
    'You have a new ride request.\n\n' +
    'Booking: ' + b.id + '\n' +
    'Customer: ' + b.name + '  (' + b.phone + ')\n' +
    (b.email ? ('Email: ' + b.email + '\n') : '') +
    'Pickup: ' + b.pickup + '\n' +
    'Drop-off: ' + b.dropoff + '\n' +
    'When: ' + (b.when || 'ASAP') + '\n' +
    (b.miles ? ('Distance: ~' + b.miles + ' mi\n') : '') +
    'Fare (flat): ' + priceTxt + '\n' +
    (b.notes ? ('Notes: ' + b.notes + '\n') : '') +
    '\n— ' + CONFIG.business;
  const clientSms =
    'Hi ' + (b.name ? b.name.split(' ')[0] : 'there') + ', ' + CONFIG.business +
    ' here ✓ Your ride ' + b.id + ' is booked: ' + (b.pickup || '?') +
    ' → ' + (b.dropoff || '?') + (b.when ? (' @ ' + b.when) : '') +
    '. Flat fare ' + priceTxt + '. Track your driver live: rhemarides.com/track?id=' + b.id +
    ' — we will text when the driver is on the way.';
  return { driverSms, emailSubject, emailBody, clientSms };
}

/* ===========================================================
   SPAM GUARD for the public website booking endpoints.
   Bots fill the booking form to pitch "free listings" etc. Each fake booking
   would text a fake number and alert the driver, so they are stopped here.
   - Honeypot + timing (website form only): the form sends `hp` (a hidden field
     real people never see) and `elapsedMs` (time since the page loaded).
     A filled honeypot, a missing/too-fast time, or a link in the notes is a bot:
     answer "ok" so it does not learn to retry, but save and send nothing.
   - Phone / address checks: answer 400 with a message the form shows the rider.
   - Rate limit: max 5 bookings per IP per hour, answered 429.
   The AI phone line uses /api/vapi and is not affected.
   =========================================================== */
const MIN_FORM_MS = 3000;
const RATE_MAX = 5;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const rateHits = new Map(); // ip -> [timestamps]

function clientIp(req) {
  // First X-Forwarded-For entry is the visitor (Render sits behind a proxy).
  // It can be spoofed, which only lets a bot dodge the limit; it never merges real riders.
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || (req.socket && req.socket.remoteAddress) || 'unknown';
}
function overRateLimit(ip) {
  const now = Date.now();
  const recent = (rateHits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  recent.push(now);
  rateHits.set(ip, recent);
  return recent.length > RATE_MAX;
}
function validPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  if (d.length !== 10) return false;
  if (/^[01]/.test(d)) return false;      // US area codes never start with 0 or 1 (catches 1000000000)
  if (/^(\d)\1+$/.test(d)) return false;  // 5555555555, 0000000000
  return true;
}
function validPlace(s) {
  s = String(s || '').trim();
  return s.length >= 3 && /[a-z]/i.test(s); // "-" or "04/01/2027" are not addresses
}
// Returns { silent: reason } for bots, { status, error } for bad input, or null when clean.
function spamCheck(req, b) {
  if (b.hp) return { silent: 'honeypot filled' };
  if (!(Number(b.elapsedMs) >= MIN_FORM_MS)) return { silent: 'no form timing / too fast' };
  if (/https?:\/\/|www\./i.test(String(b.notes || ''))) return { silent: 'link in notes' };
  if (!validPhone(b.phone)) return { status: 400, error: 'Please enter a valid 10-digit phone number so the driver can reach you.' };
  if (!validPlace(b.pickup) || !validPlace(b.dropoff)) return { status: 400, error: 'Please enter a full pickup and drop-off address.' };
  if (overRateLimit(clientIp(req))) return { status: 429, error: 'Too many booking requests from this connection. Please call or text (469) 949-1143.' };
  return null;
}
// Sends the response for a flagged booking. Returns true when the request was handled.
function rejectIfSpam(req, res, b) {
  const hit = spamCheck(req, b);
  if (!hit) return false;
  console.warn('spam guard:', hit.silent || hit.error, '| ip', clientIp(req), '| id', b.id || '-');
  if (hit.silent) res.json({ ok: true, id: b.id });
  else res.status(hit.status).json({ ok: false, error: hit.error });
  return true;
}

app.post('/api/booking', async (req, res) => {
  try {
    const b = req.body || {};
    if (rejectIfSpam(req, res, b)) return;
    // Overbooking guard: reject if the slot is already taken (any device / phone).
    const whenISO = whenToISO(b.when);
    if (whenISO) {
      const dur = (b.durationMin != null && b.durationMin !== '') ? Number(b.durationMin) : estimateDurationSrv(b.miles);
      const clash = await findConflict(whenISO, dur, b.id);
      if (clash) return res.status(409).json({ ok: false, error: 'That time slot was just booked. Please pick another time.' });
      const blocked = await findBlock(whenISO, dur);
      if (blocked) return res.status(409).json({ ok: false, error: 'The driver is unavailable at that time. Please pick another time.' });
    }
    const m = buildMessages(b);
    await saveBooking(b, 'website');
    await sendText(CONFIG.driverPhone, m.driverSms);
    await sendEmail(m.emailSubject, m.emailBody);
    if (b.phone) await sendText(b.phone, m.clientSms);
    res.json({ ok: true, id: b.id });
  } catch (err) {
    console.error('booking notify failed:', err);
    res.status(500).json({ ok: false, error: String(err) });
  }
});

/* ===========================================================
   PAY + BOOK (Square) — rider pays upfront; card is HELD.
   Body: { ...booking fields, sourceId, amountCents }
   1) authorize (hold) the card via Square
   2) if the hold succeeds, save the booking + notify the driver
   3) money is captured later, when the ride is marked complete
   =========================================================== */
app.post('/api/pay-and-book', async (req, res) => {
  try {
    const b = req.body || {};
    const sourceId = b.sourceId;
    const amountCents = Number(b.amountCents || 0);
    if (!squareOn()) return res.status(503).json({ ok: false, error: 'payments not configured' });
    if (!sourceId || !amountCents) return res.status(400).json({ ok: false, error: 'card and amount required' });
    if (rejectIfSpam(req, res, b)) return; // before the card is ever held

    // Overbooking guard runs BEFORE the card is charged, so a taken slot never bills the rider.
    const whenISO = whenToISO(b.when);
    if (whenISO) {
      const dur = (b.durationMin != null && b.durationMin !== '') ? Number(b.durationMin) : estimateDurationSrv(b.miles);
      const clash = await findConflict(whenISO, dur, b.id);
      if (clash) return res.status(409).json({ ok: false, error: 'That time slot was just booked. Please pick another time. Your card was not charged.' });
      const blocked = await findBlock(whenISO, dur);
      if (blocked) return res.status(409).json({ ok: false, error: 'The driver is unavailable at that time. Please pick another time. Your card was not charged.' });
    }

    const auth = await squareAuthorize({
      sourceId: sourceId,
      amountCents: amountCents,
      ref: b.id || 'ride',
      note: CONFIG.business + ' ride ' + (b.id || '') + ' — ' + (b.pickup || '?') + ' to ' + (b.dropoff || '?'),
    });
    if (!auth.ok) return res.status(402).json({ ok: false, error: auth.error || 'card was declined' });

    // Payment is held — record it on the booking and alert the driver.
    b.paymentId = auth.paymentId;
    b.paymentStatus = 'authorized';
    b.amountCents = amountCents;
    const m = buildMessages(b);
    await saveBooking(b, b.source ? String(b.source).toLowerCase() : 'website');
    await sendText(CONFIG.driverPhone, 'PAID (held): ' + m.driverSms);
    await sendEmail('PAID · ' + m.emailSubject, 'Payment is held on the rider\'s card and will be captured when you complete the ride.\n\n' + m.emailBody);
    if (b.phone) await sendText(b.phone, m.clientSms + ' Your card is held and only charged once your ride is completed.');
    res.json({ ok: true, id: b.id, paymentId: auth.paymentId });
  } catch (err) {
    console.error('pay-and-book failed:', err);
    res.status(500).json({ ok: false, error: String(err) });
  }
});

/* ===========================================================
   RIDE REQUEST (unconfirmed) — from the AI phone line.
   Michael gets the details and TEXTS THE RIDER BACK to confirm.
   =========================================================== */
function buildRequestMessages(b) {
  const estTxt = b.price ? ('~$' + b.price + ' flat (est.)') : 'TBD';
  const driverSms =
    CONFIG.business + ' — NEW PHONE REQUEST ' + b.id + ' (please confirm): ' +
    b.name + ' ' + (b.phone || '') + '. ' + (b.pickup || '?') + ' → ' +
    (b.dropoff || '?') + (b.when ? (' @ ' + b.when) : ' (ASAP)') +
    '. Est ' + estTxt + '. Text them back to confirm.';
  const emailSubject = 'Phone ride REQUEST ' + b.id + ' — ' + b.name + ' (confirm needed)';
  const emailBody =
    'A caller left a ride request through the AI phone line.\n' +
    'ACTION: text the rider back to confirm the trip and the flat rate.\n\n' +
    'Request: ' + b.id + '\n' +
    'Caller: ' + b.name + '  (' + (b.phone || 'no number given') + ')\n' +
    'Pickup: ' + (b.pickup || '?') + '\n' +
    'Drop-off: ' + (b.dropoff || '?') + '\n' +
    'When: ' + (b.when || 'ASAP') + '\n' +
    (b.passengers ? ('Passengers: ' + b.passengers + '\n') : '') +
    (b.miles ? ('Distance: ~' + b.miles + ' mi\n') : '') +
    'Estimated flat fare: ' + estTxt + '\n' +
    (b.notes ? ('Notes: ' + b.notes + '\n') : '') +
    '\n— ' + CONFIG.business + ' (AI phone line)';
  const clientSms =
    'Hi ' + (b.name ? b.name.split(' ')[0] : 'there') + ', thanks for calling ' +
    CONFIG.business + '! We have your ride request (' + b.id + '). Michael will text ' +
    'you shortly to confirm the trip and your flat rate.';
  return { driverSms, emailSubject, emailBody, clientSms };
}

// Take a ride REQUEST, notify the driver, acknowledge the rider. Returns the id + estimate.
async function handleRideRequest(raw) {
  const b = Object.assign({}, raw);
  b.id = b.id || genId('R');
  if (!b.price && b.miles) b.price = quoteForMiles(b.miles).price; // estimate only
  const m = buildRequestMessages(b);
  await saveBooking(b, 'phone');
  await sendText(CONFIG.driverPhone, m.driverSms);
  await sendEmail(m.emailSubject, m.emailBody);
  if (b.phone) await sendText(b.phone, m.clientSms);
  return { id: b.id, price: b.price || null };
}

// Plain (non-Vapi) request shape — useful for testing.
// Locked to the dashboard token: it saves a booking and sends real texts/email,
// so it must not be open to the public (the website uses /api/booking, the phone line /api/vapi).
app.post('/api/request', async (req, res) => {
  if (!tokenOk(req)) {
    console.warn('blocked /api/request without dashboard token | ip', clientIp(req));
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  try {
    const out = await handleRideRequest(req.body || {});
    res.json({ ok: true, ...out });
  } catch (err) {
    console.error('request failed:', err);
    res.status(500).json({ ok: false, error: String(err) });
  }
});

/* ===========================================================
   VAPI WEBHOOK — the AI phone line calls this.
   Handles two custom tools:
     • quote_fare          { miles }                         -> speak the flat band
     • submit_ride_request { name, phone, pickup, dropoff,
                             when, passengers, miles, notes } -> notify Michael
   Returns Vapi's expected  { results: [{ toolCallId, result }] }
   =========================================================== */
function normalizeToolCall(tc) {
  const fn = tc.function || tc;
  let args = fn.arguments;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch (_) { args = {}; } }
  return {
    id: tc.id || tc.toolCallId || (fn && fn.id) || '',
    name: fn.name || tc.name || '',
    args: args || {},
  };
}

app.post('/api/vapi', async (req, res) => {
  try {
    const msg = (req.body && req.body.message) || {};
    const calls = msg.toolCallList || msg.toolCalls || [];

    // Caller ID from the Vapi call, as a fallback when the AI didn't capture the phone.
    const callerNumber =
      (msg.call && msg.call.customer && msg.call.customer.number) ||
      (msg.customer && msg.customer.number) ||
      (msg.call && msg.call.from) || null;

    const results = [];

    for (const rawCall of calls) {
      const c = normalizeToolCall(rawCall);
      let result;

      if (c.name === 'quote_fare') {
        const band = quoteForMiles(c.args.miles);
        const range = band.maxMiles === Infinity ? '40+ miles' : ('up to ' + band.maxMiles + ' miles');
        result = 'The flat rate for a trip ' + range + ' is about $' + band.price +
                 '. Michael confirms the exact flat rate when he texts you back.';
      } else if (c.name === 'submit_ride_request') {
        // Tolerate mis-labeled fields from the assistant (e.g. "Drop-off", "Passengers",
        // "name.") by mapping common variants onto the keys the notifier expects.
        const a = c.args;
        a.name     = a.name     || a['name.'] || a.fullName || a.customer || '';
        a.dropoff  = a.dropoff  || a['Drop-off'] || a.dropOff || a.destination || a.dropoff_location || '';
        a.pickup   = a.pickup   || a.Pickup || a.pickup_location || '';
        a.passengers = a.passengers || a.Passengers || '';

        // Only trust a phone value that actually looks like a number; otherwise use caller ID.
        const digits = String(a.phone || '').replace(/\D/g, '');
        if (digits.length < 10) a.phone = callerNumber || '';
        if (!a.name) a.name = 'Caller';

        const out = await handleRideRequest(a);
        result = 'Got it — request ' + out.id + ' has been sent to Michael. ' +
                 'He will text the caller shortly to confirm the ride' +
                 (out.price ? (' and the flat rate, about $' + out.price + '.') : '.');
      } else {
        result = 'Unknown tool: ' + c.name;
      }

      results.push({ toolCallId: c.id, result });
    }

    res.json({ results });
  } catch (err) {
    console.error('vapi webhook failed:', err);
    res.status(500).json({ results: [{ toolCallId: '', result: 'Sorry, something went wrong saving that request.' }] });
  }
});

/* ===========================================================
   DASHBOARD DATA — the driver dashboard reads/writes here.
   Protected by a shared token (?token=...).
   =========================================================== */
function tokenOk(req) {
  if (!CONFIG.dashToken) return true; // no token configured = open
  const t = (req.query && req.query.token) || (req.body && req.body.token) || '';
  return t === CONFIG.dashToken;
}

app.get('/api/bookings', async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ ok: false, error: 'bad token' });
  try {
    const bookings = await listBookings();
    res.json({ ok: true, bookings });
  } catch (err) {
    console.error('list bookings failed:', err);
    res.status(500).json({ ok: false, error: String(err) });
  }
});

app.post('/api/bookings/update', async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ ok: false, error: 'bad token' });
  try {
    const b = req.body || {};
    if (!b.id || !b.status) return res.status(400).json({ ok: false, error: 'id and status required' });

    // If this booking has a held Square payment, capture or void it on status change.
    let payMsg = null;
    if (squareOn()) {
      const row = await getBooking(b.id);
      const pid = row && row.payment_id;
      const pstat = row && row.payment_status;
      if (pid && pstat === 'authorized') {
        if (b.status === 'Completed') {
          await squareComplete(pid);
          await patchBooking(b.id, { payment_status: 'captured' });
          payMsg = 'captured';
        } else if (b.status === 'Declined' || b.status === 'Cancelled') {
          await squareCancel(pid);
          await patchBooking(b.id, { payment_status: 'voided' });
          payMsg = 'voided';
        }
      }
    }

    await updateBookingStatus(b.id, b.status);
    res.json({ ok: true, payment: payMsg });
  } catch (err) {
    console.error('update booking failed:', err);
    res.status(500).json({ ok: false, error: String(err) });
  }
});

/* Driver time blocks (token-gated, used by the dashboard) */
app.get('/api/blocks', async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ ok: false, error: 'bad token' });
  try {
    const blocks = await listBlocksSrv();
    res.json({ ok: true, blocks });
  } catch (err) {
    console.error('list blocks failed:', err);
    res.status(500).json({ ok: false, error: String(err) });
  }
});

app.post('/api/blocks', async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ ok: false, error: 'bad token' });
  try {
    const b = req.body || {};
    if (!b.start_ts || !b.end_ts) return res.status(400).json({ ok: false, error: 'start_ts and end_ts required' });
    const row = await addBlockSrv(b);
    res.json({ ok: true, block: row });
  } catch (err) {
    console.error('add block failed:', err);
    res.status(500).json({ ok: false, error: String(err) });
  }
});

app.post('/api/blocks/delete', async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ ok: false, error: 'bad token' });
  try {
    const b = req.body || {};
    if (!b.id) return res.status(400).json({ ok: false, error: 'id required' });
    await deleteBlockSrv(b.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('delete block failed:', err);
    res.status(500).json({ ok: false, error: String(err) });
  }
});

app.get('/health', (_req, res) => res.json({ ok: true, service: 'rhema-notify' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Rhema Rides notify server on :' + PORT));
