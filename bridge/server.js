'use strict';
/*
 * Pick Check bridge
 * -----------------
 * Small always-on server that:
 *   1. logs into Cultivera Pro with its own user account,
 *   2. exposes GET /api/order/<orderNo> -> normalized pick list (lines + lot barcodes + units),
 *   3. serves the Pick Check gun app (../pickcheck.html) on the same origin.
 *
 * Zero dependencies. Needs Node.js 18 or newer (built-in fetch).
 * Config lives in bridge/config.json (copy config.example.json).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = __dirname;
const CONFIG_PATH = process.env.PICKCHECK_CONFIG || path.join(ROOT, 'config.json');
const APP_HTML = path.join(ROOT, '..', 'pickcheck.html');

// ---------------------------------------------------------------- config
function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    fail('Missing bridge\\config.json.\nCopy config.example.json to config.json and fill in the Cultivera login.');
  }
  let c;
  try { c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
  catch (e) { fail('config.json is not valid JSON: ' + e.message); }
  if (!c.cultiveraUsername || !c.cultiveraPassword) fail('config.json needs "cultiveraUsername" and "cultiveraPassword".');
  const out = Object.assign({ port: 8080, apiBase: 'https://api-wa.cultiverapro.com/api', accessKey: '', appPassword: '', cacheSeconds: 20, pickerName: 'Picker' }, c);
  // updates.auto: "idle" (default) installs a pending update within ~10 min of a push once the gun has been idle 15 min;
  //               "hour" installs only at updates.autoHour; "manual" only via the reports page.
  out.updates = Object.assign({ repo: '', branch: 'main', token: '', autoHour: null, auto: 'idle', idleMinutes: 15 }, c.updates || {});
  if (out.updates.autoHour != null && !(c.updates && c.updates.auto)) out.updates.auto = 'hour';
  // ERP link: mark the order "Picked" on production.oleumlabs.com/sales/deliveries when the gun completes it.
  out.erp = Object.assign({
    enabled: false, email: '', password: '', markOn: 'complete', crmTables: 'auto',
    mainUrl: 'https://kzpgmyqcpnyjtswfelty.supabase.co',
    mainAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt6cGdteXFjcG55anRzd2ZlbHR5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU3NzM2NDYsImV4cCI6MjA5MTM0OTY0Nn0.5bjb12avK7leOCQpZeJPEYH7pYZkufqwwJE4CDLrx-c',
    crmUrl: 'https://jbnnajhsedncqtaeuyok.supabase.co',
    crmAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Impibm5hamhzZWRuY3F0YWV1eW9rIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzkyMTA5MzUsImV4cCI6MjA5NDc4NjkzNX0.1M_yPKsOoCUkjKAsIk40BxcKlqNrNPbLNOJoNnRqgD4',
  }, c.erp || {});
  // Shortage notifications by email. Any SMTP mailbox works; simplest is a Gmail address with an "app password".
  out.notify = Object.assign({ enabled: false, host: 'smtp.gmail.com', port: 465, user: '', password: '', from: '', to: '' }, c.notify || {});
  // Daily manifest run (Mon-Thu): manifest, invoice and email the next pickup day's orders through the Hub.
  // mode: "preview" (default: emails what it WOULD do and files nothing), "live", or "off".
  // Times follow the office routines: regular orders leave 08:00 and arrive 17:00 on the card's delivery date; sample orders
  // use 10:00 for both, and a sample card with no delivery date arrives sampleArrivalDays after the pickup day.
  // vehicles: the usual Cultivera vehicle id of an in-house driver, used only when the delivery card has no vehicle.
  out.manifest = Object.assign({ mode: 'preview', hour: 14, minute: 0, departure: '08:00', arrival: '17:00', sampleDeparture: '10:00', sampleArrival: '10:00', sampleArrivalDays: 7,
    fallbackEmail: 'info@oleumlabs.com', fallbackPhone: '0000000000',
    vehicles: { 'justin marsh': 18, 'nate park': 27, 'mariah kerrihard': 33, 'maleah gregg': 5, 'brian matlock': 6 } }, c.manifest || {});
  if (!/^(off|preview|live)$/.test(out.manifest.mode)) out.manifest.mode = 'preview';
  // Morning CCRS manifest check (Mon-Thu): re-submit CCRS data for manifested orders whose CCRS manifest never arrived.
  // mode: "preview" (default: reports what is missing, re-submits nothing), "live", or "off".
  out.countNeedsScan = c.countNeedsScan === true;   // the gun refuses a typed count until a label from the lot was scanned (switch on /admin; off until turned on)
  out.ccrs = Object.assign({ mode: 'preview', hour: 6, minute: 0, recheckMinutes: 90, inbox: 'info@oleumlabs.com', maxPerRun: 30 }, c.ccrs || {});
  if (!/^(off|preview|live)$/.test(out.ccrs.mode)) out.ccrs.mode = 'preview';
  // Slot map (/slots): use = pick lists read their locations from the slot map instead of the Inventory Key workbook
  // (off until switched on). A slot never empties by itself: a lot that sells out stays in it, marked sold out, until a
  // person takes it out.
  out.slotMap = Object.assign({ use: false }, c.slotMap || {});
  // report = the weekly email of lots in a slot that clients cannot order (day 1 = Monday, bridge PC time).
  out.slotMap.report = Object.assign({ on: true, day: 1, hour: 7, minute: 0 }, out.slotMap.report || {});
  // audit = when the day's audit findings are emailed (bridge PC time), and under how many units a lot has to be counted.
  out.slotMap.audit = Object.assign({ hour: 17, minute: 0, countUnder: 10 }, out.slotMap.audit || {});
  return out;
}
function saveConfigPatch(patch) {
  // Merge a partial object into config.json on disk (used by the settings form on the reports page).
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  for (const [k, v] of Object.entries(patch)) raw[k] = (v && typeof v === 'object' && !Array.isArray(v)) ? Object.assign({}, raw[k] || {}, v) : v;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(raw, null, 2) + '\n');
  return raw;
}
function fail(msg) { console.error('\n' + msg + '\n'); process.exit(1); }
const cfg = loadConfig();

// ---------------------------------------------------------------- logging
const ts = () => new Date().toLocaleTimeString();
const log = (...a) => console.log(ts(), ...a);
let lastError = null;
const STARTED_AT = new Date().toISOString();

// ---------------------------------------------------------------- item locations (optional spreadsheet)
const locations = require('./locations.js').create(cfg.locations, log);

// ---------------------------------------------------------------- Cultivera session
let token = null;
let tokenExp = 0;

function jwtExpiry(t) {
  try {
    const payload = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8'));
    return (payload.exp || 0) * 1000;
  } catch { return 0; }
}

// Node reports every network problem as "fetch failed"; surface the real cause (DNS, timeout, reset...).
function describeNetworkError(e) {
  const code = e && e.cause && (e.cause.code || e.cause.message);
  const why = code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? 'DNS lookup failed (no internet?)'
    : code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' ? 'connection timed out'
    : code === 'ECONNRESET' ? 'connection reset'
    : code === 'ECONNREFUSED' ? 'connection refused'
    : code ? String(code) : (e && e.message) || 'unknown error';
  return 'Cannot reach Cultivera: ' + why + '. Check this PC\'s internet connection; the bridge will keep retrying.';
}

async function login() {
  let res;
  try {
    res = await fetch(cfg.apiBase + '/v1/auth/sign-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        username: cfg.cultiveraUsername,
        password: cfg.cultiveraPassword,
        utcOffset: -new Date().getTimezoneOffset(),   // minutes east of UTC, same as moment().utcOffset()
      }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    const err = httpError(503, describeNetworkError(e)); err.network = true; throw err;
  }
  if (!res.ok) {
    throw httpError(502, 'Cultivera login failed (HTTP ' + res.status + '). Check cultiveraUsername / cultiveraPassword in config.json.');
  }
  const data = await res.json();
  if (data.MustAcceptTc) {
    throw httpError(502, 'This Cultivera account must accept updated Terms & Conditions. Log in once in a browser as ' + cfg.cultiveraUsername + ', accept them, then restart the bridge.');
  }
  if (!data.Token) throw httpError(502, 'Cultivera login returned no token.');
  token = data.Token;
  tokenExp = jwtExpiry(token);
  lastError = null;
  log('Logged into Cultivera as ' + cfg.cultiveraUsername + ' (session good until ' + new Date(tokenExp).toLocaleString() + ')');
}

async function ensureToken() {
  const soon = Date.now() + 15 * 60 * 1000;
  if (!token || tokenExp < soon) await login();
  return token;
}

async function api(pathname, opts = {}, retry = true) {
  const t = await ensureToken();
  let res;
  try {
    res = await fetch(cfg.apiBase + pathname, {
      ...opts,
      headers: { Authorization: 'Bearer ' + t, Accept: 'application/json', ...(opts.headers || {}) },
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) { throw httpError(503, describeNetworkError(e)); }
  if (res.status === 401 && retry) { token = null; return api(pathname, opts, false); }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw httpError(res.status === 404 ? 404 : 502, 'Cultivera returned HTTP ' + res.status + ' for ' + pathname + (body ? ': ' + body.slice(0, 200) : ''));
  }
  return res.json();
}

// Pickups that left with something unfinished (not released, or the Hub mark failed) are emailed to the office: one
// email per burst, sent once the gun has been quiet for 25 seconds, so a whole driver's load makes one email.
const pickupPending = { list: [], by: '', timer: null };
function pickupProblems(by, bad) {
  if (!bad.length) return;
  pickupPending.list.push(...bad); pickupPending.by = by;
  clearTimeout(pickupPending.timer);
  pickupPending.timer = setTimeout(() => {
    const list = pickupPending.list.splice(0);
    notify.send('Pickup: ' + list.length + ' order' + (list.length > 1 ? 's' : '') + ' left the facility with something unfinished',
      ['Marked as picked up on the gun by ' + pickupPending.by + ' at ' + new Date().toLocaleString() + '.', '',
        ...list.map(r => 'ORD-' + r.orderNo + (r.customer ? ' (' + r.customer + ')' : '') + '\n   Hub:       ' + r.hub.message + '\n   Cultivera: ' + r.release.message), '',
        'Orders that were not released still need "Release Order" in the Hub or Cultivera once they are invoiced.', '', '— Oleum Orders (Pick Check bridge)'].join('\n')).catch(() => {});
  }, 25000);
}
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const it = items[i++]; await fn(it); } })); }
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

// ---------------------------------------------------------------- order lookup
const num = v => (v == null ? 0 : Number(v));
const uniq = arr => [...new Set(arr.filter(x => x != null && String(x).trim() !== '').map(x => String(x).trim()))];

const cache = new Map(); // orderNo -> {at, data}

async function getOrder(orderNoRaw, fresh) {
  const orderNo = String(orderNoRaw).replace(/\D/g, '');
  if (!orderNo) throw httpError(400, 'Order number must be numeric (e.g. 15537).');

  const hit = cache.get(orderNo);
  if (!fresh && hit && Date.now() - hit.at < cfg.cacheSeconds * 1000) return hit.data;

  const look = await api('/v1/orders/get-order-by-number/' + orderNo).catch(e => {
    if (e.status === 404) throw httpError(404, 'Order ' + orderNo + ' was not found in Cultivera.');
    throw e;
  });
  if (!look || !look.Id) throw httpError(404, 'Order ' + orderNo + ' was not found in Cultivera.');

  const pl = await api('/v1/fulfillment/order-pick-list/' + look.Id);
  const products = pl.PickProducts || [];
  if (locations) await locations.ensure();

  const lines = products.map(p => ({
    itemId: p.OrderItemId,
    name: p.ProductName || ('Product ' + p.ProductId),
    type: p.ProductType || p.ProductCategory || p.ProductTypeName || '',
    strain: p.ProductStrain || '',
    size: p.ProductPackageSize || '',
    qty: num(p.Units),
    allocated: num(p.UnitsAllocated),
    sample: !!p.IsSample,
    allocs: (p.Allocations || []).map(a => ({
      barcodes: uniq([a.Barcode, a.SublottedInventoryBarcode, a.UseAltTSID ? a.AltTSID : null]),
      qty: num(a.UnitsAllocated),
      location: [a.Room, a.Aisle, a.Shelf, a.Bin].filter(Boolean).join(' / '),
    })).filter(a => a.qty > 0 && a.barcodes.length),
  }));

  // Merge spreadsheet locations: by lot barcode when the sheet has it, else by product name (+ type), else the product line.
  if (cfg.slotMap.use) slots.applyTo(lines);
  else if (locations) for (const l of lines) {
    const hit = locations.lookup(l);
    if (!hit) continue;
    l.location = hit.line || '';
    l.locationSource = hit.source;
    for (const a of l.allocs) a.location = hit.lots[a.barcodes[0]] || hit.byName || a.location;   // a lot not on the sheet by barcode shows the slot its name points to
  }

  const data = {
    id: look.Id,
    orderNo: Number(pl.OrderNo || orderNo),
    customer: (products[0] && products[0].ClientTradename) || '',
    status: pl.Status || '',
    cancelled: !!look.IsCanceled,
    released: !!pl.Released,
    lines,
    history: orderHistory(orderNo),   // what the gun already reported for this order (so progress survives a device/browser change)
    fetchedAt: new Date().toISOString(),
  };
  cache.set(orderNo, { at: Date.now(), data });
  return data;
}

// ---------------------------------------------------------------- open orders (allocated, waiting to be picked) + lot index
let openCache = { at: 0, list: [] };
const pickCache = new Map();   // orderId -> {at, data}   (raw pick-list responses, for the lot index)

async function openOrders() {
  if (Date.now() - openCache.at < 45 * 1000) return openCache.list;
  const body = {
    Page: { Skip: 0, Take: 200, Sort: [{ field: 'EstimateDeliveryDate', dir: 'asc' }], HasSortInfo: true },
    ShowSubmitted: true, ShowPartiallySublotted: true, ShowSublotted: true, ShowManifested: false, ShowQuarantined: false, ShowInvoiced: false,
    ShowBackorders: false, ShowOnlyNonCannabis: false, HideNonSamplesOnly: false, HideSamplesOnly: false, HideReleased: false, HideCancelled: true, PartnerName: '',
  };
  const res = await api('/v1/fulfillment/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const list = (res.Data || []).filter(o => !o.IsCanceled && !o.IsCancelled).map(o => ({
    id: o.OrderId, orderNo: o.OrderNo, customer: o.Tradename || '', status: o.Status || '', deliveryDate: o.EstimateDeliveryDate || null,
    samplesOnly: !!o.IsAllSample, ready: /sublotted/i.test(o.Status) && !/partial/i.test(o.Status),
  }));
  openCache = { at: Date.now(), list };
  return list;
}

async function rawPickList(id) {
  const hit = pickCache.get(id);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.data;
  const data = await api('/v1/fulfillment/order-pick-list/' + id);
  pickCache.set(id, { at: Date.now(), data });
  return data;
}

// Which open orders have this lot barcode allocated? (Scanning a package or lot tag on the home screen finds its order.)
async function findByLot(barcodeRaw) {
  const d = String(barcodeRaw).replace(/\D/g, '');
  if (d.length < 6) throw httpError(400, 'Scan a lot barcode (at least 6 digits).');
  const orders = (await openOrders()).filter(o => o.ready || /partial/i.test(o.status));
  const matches = [];
  await Promise.all(orders.map(async o => {
    try {
      const pl = await rawPickList(o.id);
      for (const p of pl.PickProducts || []) for (const a of p.Allocations || []) {
        const codes = [a.Barcode, a.SublottedInventoryBarcode, a.AltTSID].filter(Boolean).map(x => String(x).replace(/\D/g, ''));
        if (codes.some(c => c === d || (d.length >= 8 && c.endsWith(d)))) { matches.push({ ...o, product: p.ProductName, units: num(a.UnitsAllocated) }); return; }
      }
    } catch (e) { /* skip an order we cannot read */ }
  }));
  return matches;
}

async function searchOrders(q) {
  const res = await api('/v1/orders/find-order-numbers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'SearchKey=' + encodeURIComponent(q),
  });
  return (Array.isArray(res) ? res : []).map(r => ({
    orderNo: r.OrderNo, customer: r.ClientTradeName || '', deliveryDate: r.DeliveryDate || null, cancelled: !!r.IsCancelled,
  }));
}

// ---------------------------------------------------------------- pick event log (CSV per day)
const DATA_DIR = path.join(ROOT, 'data');
const REPORTS_HTML = path.join(ROOT, 'reports.html');
const CSV_HEADER = ['timestamp', 'picker', 'orderNo', 'customer', 'event', 'product', 'lot', 'before', 'after', 'target', 'detail'];
let lastEventAt = 0;   // when the gun last reported activity (used to avoid updating mid-pick)
const EVENT_TYPES = new Set(['order_loaded', 'order_refreshed', 'scan_ok', 'scan_rejected', 'count_set', 'line_short', 'line_unshort', 'line_reset', 'order_complete', 'order_short', 'order_verified', 'order_issues', 'order_cleared', 'label_checked']);
// (the bridge itself also writes 'erp_marked' / 'erp_failed' / 'email_sent' / 'email_failed' rows; those never come from the gun)

const pad = n => String(n).padStart(2, '0');
const localDay = ts => { const d = new Date(ts); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const csvCell = v => { const s = v == null ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const clip = (v, n) => (v == null ? '' : String(v).slice(0, n));

function appendEvents(events) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const byDay = {};
  for (const e of events) (byDay[localDay(e.ts)] ||= []).push(e);
  for (const [day, evs] of Object.entries(byDay)) {
    const file = path.join(DATA_DIR, 'picks-' + day + '.csv');
    const fresh = !fs.existsSync(file);
    const rows = evs.map(e => [new Date(e.ts).toISOString(), e.picker, e.orderNo, e.customer, e.event, e.product, e.lot, e.before, e.after, e.target, e.detail].map(csvCell).join(','));
    fs.appendFileSync(file, (fresh ? CSV_HEADER.join(',') + '\n' : '') + rows.join('\n') + '\n');
  }
}

function sanitizeEvents(list) {
  if (!Array.isArray(list)) throw httpError(400, 'events must be an array');
  if (list.length > 500) throw httpError(400, 'too many events in one post (max 500)');
  return list.map(e => {
    const ts = typeof e.ts === 'number' ? e.ts : Date.parse(e.ts);
    if (!ts || !EVENT_TYPES.has(e.event)) throw httpError(400, 'bad event: ' + JSON.stringify(e).slice(0, 120));
    return {
      ts, picker: clip(e.picker, 60) || cfg.pickerName, orderNo: clip(e.orderNo, 12), customer: clip(e.customer, 80), event: e.event,
      product: clip(e.product, 120), lot: clip(e.lot, 40), before: num(e.before), after: num(e.after), target: num(e.target), detail: clip(e.detail, 200),
    };
  });
}

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function readEvents(from, to) {
  if (!fs.existsSync(DATA_DIR)) return [];
  const out = [];
  for (const f of fs.readdirSync(DATA_DIR).sort()) {
    const m = f.match(/^picks-(\d{4}-\d{2}-\d{2})\.csv$/);
    if (!m || m[1] < from || m[1] > to) continue;
    const rows = parseCsv(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
    const hdr = rows.shift() || [];
    for (const r of rows) {
      if (r.length < 5) continue;
      const o = {}; hdr.forEach((h, i) => { o[h] = r[i] == null ? '' : r[i]; });
      o.before = num(o.before); o.after = num(o.after); o.target = num(o.target);
      out.push(o);
    }
  }
  return out;
}

// Everything on file about one order, for the search box on the reports page. q is an order number, or part of a store
// name (then the matching orders are listed, newest first, and a single match is opened straight away). Reads every day's
// log, but only parses the days whose file mentions the search text.
function orderLog(q) {
  q = String(q || '').trim();
  const digits = q.replace(/^ord\s*-?\s*/i, '');
  const byNumber = /^\d{3,}$/.test(digits), needle = (byNumber ? digits : q).toLowerCase();
  if (needle.length < 2) return { query: q, orders: [] };
  const hits = [];
  if (fs.existsSync(DATA_DIR)) for (const f of fs.readdirSync(DATA_DIR).sort()) {
    if (!/^picks-\d{4}-\d{2}-\d{2}\.csv$/.test(f)) continue;
    const text = fs.readFileSync(path.join(DATA_DIR, f), 'utf8');
    if (!text.toLowerCase().includes(needle)) continue;
    const rows = parseCsv(text), hdr = rows.shift() || [];
    for (const r of rows) {
      if (r.length < 5) continue;
      const o = {}; hdr.forEach((h, i) => { o[h] = r[i] == null ? '' : r[i]; });
      if (byNumber ? String(o.orderNo) !== digits : !String(o.customer || '').toLowerCase().includes(needle)) continue;
      o.before = num(o.before); o.after = num(o.after); o.target = num(o.target);
      hits.push(o);
    }
  }
  const nos = [...new Set(hits.map(e => String(e.orderNo)).filter(Boolean))];
  const orders = nos.map(no => { const ev = hits.filter(e => String(e.orderNo) === no); return { orderNo: no, customer: (ev.find(e => e.customer) || {}).customer || '', first: ev[0].timestamp, last: ev[ev.length - 1].timestamp, events: ev.length }; })
    .sort((a, b) => String(b.last).localeCompare(String(a.last)));
  if (nos.length !== 1) return { query: q, orders: orders.slice(0, 60) };
  // One order. A store-name search only collected the rows that carry the store name, so read the order again by number.
  if (!byNumber) return orderLog(nos[0]);
  const events = hits.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
  // Per line: how its quantity was confirmed. A count typed in with no label scanned is the one to look at.
  const lines = new Map();
  for (const e of events) {
    if (!e.product || !/^(scan_ok|label_checked|count_set|line_short|line_unshort|line_reset|override_requested|override_allowed|override_refused)$/.test(e.event)) continue;
    const k = e.product + '|' + e.lot;
    const l = lines.get(k) || { product: e.product, lot: e.lot, target: 0, scans: 0, typed: 0, checks: 0, allowed: false, firstAt: e.timestamp, lastAt: e.timestamp, picker: e.picker, counted: null, short: null, notes: [] };
    lines.set(k, l); l.lastAt = e.timestamp; if (e.target) l.target = e.target; if (e.picker && e.picker !== 'office' && e.picker !== 'bridge') l.picker = e.picker;
    if (e.event === 'scan_ok') { if (/typed by hand/.test(e.detail || '')) l.typed++; else l.scans++; }
    else if (e.event === 'label_checked') l.checks++;
    else if (e.event === 'override_requested') l.notes.push('office asked for a count without a scan');
    else if (e.event === 'override_allowed') { l.allowed = true; l.notes.push('office allowed it'); }
    else if (e.event === 'override_refused') l.notes.push('office refused');
    else if (e.event === 'count_set') l.counted = { at: e.timestamp, from: e.before, to: e.after, scansBefore: l.scans + l.checks, override: /office override/.test(e.detail || ''), noScan: /no label scanned/.test(e.detail || '') };
    else if (e.event === 'line_short') l.short = { at: e.timestamp, found: e.before, of: e.target };
    else if (e.event === 'line_unshort') { l.short = null; l.notes.push(e.picker === 'office' ? 'shortage cleared by the office' : 'units found later'); }
    else if (e.event === 'line_reset') { l.scans = 0; l.counted = null; l.short = null; l.notes.push('line reset'); }
  }
  for (const l of lines.values()) {
    // Before the gun required a scan (Dec 2026) it did not record a scan that only opened the count pad, so an old count with
    // no scan on record may still have had one; hence "no label scan on record".
    l.how = l.short ? 'declared short' : l.counted ? (l.counted.override ? 'count typed, allowed by the office (no label scanned)' : l.counted.scansBefore ? 'label scanned, then count typed' : l.counted.noScan ? 'count typed, NO label scanned' : 'count typed, no label scan on record')
      : l.scans ? 'every unit scanned' : l.typed ? 'lot number typed by hand for every unit' : 'no pick recorded';
    if (l.typed && (l.scans || l.counted)) l.notes.push(l.typed + ' entered by typing the lot number');
    l.flag = !l.short && ((!!l.counted && (!l.counted.scansBefore || l.counted.override)) || (!l.counted && !l.scans && l.typed > 0));
    l.at = l.counted ? l.counted.at : l.short ? l.short.at : l.lastAt;
  }
  return { query: q, orders, order: { orderNo: digits, customer: orders[0].customer, first: orders[0].first, last: orders[0].last }, lines: [...lines.values()].sort((a, b) => String(a.at).localeCompare(String(b.at))), events };
}

function buildStats(events) {
  const days = {}, orders = {};
  const dayRec = d => days[d] ||= { day: d, ordersStarted: new Set(), ordersVerified: new Set(), units: 0, scans: 0, rejected: 0, counts: 0, shorts: 0 };
  for (const e of events) {
    if (/^(erp_|email_|pickup_|cultivera_)/.test(e.event)) continue;   // bridge bookkeeping (Hub marks, emails, pickups), not picking
    const t = Date.parse(e.timestamp);
    const d = dayRec(localDay(t));
    const o = orders[e.orderNo] ||= { orderNo: e.orderNo, customer: e.customer, picker: e.picker, first: t, last: t, finished: null, status: 'in progress', lines: 0, targetUnits: 0, units: 0, scans: 0, rejected: 0, counts: 0, shorts: 0 };
    if (t < o.first) o.first = t; if (t > o.last) o.last = t;
    if (e.customer && !o.customer) o.customer = e.customer;
    const sync = () => { if (e.target > 0 || e.before > 0) { d.units += e.before - o.units; o.units = e.before; } };
    switch (e.event) {
      case 'order_loaded': d.ordersStarted.add(e.orderNo); o.lines = e.before; o.targetUnits = e.target; break;
      case 'order_refreshed': o.lines = e.before; o.targetUnits = e.target; break;
      case 'scan_ok': { const dl = e.after - e.before; d.units += dl; o.units += dl; d.scans++; o.scans++; break; }
      case 'count_set': { const dl = e.after - e.before; d.units += dl; o.units += dl; d.counts++; o.counts++; break; }
      case 'line_reset': d.units -= e.before; o.units -= e.before; break;
      case 'scan_rejected': d.rejected++; o.rejected++; break;
      case 'line_short': d.shorts++; o.shorts++; break;
      // When the gun finishes an order it reports its own tally ("before" = units picked as the order stands now). Trust that
      // over the running scan total: a lot swapped in Cultivera or a line reset and re-scanned would otherwise count twice.
      case 'order_complete': sync(); if (!o.finished) { o.finished = t; o.status = 'complete'; } break;
      case 'order_verified': sync(); d.ordersVerified.add(e.orderNo); o.finished = t; o.status = 'verified'; break;
      case 'order_short': sync(); o.finished = t; o.status = 'finished short'; break;
      case 'order_issues': sync(); o.finished = t; o.status = 'finished with issues'; break;
      case 'order_cleared': if (o.status === 'in progress') o.status = 'cleared'; break;
    }
  }
  const dayList = Object.values(days).sort((a, b) => a.day < b.day ? 1 : -1).map(d => ({ ...d, ordersStarted: d.ordersStarted.size, ordersVerified: d.ordersVerified.size }));
  const orderList = Object.values(orders).sort((a, b) => b.first - a.first).map(o => ({ ...o, first: new Date(o.first).toISOString(), last: new Date(o.last).toISOString(), finished: o.finished ? new Date(o.finished).toISOString() : null, minutes: o.finished ? Math.round((o.finished - o.first) / 6000) / 10 : null }));
  const done = orderList.filter(o => o.minutes != null);
  const totals = {
    ordersStarted: orderList.length, ordersVerified: orderList.filter(o => o.status === 'verified').length,
    units: dayList.reduce((s, d) => s + d.units, 0), scans: dayList.reduce((s, d) => s + d.scans, 0), rejected: dayList.reduce((s, d) => s + d.rejected, 0),
    avgMinutesPerOrder: done.length ? Math.round(done.reduce((s, o) => s + o.minutes, 0) / done.length * 10) / 10 : null,
  };
  return { totals, days: dayList, orders: orderList };
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > limit) { reject(httpError(413, 'body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(httpError(400, 'invalid JSON body')); } });
    req.on('error', reject);
  });
}

function dateRange(url) {
  const today = localDay(Date.now());
  const from = (url.searchParams.get('from') || today).slice(0, 10), to = (url.searchParams.get('to') || today).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw httpError(400, 'from/to must be YYYY-MM-DD');
  return { from, to };
}

// ---------------------------------------------------------------- sign-in (shared password -> session cookie)
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const SESSION_DAYS = 30;
let sessions = {};
try { sessions = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')); } catch (e) { sessions = {}; }
function saveSessions() {
  const cutoff = Date.now() - SESSION_DAYS * 86400000;
  for (const [t, s] of Object.entries(sessions)) if (s.created < cutoff) delete sessions[t];
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions)); } catch (e) {}
}
const cookiesOf = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const isHttps = req => /https/.test(req.headers['x-forwarded-proto'] || '') || /"scheme":"https"/.test(req.headers['cf-visitor'] || '');
const clientIp = req => req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';

function isAuthed(req, url) {
  if (!cfg.appPassword) return true;                                   // no password configured: open (LAN-only use)
  if (cfg.accessKey && (req.headers['x-pickcheck-key'] || url.searchParams.get('key')) === cfg.accessKey) return true;
  const t = cookiesOf(req).pc_session;
  return !!(t && sessions[t] && Date.now() - sessions[t].created < SESSION_DAYS * 86400000);
}

const loginAttempts = new Map();   // ip -> {count, first}
function loginAllowed(ip) {
  const a = loginAttempts.get(ip);
  if (!a || Date.now() - a.first > 15 * 60000) { loginAttempts.set(ip, { count: 1, first: Date.now() }); return true; }
  a.count++;
  return a.count <= 10;
}
const safeEqual = (a, b) => { const ha = crypto.createHash('sha256').update(String(a)).digest(), hb = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(ha, hb); };

function signIn(req, res, body) {
  if (!cfg.appPassword) return send(res, 200, { ok: true, open: true });
  const ip = clientIp(req);
  if (!loginAllowed(ip)) return send(res, 429, { error: 'Too many attempts. Wait 15 minutes and try again.' });
  if (!body || !safeEqual(body.password || '', cfg.appPassword)) return send(res, 401, { error: 'Wrong password.' });
  const token = crypto.randomBytes(24).toString('hex');
  sessions[token] = { created: Date.now(), ip, ua: String(req.headers['user-agent'] || '').slice(0, 120) };
  saveSessions();
  res.setHeader('Set-Cookie', 'pc_session=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + SESSION_DAYS * 86400 + (isHttps(req) ? '; Secure' : ''));
  log('Sign-in from ' + ip);
  return send(res, 200, { ok: true });
}

function signOut(req, res) {
  const t = cookiesOf(req).pc_session;
  if (t && sessions[t]) { delete sessions[t]; saveSessions(); }
  res.setHeader('Set-Cookie', 'pc_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  return send(res, 200, { ok: true });
}

// Change the shared password from /admin. The current password is asked for again, so a signed-in device left lying
// around cannot change it. Devices already signed in stay signed in unless signOutOthers is set. Never logged.
function changePassword(req, res, body) {
  const ip = clientIp(req);
  if (!loginAllowed(ip)) return send(res, 429, { error: 'Too many attempts. Wait 15 minutes and try again.' });
  body = body || {};
  const next = String(body.next || '');
  if (cfg.appPassword && !safeEqual(body.current || '', cfg.appPassword)) return send(res, 400, { error: 'The current password is wrong.' });
  if (next.length < 8) return send(res, 400, { error: 'The new password needs at least 8 characters.' });
  if (next !== next.trim()) return send(res, 400, { error: 'The new password cannot start or end with a space.' });
  if (cfg.appPassword && safeEqual(next, cfg.appPassword)) return send(res, 400, { error: 'That is the current password.' });
  saveConfigPatch({ appPassword: next }); cfg.appPassword = next;
  let out = 0;
  if (body.signOutOthers === true) {
    const mine = cookiesOf(req).pc_session;
    for (const t of Object.keys(sessions)) if (t !== mine) { delete sessions[t]; out++; }
    saveSessions();
  }
  log('Team password changed from ' + ip + (body.signOutOthers === true ? '; ' + out + ' other device(s) signed out' : ''));
  return send(res, 200, { ok: true, signedOut: out, others: body.signOutOthers === true });
}

// ---------------------------------------------------------------- ERP link (Oleum Hub deliveries page)
// Mirrors what "Mark picked" does on production.oleumlabs.com/sales/deliveries: sign in to the Hub as a user and update
// crm_deliveries.pick_status for the order.
// Where crm_deliveries lives: since Nov 2026 (the "Oleum Hub" rename) the Hub keeps its crm_* tables in its MAIN Supabase
// project and reads/writes them there with the user's own session. Before that they lived in a separate CRM project,
// reached with a token from the crm-read-session function. That old project still accepts writes, but the Hub no longer
// looks at it. erp.crmTables: "auto" (default: main project if it has the table, else the old CRM project), "local", "legacy".
const erp = (() => {
  let main = null;       // { accessToken, refreshToken, exp, email }
  let crm = null;        // { token, exp, email, matched }
  let mode = null;       // where crm_deliveries lives: 'local' (Hub main project) or 'legacy' (separate CRM project)
  let last = null;       // last outcome, for the reports page
  const marked = new Map();   // orderNo -> ISO time, this process
  const c = () => cfg.erp;
  const configured = () => !!(c().email && c().password);
  const jwtExp = t => { try { return (JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).exp || 0) * 1000; } catch (e) { return 0; } };

  async function signIn() {
    const r = await fetch(c().mainUrl + '/auth/v1/token?grant_type=password', { method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { apikey: c().mainAnonKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: c().email, password: c().password }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error('ERP sign-in failed: ' + (j.error_description || j.msg || j.error || ('HTTP ' + r.status)));
    main = { accessToken: j.access_token, refreshToken: j.refresh_token, exp: jwtExp(j.access_token), email: (j.user && j.user.email) || c().email, userId: (j.user && j.user.id) || '' };
    crm = null;
  }
  async function crmSession() {
    if (!main || Date.now() > main.exp - 60000) await signIn();
    if (crm && Date.now() < crm.exp - 60000) return crm;
    const r = await fetch(c().mainUrl + '/functions/v1/crm-read-session', { method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { apikey: c().mainAnonKey, Authorization: 'Bearer ' + main.accessToken, 'Content-Type': 'application/json' }, body: '{}' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error('ERP could not open a CRM session for ' + main.email + ' (HTTP ' + r.status + ')');
    crm = { token: j.access_token, exp: jwtExp(j.access_token) || Date.now() + 50 * 60000, email: j.crm_email || main.email, matched: !!j.matched };
    if (!crm.matched) throw new Error('The ERP account ' + main.email + ' is signed in but is not allowed to edit CRM data (not matched to a CRM user).');
    return crm;
  }
  async function mainSession() { if (!main || Date.now() > main.exp - 60000) await signIn(); return main; }
  // Decide once per sign-in which project holds crm_deliveries.
  async function target() {
    const pref = c().crmTables || 'auto';
    if (pref === 'local' || pref === 'legacy') return pref;
    if (mode) return mode;
    const m = await mainSession();
    const r = await fetch(c().mainUrl + '/rest/v1/crm_deliveries?select=order_number&limit=1', { signal: AbortSignal.timeout(20000), headers: { apikey: c().mainAnonKey, Authorization: 'Bearer ' + m.accessToken } });
    if (r.ok) mode = 'local';
    else if (r.status === 404) mode = 'legacy';                    // table not in the main project: the old layout
    else { const j = await r.json().catch(() => null); throw new Error('Hub crm_deliveries check failed: ' + (j && (j.message || j.error) || ('HTTP ' + r.status))); }
    log('ERP: deliveries table is in the ' + (mode === 'local' ? 'Hub main project' : 'separate CRM project (legacy)'));
    return mode;
  }
  // The signed-in identity that edits deliveries (recorded in updated_by).
  async function who() { return (await target()) === 'local' ? (await mainSession()).email : (await crmSession()).email; }
  async function crmFetch(pathname, opts = {}, retry = true) {
    const where = await target();
    let url, key, token;
    if (where === 'local') { const m = await mainSession(); url = c().mainUrl; key = c().mainAnonKey; token = m.accessToken; }
    else { const s = await crmSession(); url = c().crmUrl; key = c().crmAnonKey; token = s.token; }
    const r = await fetch(url + '/rest/v1/' + pathname, { ...opts, signal: AbortSignal.timeout(20000),
      headers: { apikey: key, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Prefer: 'return=representation', ...(opts.headers || {}) } });
    if (r.status === 401 && retry) { crm = null; main = null; return crmFetch(pathname, opts, false); }
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error('CRM ' + pathname.split('?')[0] + ' ' + (j && (j.message || j.error) || ('HTTP ' + r.status)));
    return j;
  }

  // The ERP stores order numbers as text like "ORD - 15759" (sometimes "15759" or "ORD-15759"), so match on the digits:
  // fetch candidates containing the number, then keep the one whose digits are exactly this order.
  const digitsOf = v => String(v || '').replace(/\D/g, '');
  async function readDelivery(orderNo) {
    const no = digitsOf(orderNo);
    const rows = await crmFetch('crm_deliveries?order_number=ilike.' + encodeURIComponent('*' + no + '*') + '&select=order_number,scheduled_date,delivery_date,pick_status,picked_at,picked_up_at,driver,updated_by,notes');
    return (rows || []).find(r => digitsOf(r.order_number) === no) || null;
  }
  // The most recently scheduled deliveries on the ERP calendar (diagnostic: shows what the calendar holds and that reads work).
  async function readRecent(limit = 12) {
    const rows = await crmFetch('crm_deliveries?select=order_number,scheduled_date,delivery_date,pick_status,picked_at,driver,updated_by&order=scheduled_date.desc.nullslast,updated_at.desc&limit=' + limit);
    return { rows: rows || [], total: null };
  }
  // Returns {ok, status, message}. Never throws: callers log the outcome.
  async function markPicked(orderNo, why, at) {
    const no = String(orderNo).replace(/\D/g, '');
    try {
      if (!c().enabled) return record(no, { ok: false, status: 'disabled', message: 'ERP link is turned off' });
      if (!configured()) return record(no, { ok: false, status: 'unconfigured', message: 'No ERP login saved' });
      const row = await readDelivery(no);
      if (!row) return record(no, { ok: false, status: 'not_scheduled', message: 'ORD-' + no + ' is not on the ERP deliveries calendar, so there is nothing to mark' });
      if (row.pick_status === 'picked' || row.pick_status === 'picked_up') return record(no, { ok: true, status: 'already', message: 'ORD-' + no + ' was already ' + row.pick_status.replace('_', ' ') + ' in the ERP' });
      const now = new Date().toISOString();
      const pickedAt = at && !isNaN(Date.parse(at)) ? new Date(at).toISOString() : now;   // a catch-up mark keeps the gun's real finish time
      const patch = { pick_status: 'picked', picked_at: pickedAt, picked_up_at: null, updated_by: await who(), updated_at: now };
      if (/shortages:/.test(why)) { const note = 'SHORT (gun): ' + why.replace(/^.*shortages:\s*/, ''); if (!String(row.notes || '').includes(note)) patch.notes = ((row.notes || '') + (row.notes ? '\n' : '') + note).slice(0, 1000); }
      const upd = await crmFetch('crm_deliveries?order_number=eq.' + encodeURIComponent(row.order_number), { method: 'PATCH', body: JSON.stringify(patch) });
      if (!upd || !upd.length) return record(no, { ok: false, status: 'no_row', message: 'The ERP did not accept the update for ORD-' + no });
      marked.set(no, now);
      return record(no, { ok: true, status: 'marked', message: 'ORD-' + no + ' marked Picked in the ERP (' + why + ')' });
    } catch (e) { return record(no, { ok: false, status: 'error', message: e.message }); }
  }
  function record(no, r, okEvent = 'erp_marked', badEvent = 'erp_failed', by = 'bridge') {
    last = { at: new Date().toISOString(), orderNo: no, ...r };
    log('ERP: ' + r.message);
    try { appendEvents([{ ts: Date.now(), picker: by || 'bridge', orderNo: no, customer: '', event: r.ok ? okEvent : (r.status === 'skipped' ? okEvent.replace(/ed$/, 'e') + '_skipped' : badEvent), product: '', lot: '', before: 0, after: 0, target: 0, detail: r.message }]); } catch (e) {}
    return r;
  }
  // ---- orders leaving the facility ----
  const dateOnly = v => { const t = String(v == null ? '' : v).trim(); if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10); const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t); return m ? m[3] + '-' + m[1].padStart(2, '0') + '-' + m[2].padStart(2, '0') : ''; };
  const inList = arr => 'in.(' + arr.map(v => '"' + String(v).replace(/["\\]/g, '') + '"').join(',') + ')';
  // The deliveries the Hub calendar shows on `day`. Same rule as the Hub: an order sits on its pickup day
  // (crm_deliveries.scheduled_date) or, when none is set, on the order's estimated delivery date from crm_orders.
  async function leaving(day) {
    const shift = n => localDay(Date.parse(day + 'T12:00:00') + n * 86400000);
    const cols = 'order_number,scheduled_date,delivery_date,driver,vehicle,notes,pick_status,picked_at,picked_up_at';
    const [sched, loose] = await Promise.all([
      crmFetch('crm_deliveries?scheduled_date=eq.' + day + '&select=' + cols + '&limit=500'),
      crmFetch('crm_deliveries?scheduled_date=is.null&or=(delivery_date.is.null,and(delivery_date.gte.' + shift(-3) + ',delivery_date.lte.' + shift(21) + '))&select=' + cols + '&order=updated_at.desc&limit=400'),
    ]);
    const rows = [...(sched || []), ...(loose || [])].filter(r => r && r.order_number);
    const info = {};   // order_number -> { store, city, units, est }
    const nums = [...new Set(rows.map(r => r.order_number))];
    // small batches, a few at a time: the Hub caps a reply at 1000 rows and an order can have 30+ lines
    const batches = []; for (let i = 0; i < nums.length; i += 12) batches.push(nums.slice(i, i + 12));
    await pool(batches, 5, async batch => {
      const lines = await crmFetch('crm_orders?order_number=' + encodeURIComponent(inList(batch)) + '&select=order_number,client,city,units,estimated_delivery_date,submitted_date&limit=5000');
      for (const l of lines || []) {
        const o = info[l.order_number] ||= { store: '', city: '', units: 0, est: '' };
        if (l.client) o.store = l.client; if (l.city) o.city = l.city;
        o.units += Number(l.units) || 0;
        const d = dateOnly(l.estimated_delivery_date) || dateOnly(l.submitted_date); if (d > o.est) o.est = d;
      }
    });
    const seen = new Set(), out = [];
    for (const r of rows) {
      if (seen.has(r.order_number)) continue;
      const o = info[r.order_number] || {};
      const pickupDay = dateOnly(r.scheduled_date) || o.est || '';
      if (pickupDay !== day) continue;
      seen.add(r.order_number);
      const st = String(r.pick_status || '').toLowerCase();
      out.push({ orderNo: digitsOf(r.order_number), store: o.store || '', city: o.city || '', units: o.units || 0, driver: r.driver || '', vehicle: r.vehicle || '',
        deliveryDate: dateOnly(r.delivery_date), notes: r.notes || '', pick: st === 'picked' || st === 'picked_up' ? st : 'none', pickedAt: r.picked_at || null, pickedUpAt: r.picked_up_at || null });
    }
    return out.sort((a, b) => (a.driver || '~').localeCompare(b.driver || '~') || a.store.localeCompare(b.store));
  }
  // "Mark picked up" on the Hub calendar. Returns {ok, status, message}; never throws.
  async function markPickedUp(orderNo, by) {
    const no = String(orderNo).replace(/\D/g, '');
    const rec = r => record(no, r, 'pickup_marked', 'pickup_failed', by);
    try {
      if (!c().enabled) return rec({ ok: false, status: 'disabled', message: 'Hub link is turned off' });
      if (!configured()) return rec({ ok: false, status: 'unconfigured', message: 'No Hub login saved' });
      const row = await readDelivery(no);
      if (!row) return rec({ ok: false, status: 'not_scheduled', message: 'ORD-' + no + ' is not on the Hub deliveries calendar' });
      if (row.pick_status === 'picked_up') return rec({ ok: true, status: 'already', message: 'ORD-' + no + ' was already picked up in the Hub' });
      const now = new Date().toISOString();
      const upd = await crmFetch('crm_deliveries?order_number=eq.' + encodeURIComponent(row.order_number), { method: 'PATCH', body: JSON.stringify({ pick_status: 'picked_up', picked_up_at: now, updated_by: await who(), updated_at: now }) });
      if (!upd || !upd.length) return rec({ ok: false, status: 'no_row', message: 'The Hub did not accept the picked-up update for ORD-' + no });
      return rec({ ok: true, status: 'marked', message: 'ORD-' + no + ' marked Picked up in the Hub' + (row.pick_status === 'picked' ? '' : ' (it was not marked picked first)') });
    } catch (e) { return rec({ ok: false, status: 'error', message: e.message }); }
  }
  // Release the order in Cultivera the way the Hub's own "Release Order" button does: through the Hub's cultivera-gateway
  // function, as the saved Hub login (so the Hub's permissions, feature switches and duplicate protection all apply).
  // cult = what getOrder() returned just now. Returns {ok, status, message}; never throws.
  async function releaseOrder(orderNo, cult, by) {
    const no = String(orderNo).replace(/\D/g, '');
    const rec = r => record(no, r, 'cultivera_released', 'cultivera_release_failed', by);
    try {
      if (!c().enabled || !configured()) return rec({ ok: false, status: 'skipped', message: 'ORD-' + no + ' not released: the Hub link is off' });
      if (!cult || !cult.id) return rec({ ok: false, status: 'error', message: 'ORD-' + no + ' not released: could not read the order from Cultivera' });
      if (cult.cancelled) return rec({ ok: false, status: 'skipped', message: 'ORD-' + no + ' not released: it is cancelled in Cultivera' });
      if (cult.released || /^released$/i.test(cult.status)) return rec({ ok: true, status: 'already', message: 'ORD-' + no + ' was already released in Cultivera' });
      if (!/^invoiced$/i.test(String(cult.status).trim())) return rec({ ok: false, status: 'skipped', message: 'ORD-' + no + ' not released: Cultivera status is "' + (cult.status || 'unknown') + '" and an order must be Invoiced before it can be released' });
      const call = async () => {
        const m = await mainSession();
        return fetch(c().mainUrl + '/functions/v1/cultivera-gateway', { method: 'POST', signal: AbortSignal.timeout(90000),
          headers: { apikey: c().mainAnonKey, Authorization: 'Bearer ' + m.accessToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ fn: 'fulfillmentReleaseOrder', body: { id: String(cult.id), Attested: false }, path: String(cult.id), confirm: true, idempotencyKey: 'gun-release-' + no + '-' + localDay(Date.now()) }) });
      };
      let r = await call();
      if (r.status === 401) { main = null; r = await call(); }
      const j = await r.json().catch(() => null);
      if (!r.ok && !(j && j.alreadyApplied === true)) throw new Error(j && j.error ? j.error + (j.detail ? ' — ' + j.detail : '') : 'the Hub\'s Cultivera gateway answered HTTP ' + r.status);
      if (r.ok && j && j.ok === false) throw new Error(String(j.error || 'Cultivera call failed') + (j.detail ? ' — ' + j.detail : ''));
      cache.delete(no);
      return rec({ ok: true, status: 'released', message: 'ORD-' + no + ' released in Cultivera' });
    } catch (e) { return rec({ ok: false, status: 'error', message: 'ORD-' + no + ' not released: ' + e.message }); }
  }
  // One call to the Hub's cultivera-gateway function as the saved Hub login, the same call the Hub's own buttons make.
  // Returns the gateway's result; throws with the Hub's own wording (permission, switched-off action, Cultivera's refusal).
  async function gateway(fn, body, o = {}) {
    if (!c().enabled || !configured()) throw new Error('the Hub link is off');
    const call = async () => {
      const m = await mainSession();
      return fetch(c().mainUrl + '/functions/v1/cultivera-gateway', { method: 'POST', signal: AbortSignal.timeout(o.timeout || 90000),
        headers: { apikey: c().mainAnonKey, Authorization: 'Bearer ' + m.accessToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fn, body: body || {}, path: o.path == null ? undefined : String(o.path), query: o.query, confirm: !!o.confirm, idempotencyKey: o.idempotencyKey }) });
    };
    let r = await call();
    if (r.status === 401) { main = null; r = await call(); }
    const j = await r.json().catch(() => null);
    if (!r.ok) {
      if (j && j.alreadyApplied === true) return { alreadyApplied: true };
      throw new Error(j && j.error ? j.error + (j.detail ? ' — ' + j.detail : '') : 'the Hub\'s Cultivera gateway answered HTTP ' + r.status);
    }
    if (j && j.ok === false) throw new Error(String(j.error || 'Cultivera call failed') + (j.detail ? ' — ' + j.detail : ''));
    return j ? j.result : null;
  }
  // What the saved Hub login may do: its Hub role, and the Hub's server-side switches for the gated Cultivera actions.
  // can(fn) -> null when allowed, else the reason in plain words. An action with no switch row is not gated.
  async function access() {
    const m = await mainSession();
    const get = async q => {
      const r = await fetch(c().mainUrl + '/rest/v1/' + q, { signal: AbortSignal.timeout(20000), headers: { apikey: c().mainAnonKey, Authorization: 'Bearer ' + m.accessToken } });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error('Hub ' + q.split('?')[0] + ': ' + (j && (j.message || j.error) || ('HTTP ' + r.status)));
      return j || [];
    };
    const [emp, flags] = await Promise.all([get('employees?auth_uid=eq.' + encodeURIComponent(m.userId) + '&select=name,role,active'), get('cultivera_endpoint_flags?select=fn,enabled,roles')]);
    const role = String((emp[0] && emp[0].role) || '').toLowerCase();
    const byFn = new Map(flags.map(f => [f.fn, f]));
    const can = fn => {
      const f = byFn.get(fn);
      if (!f) return null;
      if (f.enabled !== true) return 'switched off in the Hub (cultivera_endpoint_flags: ' + fn + ')';
      const roles = (Array.isArray(f.roles) ? f.roles : []).map(x => String(x).toLowerCase());
      if (!role) return null;                                          // role not readable: let the Hub decide when the call is made
      if (role !== 'admin' && !roles.includes(role)) return 'the Hub login ' + m.email + ' has the role "' + (role || 'none') + '", and this action needs ' + (roles.join(' or ') || 'admin');
      return null;
    };
    return { email: m.email, role, can };
  }
  async function test() {
    if (!configured()) throw httpError(400, 'Enter the ERP email and password first.');
    main = null; crm = null; mode = null;
    const where = await target();
    if (where === 'legacy') { const s = await crmSession(); return { ok: true, email: main.email, crmEmail: s.email, canWrite: s.matched, tables: where }; }
    await crmFetch('crm_deliveries?select=order_number&limit=1');          // proves the Hub lets this login read deliveries
    return { ok: true, email: main.email, crmEmail: main.email, canWrite: true, tables: where };
  }
  function status() {
    return { enabled: !!c().enabled, configured: configured(), email: c().email || '', markOn: c().markOn, signedIn: !!(main && Date.now() < main.exp), crmEmail: crm ? crm.email : (mode === 'local' && main ? main.email : null), canWrite: mode === 'local' ? true : (crm ? crm.matched : null), tables: mode, last };
  }
  function reset() { main = null; crm = null; mode = null; }
  return { markPicked, readDelivery, readRecent, test, status, reset, configured, where: target, leaving, markPickedUp, releaseOrder, gateway, access };
})();

// ---------------------------------------------------------------- email (minimal SMTP client, no dependencies)
// Port 465 = TLS from the start (Gmail, most providers). Other ports: plain connection upgraded with STARTTLS. AUTH LOGIN.
function smtpSend(o) {
  const net = require('net'), tls = require('tls');
  const port = Number(o.port) || 465, secure = port === 465, host = o.host;
  const to = String(o.to || '').split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
  if (!host || !o.user || !o.password || !to.length) return Promise.reject(new Error('Email is not fully set up (server, login, password and a recipient are needed).'));
  return new Promise((resolve, reject) => {
    let sock, pending = '', waiters = [], finished = false;
    const fail = e => { if (finished) return; finished = true; try { sock && sock.destroy(); } catch (x) {} reject(e instanceof Error ? e : new Error(String(e))); };
    const flush = () => {
      while (waiters.length) {
        const lines = pending.split('\r\n'); let end = -1;
        for (let k = 0; k < lines.length; k++) { if (/^\d{3} /.test(lines[k])) { end = k; break; } if (!/^\d{3}-/.test(lines[k])) { if (lines[k] === '' && k === lines.length - 1) break; return; } }
        if (end < 0) return;
        const text = lines.slice(0, end + 1).join('\n'); pending = lines.slice(end + 1).join('\r\n');
        waiters.shift().res({ code: +text.slice(0, 3), text });
      }
    };
    const attach = s => { s.setTimeout(25000, () => fail('SMTP timeout talking to ' + host)); s.on('data', d => { pending += d.toString('utf8'); flush(); }); s.on('error', fail); s.on('close', () => { if (!finished) fail('SMTP connection closed unexpectedly'); }); };
    const read = () => new Promise((res, rej) => { waiters.push({ res, rej }); flush(); });
    const cmd = async (line, ok, label) => { if (line != null) sock.write(line + '\r\n'); const r = await read(); if (!ok.includes(r.code)) throw new Error('SMTP ' + (label || (line || 'greeting').split(' ')[0]) + ' failed: ' + r.text.split('\n').pop()); return r; };
    (async () => {
      sock = await new Promise((res, rej) => { const s = (secure ? tls : net).connect({ host, port, servername: host }, () => res(s)); s.once('error', rej); });
      attach(sock);
      await cmd(null, [220]);
      await cmd('EHLO pickcheck.local', [250]);
      if (!secure) {
        await cmd('STARTTLS', [220]);
        sock.removeAllListeners('data'); sock.removeAllListeners('close');
        sock = await new Promise((res, rej) => { const t = tls.connect({ socket: sock, servername: host }, () => res(t)); t.once('error', rej); });
        pending = ''; attach(sock);
        await cmd('EHLO pickcheck.local', [250]);
      }
      await cmd('AUTH LOGIN', [334], 'AUTH');
      await cmd(Buffer.from(o.user).toString('base64'), [334], 'AUTH (username)');
      await cmd(Buffer.from(String(o.password || '').replace(/\s+/g, '')).toString('base64'), [235], 'sign-in (Gmail needs a 16-character App Password, not the account password)');
      await cmd('MAIL FROM:<' + (o.from || o.user) + '>', [250]);
      for (const t of to) await cmd('RCPT TO:<' + t + '>', [250, 251]);
      await cmd('DATA', [354]);
      const body = String(o.text || '').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
      const msg = ['From: ' + (o.fromName ? '"' + o.fromName.replace(/"/g, '') + '" <' + (o.from || o.user) + '>' : (o.from || o.user)), 'To: ' + to.join(', '), 'Subject: ' + String(o.subject || '').replace(/[\r\n]+/g, ' '),
        'Date: ' + new Date().toUTCString(), 'MIME-Version: 1.0',
        ...(o.html ? (() => {                                                   // a text part and an HTML part (the one with buttons); mail programs show the HTML
          const bound = 'pc-' + Date.now().toString(36) + Math.random().toString(36).slice(2), b64 = v => Buffer.from(String(v), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
          return ['Content-Type: multipart/alternative; boundary="' + bound + '"', 'X-Mailer: PickCheck bridge', '',
            '--' + bound, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64(o.text || ''),
            '--' + bound, 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64(o.html), '--' + bound + '--'];
        })() : ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', 'X-Mailer: PickCheck bridge', '', body])].join('\r\n');
      await cmd(msg + '\r\n.', [250], 'send');
      finished = true; try { sock.write('QUIT\r\n'); sock.end(); } catch (x) {}
      resolve({ ok: true, to });
    })().catch(fail);
  });
}

// ---------------------------------------------------------------- shortage notifications
const notify = (() => {
  let last = null;
  const c = () => cfg.notify;
  const configured = () => !!(c().host && c().user && c().password && c().to);
  // An email whose text carries one of our action links (/admin?fixed=..., /reports?override=...) also goes out as HTML, with that link drawn as a
  // button. The link line is replaced by the button; everything else reads the same as the text. Other emails stay plain text.
  const FIX_URL = /https?:\/\/[^\s<>"]+\/(?:admin\?fixed=|reports\?override=)[^\s<>"]*/;
  function htmlWithButtons(text) {
    if (!FIX_URL.test(text)) return '';
    const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const out = [];
    for (const line of String(text).split('\n')) {
      const m = line.match(FIX_URL);
      if (!m) { out.push(esc(line).replace(/^ +/, s => '&nbsp;'.repeat(s.length)).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>') + '<br>'); continue; }
      // the button says what the line says before its link: "ORD-16550 - STORE NAME - Fixed"
      const label = line.slice(0, m.index).trim().replace(/:$/, '').trim() || 'Open';
      out.push('<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:8px 0 10px 0"><tr><td bgcolor="#1d6b3a" style="background:#1d6b3a;border-radius:8px;padding:12px 22px">'
        + '<a href="' + esc(m[0]) + '" style="color:#ffffff;text-decoration:none;font-weight:bold;font-family:Segoe UI,Arial,sans-serif;font-size:15px;display:inline-block">' + esc(label) + '</a></td></tr></table>');
    }
    return '<!doctype html><html><body><div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#111111">' + out.join('\n') + '</div></body></html>';
  }
  async function send(subject, text, html) {
    try {
      if (!c().enabled) return record({ ok: false, status: 'disabled', message: 'email notifications are turned off', subject });
      if (!configured()) return record({ ok: false, status: 'unconfigured', message: 'email is not set up', subject });
      await smtpSend({ host: c().host, port: c().port, user: c().user, password: c().password, from: c().from || c().user, fromName: 'Oleum Orders', to: c().to, subject, text, html: html || htmlWithButtons(text) });
      return record({ ok: true, status: 'sent', message: 'sent to ' + c().to + ': ' + subject, subject });
    } catch (e) { return record({ ok: false, status: 'error', message: e.message, subject }); }
  }
  function record(r) { last = { at: new Date().toISOString(), ...r }; log('Email: ' + r.message); try { appendEvents([{ ts: Date.now(), picker: 'bridge', orderNo: r.orderNo || '', customer: '', event: r.ok ? 'email_sent' : 'email_failed', product: '', lot: '', before: 0, after: 0, target: 0, detail: r.message }]); } catch (e) {} return r; }
  const cultiveraLink = no => { const hit = cache.get(String(no)); return hit && hit.data && hit.data.id ? 'https://wa.cultiverapro.com/fulfillment#/order/' + hit.data.id : 'https://wa.cultiverapro.com/fulfillment#/orders'; };
  async function shortage(e) {
    const no = String(e.orderNo || ''), found = num(e.before), want = num(e.target);
    const subject = 'Shortage: ORD-' + no + ' ' + (e.product || '') + ' — found ' + found + ' of ' + want;
    const text = ['The picker could not find the full quantity for an order line.', '',
      'Order:      ORD-' + no + (e.customer ? ' (' + e.customer + ')' : ''), 'Product:    ' + (e.product || ''), 'Lot:        ' + (e.lot || ''),
      'Ordered:    ' + want, 'Found:      ' + found, 'Short by:   ' + (want - found), 'Picker:     ' + (e.picker || ''), 'When:       ' + new Date(e.ts).toLocaleString(), '',
      'Please update the quantity in Cultivera: ' + cultiveraLink(no), '',
      'The picker can keep going and finish the order; the gun treats this line as done. If you reduce the quantity in Cultivera while the order is still open on the gun, "Refresh from Cultivera" on the gun picks it up.',
      '', '— Oleum Orders (Pick Check bridge)'].join('\n');
    const r = await send(subject, text); r.orderNo = no; return r;
  }
  async function test() {
    if (!configured()) throw httpError(400, 'Enter the email server, login, password and recipient first.');
    await smtpSend({ host: c().host, port: c().port, user: c().user, password: c().password, from: c().from || c().user, fromName: 'Oleum Orders', to: c().to, subject: 'Oleum Orders: test email', text: 'This is a test from the Pick Check bridge. Shortage notifications will arrive like this.\n\nSent ' + new Date().toLocaleString() });
    return { ok: true, to: c().to };
  }
  function status() { return { enabled: !!c().enabled, configured: configured(), host: c().host, port: c().port, user: c().user, from: c().from, to: c().to, last }; }
  return { shortage, test, status, send };
})();

// Rebuild an order's picking progress from the event log (last 30 days): picked count per lot, shorts, and how it ended.
// Lets the gun show a finished order as finished even if the device's own memory of it is gone.
function orderHistory(orderNo) {
  try {
    const no = String(orderNo);
    const to = localDay(Date.now()), from = localDay(Date.now() - 30 * 86400000);
    const ev = readEvents(from, to).filter(e => e.orderNo === no && e.picker !== 'bridge');
    if (!ev.length) return null;
    const lots = {}, shorts = {}, manual = {};
    let ended = null, lastActivity = null, picker = '';
    for (const e of ev) {
      lastActivity = e.timestamp; if (e.picker) picker = e.picker;
      switch (e.event) {
        case 'scan_ok': if (e.lot) lots[e.lot] = e.after; break;
        case 'count_set': if (e.lot) lots[e.lot] = e.after; else if (e.product) manual[e.product] = e.after; break;
        case 'line_reset': for (const k of Object.keys(lots)) if (e.lot && e.lot.split(' ').includes(k)) lots[k] = 0; if (e.product) { manual[e.product] = 0; delete shorts[e.product]; } break;
        case 'line_short': if (e.product) shorts[e.product] = { found: e.before, ordered: e.target }; break;
        case 'line_unshort': if (e.product) delete shorts[e.product]; break;
        case 'order_verified': ended = { status: 'verified', at: e.timestamp, picker: e.picker, picked: e.before, target: e.target }; break;
        case 'order_short': ended = { status: 'short', at: e.timestamp, picker: e.picker, picked: e.before, target: e.target, detail: e.detail }; break;
        case 'order_complete': if (!ended || ended.status === 'issues') ended = { status: 'complete', at: e.timestamp, picker: e.picker, picked: e.before, target: e.target }; break;
        case 'order_issues': ended = { status: 'issues', at: e.timestamp, picker: e.picker, picked: e.before, target: e.target, detail: e.detail }; break;
        case 'order_cleared': ended = null; for (const k of Object.keys(lots)) lots[k] = 0; break;
      }
    }
    const picked = Object.values(lots).reduce((s, n) => s + num(n), 0) + Object.values(manual).reduce((s, n) => s + num(n), 0);
    if (!picked && !ended) return null;
    return { lots, manual, shorts, ended, picked, lastActivity, picker };
  } catch (e) { return null; }
}

// Open shortages from the event log, newest first. A shortage is over when the line was withdrawn or reset on the gun, when
// the line later reached its quantity (scanned or counted), when the order was finished as verified (every line full), when the
// order was finished short without that line in the short list, or when the office resolved it from the reports page.
function openShortages(days = 14) {
  const to = localDay(Date.now()), from = localDay(Date.now() - days * 86400000);
  const ev = readEvents(from, to);
  const key = e => e.orderNo + '|' + e.product;
  const state = new Map();
  for (const e of ev) {
    if (e.event === 'line_short') state.set(key(e), { at: e.timestamp, orderNo: e.orderNo, customer: e.customer, product: e.product, lot: e.lot, found: e.before, ordered: e.target, picker: e.picker, orderDone: false, resolved: false });
    else if (e.event === 'line_unshort' || e.event === 'line_reset') { const s = state.get(key(e)); if (s) s.resolved = true; }
    else if ((e.event === 'scan_ok' || e.event === 'count_set') && e.target > 0 && e.after >= e.target) { const s = state.get(key(e)); if (s && e.timestamp > s.at) s.resolved = true; }
    else if (e.event === 'order_verified') for (const s of state.values()) if (s.orderNo === e.orderNo && e.timestamp > s.at) { s.orderDone = true; s.resolved = true; }
    else if (e.event === 'order_short' || e.event === 'order_issues') for (const s of state.values()) if (s.orderNo === e.orderNo) { s.orderDone = e.event === 'order_short'; if (e.event === 'order_short' && e.timestamp > s.at && !(e.detail || '').includes(s.product + ' (lot')) s.resolved = true; }
    else if (e.event === 'order_refreshed') for (const s of state.values()) if (s.orderNo === e.orderNo && /quantities changed/.test(e.detail || '')) s.quantityChanged = true;
  }
  return [...state.values()].filter(s => !s.resolved).sort((a, b) => b.at.localeCompare(a.at));
}

// One email listing every open shortage on the named orders (the manifest run skips those orders). Orders with nothing
// open are ignored. Returns { sent, message, orders, shortages }.
const fixLink = (nos, day) => (cfg.publicUrl || '').split('?')[0].replace(/\/+$/, '') + '/admin?fixed=' + nos.join(',') + (day ? '&day=' + day : '');
async function remindShortages(orderNos, reason, day) {
  const want = new Set((Array.isArray(orderNos) ? orderNos : []).map(x => String(x).replace(/\D/g, '')).filter(Boolean));
  const open = openShortages(30).filter(x => want.has(String(x.orderNo)));
  if (!open.length) return { sent: false, message: 'nothing open on those orders', orders: [], shortages: [] };
  const nos = [...new Set(open.map(x => x.orderNo))];
  const r = await notify.send('Not manifested: ' + nos.map(n => 'ORD-' + n).join(', ') + ' (unresolved shortage)',
    [clip(reason, 300) || 'These orders were skipped by the manifest run because a shortage reported from the gun is still open.', '',
      ...open.map(x => 'ORD-' + x.orderNo + (x.customer ? ' (' + x.customer + ')' : '') + '\n   Product:  ' + x.product + '\n   Lot:      ' + (x.lot || '') + '\n   Found ' + x.found + ' of ' + x.ordered + ' (short by ' + (x.ordered - x.found) + '), reported ' + new Date(x.at).toLocaleString() + ' by ' + (x.picker || 'the picker') + '\n'),
      'WHEN AN ORDER IS FIXED (quantity corrected on the order, or the units found): open it below and confirm on the page that opens. That clears the shortage here and manifests, invoices and emails the order straight away.',
      ...nos.map(n => '   ORD-' + n + ' - ' + ((open.find(x => x.orderNo === n) || {}).customer || 'order') + ' - Fixed:  ' + fixLink([n], day)), ...(nos.length > 1 ? ['   All ' + nos.length + ' orders - Fixed:  ' + fixLink(nos, day)] : []), '', '— Oleum Orders (Pick Check bridge)'].join('\n'));
  return { sent: !!r.ok, message: r.message, orders: nos, shortages: open };
}

// ---------------------------------------------------------------- office override: a count without a scanned label
// The gun accepts a typed count for a lot only after a label from that lot was scanned (so it has checked the product). When
// a label will not scan, the picker asks the office from the gun: the bridge emails the office one message with a button,
// and the gun unlocks that lot once the office allows it. The decision needs the key in the emailed link, so it cannot be
// given from the gun itself. One request (one email) per lot.
const overrides = (() => {
  const FILE = path.join(DATA_DIR, 'overrides.json');
  const load = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')).requests || []; } catch (e) { return []; } };
  const save = list => { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify({ requests: list.slice(-400) }, null, 1)); };
  const pub = r => ({ id: r.id, at: r.at, orderNo: r.orderNo, customer: r.customer, product: r.product, lot: r.lot, qty: r.qty, picker: r.picker, status: r.status, decidedAt: r.decidedAt || '' });   // never the key
  const event = (r, name, who, detail) => { try { appendEvents([{ ts: Date.now(), picker: who, orderNo: r.orderNo, customer: r.customer, event: name, product: r.product, lot: r.lot, before: 0, after: 0, target: r.qty, detail }]); } catch (e) {} };
  async function request(b) {
    const orderNo = String(b.orderNo || '').replace(/\D/g, '').slice(0, 12), product = clip(b.product, 120), lot = clip(b.lot, 40);
    if (!orderNo || !product || !lot) throw httpError(400, 'The order, product and lot are needed.');
    const list = load();
    const open = list.find(x => x.orderNo === orderNo && x.lot === lot && (x.status === 'pending' || x.status === 'allowed'));
    if (open) return pub(open);
    if (!cfg.notify.enabled || !notify.status().configured) throw httpError(400, 'The office cannot be asked: email is not set up on the bridge.');
    const r = { id: crypto.randomBytes(6).toString('hex'), key: crypto.randomBytes(18).toString('hex'), at: new Date().toISOString(), orderNo, customer: clip(b.customer, 80), product, lot, qty: num(b.qty), picker: clip(b.picker, 60) || cfg.pickerName, status: 'pending' };
    list.push(r); save(list);
    const link = (cfg.publicUrl || '').split('?')[0].replace(/\/+$/, '') + '/reports?override=' + r.id + '&k=' + r.key;
    const sent = await notify.send('Count without a scan? ORD-' + orderNo + ' ' + product,
      [r.picker + ' asks to enter a count on a line WITHOUT scanning a label.', '',
        'Order:     ORD-' + orderNo + (r.customer ? ' (' + r.customer + ')' : ''), 'Product:   ' + product, 'Lot:       ' + lot, 'Quantity:  ' + r.qty, 'Asked:     ' + new Date(r.at).toLocaleString(), '',
        'The gun needs one label from the lot scanned before it accepts a count, so that it has checked the product. Allow this only if the label really cannot be scanned and the right product is in hand.', '',
        '   ORD-' + orderNo + ' - ' + (r.customer || 'order') + ' - Allow or refuse:  ' + link, '',
        'Nothing changes until you press Allow or Refuse on the page that opens. Meanwhile the picker can carry on with other lines.', '', '— Oleum Orders (Pick Check bridge)'].join('\n'));
    if (!sent.ok) { save(load().filter(x => x.id !== r.id)); throw httpError(502, 'The email to the office could not be sent (' + sent.message + '). Try again.'); }
    event(r, 'override_requested', r.picker, 'asked the office to allow a count without a label scan');
    log('Override asked: ORD-' + orderNo + ' ' + product + ' (lot ' + lot + ') by ' + r.picker);
    return pub(r);
  }
  function decide(id, key, allow) {
    const list = load(), r = list.find(x => x.id === String(id || ''));
    if (!r) throw httpError(404, 'That request is not on file.');
    if (!key || !safeEqual(key, r.key)) throw httpError(403, 'Open this from the button in the email: the decision needs the key in that link.');
    if (r.status !== 'pending') return pub(r);
    r.status = allow ? 'allowed' : 'refused'; r.decidedAt = new Date().toISOString(); save(list);
    event(r, allow ? 'override_allowed' : 'override_refused', 'office', allow ? 'the office allowed a count without a label scan' : 'the office refused a count without a label scan');
    log('Override ' + r.status + ': ORD-' + r.orderNo + ' ' + r.product);
    return pub(r);
  }
  const view = (id, key) => { const r = load().find(x => x.id === String(id || '')); if (!r) throw httpError(404, 'That request is not on file.'); return Object.assign(pub(r), { canDecide: !!key && safeEqual(key, r.key) }); };
  const forOrder = no => load().filter(x => x.orderNo === String(no || '').replace(/\D/g, '')).map(pub);
  const recent = () => { const cut = Date.now() - 3 * 86400000; return load().filter(x => x.status === 'pending' || Date.parse(x.at) > cut).map(pub).reverse().slice(0, 40); };
  return { request, decide, view, forOrder, recent };
})();

// ---------------------------------------------------------------- daily manifest run (Mon-Thu, through the Hub)
// Manifests, invoices and emails the orders leaving on the next pickup day: tomorrow, or the coming Monday when it runs on
// a Thursday (nothing leaves on Friday). Every Cultivera write goes through the Hub's cultivera-gateway as the saved Hub
// login: the same calls the Hub's Manifest, Generate Invoice and Email Invoice buttons send. It never cancels, releases,
// shorts or reschedules anything.
//   - An order with an unresolved gun shortage is skipped, and its shortages are emailed again (one email).
//   - Sample orders are treated like any other order.
//   - A blank or invalid CCRS destination email is filled with manifest.fallbackEmail before manifesting.
//   - manifest.mode "preview" does every check, files nothing, and emails what it would have done.
const manifestRun = (() => {
  const FILE = path.join(DATA_DIR, 'manifest-runs.json');
  const c = () => cfg.manifest;
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const t = v => String(v == null ? '' : v).trim();
  const norm = v => String(v == null ? '' : v).toLowerCase().replace(/[^a-z0-9]/g, '');
  const wordsOf = v => String(v == null ? '' : v).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const rowsOf = r => Array.isArray(r) ? r : (r && Array.isArray(r.Data) ? r.Data : []);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const dayLabel = day => new Date(day + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  let busy = null;       // { id, day, mode, trigger, startedAt, step }

  const load = () => { try { const s = JSON.parse(fs.readFileSync(FILE, 'utf8')); return { runs: s.runs || [], orders: s.orders || {}, armed: s.armed || '', noticed: s.noticed || {} }; } catch (e) { return { runs: [], orders: {}, armed: '', noticed: {} }; } };
  const save = s => { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(s, null, 1)); } catch (e) { log('Manifest run: could not save its record: ' + e.message); } };
  const markOrder = (no, patch) => { const s = load(); s.orders[no] = Object.assign({}, s.orders[no], patch); save(s); };
  const saveRun = run => { const s = load(); const i = s.runs.findIndex(r => r.id === run.id); if (i >= 0) s.runs[i] = run; else s.runs.push(run); s.runs = s.runs.slice(-40);
    const cut = Date.now() - 60 * 86400000; for (const k of Object.keys(s.orders)) if (Date.parse(s.orders[k].at || 0) < cut) delete s.orders[k]; save(s); };

  // Mon/Tue/Wed -> tomorrow; Thursday -> the coming Monday; Fri/Sat/Sun -> no run.
  function targetDay(now = new Date()) {
    const dow = now.getDay();
    if (dow === 0 || dow >= 5) return null;
    return localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + (dow === 4 ? 4 : 1), 12).getTime());
  }

  // The card's driver and vehicle text -> Cultivera ids, the way the Hub's Manifest form picks them from its lists.
  function transport(o, lists) {
    const d = norm(o.driver);
    let drivers = lists.drivers.filter(x => norm(x.Name) === d), agents = [];
    if (!drivers.length) agents = lists.agents.filter(a => { const n = norm(a.TradeName || a.Name); return n && (n === d || (d.length >= 5 && n.length >= 5 && (n.includes(d) || d.includes(n)))); });
    if (!drivers.length && !agents.length) { const w = wordsOf(o.driver); drivers = lists.drivers.filter(x => { const nw = wordsOf(x.Name); return w.length && w.every(k => nw.includes(k)); }); }
    if (agents.length > 1) return { error: 'the driver "' + o.driver + '" matches more than one third-party agent in Cultivera (' + agents.map(a => t(a.TradeName || a.Name)).join(', ') + ')' };
    if (agents.length === 1) return { type: '3', agentId: agents[0].Id, label: 'third-party agent ' + t(agents[0].TradeName || agents[0].Name) };
    if (!drivers.length) return { error: 'the driver "' + o.driver + '" is not an active driver or delivery agent in Cultivera' };
    if (drivers.length > 1) return { error: 'the driver "' + o.driver + '" matches more than one Cultivera driver (' + drivers.map(x => t(x.Name)).join(', ') + ')' };
    if (!o.vehicle) {                                                // no vehicle on the card: the driver's usual vehicle
      const usual = Object.entries(c().vehicles || {}).find(([name]) => norm(name) === norm(drivers[0].Name));
      const v = usual && lists.vehicles.find(x => String(x.Id) === String(usual[1]));
      if (!v) return { error: 'in-house driver ' + o.driver + ' has no vehicle on the delivery' + (usual ? ', and the usual vehicle (id ' + usual[1] + ') is not an active vehicle in Cultivera' : ', and no usual vehicle is set for that driver') };
      return { type: '1', driverId: drivers[0].Id, vehicleId: v.Id, label: 'our driver ' + t(drivers[0].Name) + ', vehicle ' + (t(v.Nickname) || t(v.PlateNo)) + (t(v.PlateNo) ? ' (' + t(v.PlateNo) + ')' : '') + ' [no vehicle on the card: the usual one for this driver]' };
    }
    const vt = norm(o.vehicle), first = norm(String(o.vehicle).split(/[·|,]/)[0]);
    let vehicles = lists.vehicles.filter(v => { const p = norm(v.PlateNo); return p.length >= 4 && vt.includes(p); });
    if (!vehicles.length) vehicles = lists.vehicles.filter(v => { const n = norm(v.Nickname); return n.length >= 3 && (n === vt || n === first); });
    if (!vehicles.length) return { error: 'the vehicle "' + o.vehicle + '" is not an active vehicle in Cultivera' };
    if (vehicles.length > 1) return { error: 'the vehicle "' + o.vehicle + '" matches more than one Cultivera vehicle' };
    return { type: '1', driverId: drivers[0].Id, vehicleId: vehicles[0].Id, label: 'our driver ' + t(drivers[0].Name) + ', vehicle ' + (t(vehicles[0].Nickname) || t(vehicles[0].PlateNo)) + (t(vehicles[0].PlateNo) ? ' (' + t(vehicles[0].PlateNo) + ')' : '') };
  }

  // Read-only checks on one order that is about to be manifested: Cultivera's own "can manifest" flag, a route already
  // saved on the order, and the CCRS contact details Cultivera insists on. Returns a reason to skip, or null.
  async function prepare(o) {
    const di = await erp.gateway('fulfillmentDeliveryInfo', {}, { path: o.id });
    const info = (di && di.Info) || di || {};
    if (info.ClientId != null) o.clientId = info.ClientId;
    if (di && di.CanManifest === false) return 'Cultivera does not allow this order to be manifested yet';
    if (t(info.Route)) { o.route = t(info.Route); o.routeSaved = true; }
    if (info.IsNonCannabis) return null;
    const cc = (await erp.gateway('ccrsOrderCcrsInfo', {}, { path: o.id })) || {};
    if (!t(cc.OriginLicenseePhone) || !EMAIL.test(t(cc.OriginLicenseeEmailAddress))) return 'our own licence phone or email is missing on the order\'s CCRS information (fix it on Cultivera\'s Manifest Information page)';
    const model = { DestinationClientId: cc.DestinationClientId, OriginLocationId: cc.OriginLocationId, OriginLicenseePhone: cc.OriginLicenseePhone, OriginLicenseeEmailAddress: cc.OriginLicenseeEmailAddress,
      DestinationLicenseePhone: t(cc.DestinationLicenseePhone), DestinationLicenseeEmailAddress: t(cc.DestinationLicenseeEmailAddress) };
    const notes = [], gaps = [];
    if (!EMAIL.test(model.DestinationLicenseeEmailAddress)) {
      gaps.push('the CCRS store email is ' + (model.DestinationLicenseeEmailAddress ? 'not a valid address' : 'blank'));
      notes.push('CCRS store email was ' + (model.DestinationLicenseeEmailAddress ? '"' + model.DestinationLicenseeEmailAddress + '" (not a valid address)' : 'blank') + ': ' + c().fallbackEmail + ' entered');
      model.DestinationLicenseeEmailAddress = c().fallbackEmail;
    }
    if (!model.DestinationLicenseePhone) {
      model.DestinationLicenseePhone = c().fallbackPhone; gaps.push('the CCRS store phone is blank');
      notes.push('CCRS store phone was blank: ' + c().fallbackPhone + ' entered (fix the store record)');
    }
    if (notes.length) o.ccrsFill = { model, notes, gaps };
    return null;
  }

  // What the run would do for one pickup day. Reads only.
  async function plan(day, now = Date.now()) {
    const list = await erp.leaving(day);
    const open = openShortages(30), st = load();
    const orders = list.map(o => ({ orderNo: String(o.orderNo), store: o.store || '', city: o.city || '', units: o.units || 0, driver: t(o.driver), vehicle: t(o.vehicle), delivers: String(o.deliveryDate || '').slice(0, 10), picked: o.pick || 'none' }));
    await pool(orders, 5, async o => {
      try {
        const cult = await getOrder(o.orderNo, true);
        Object.assign(o, { id: cult.id, status: cult.released ? 'Released' : t(cult.status), cancelled: !!cult.cancelled, released: !!cult.released });
        if (!o.store) o.store = cult.customer || '';
        const samples = cult.lines.filter(l => l.sample).length;
        o.sample = !samples ? '' : samples === cult.lines.length ? 'sample order' : samples + ' sample line(s) of ' + cult.lines.length;
      } catch (e) { o.cultError = e.message; }
    });
    const blockers = [];
    let acc = null;
    try { acc = await erp.access(); } catch (e) { blockers.push('Could not read what the Hub login is allowed to do (' + e.message + '); the run will try anyway.'); }
    const noManifest = acc && acc.can('fulfillmentSaveAndManifestOrder'), noCcrs = acc && acc.can('ccrsUpdateCcrsInfo');
    for (const o of orders) {
      const skip = (why, extra) => Object.assign(o, { action: 'skip', reason: why, steps: [] }, extra);
      o.shortages = open.filter(x => String(x.orderNo) === o.orderNo).map(x => x.product + ': found ' + x.found + ' of ' + x.ordered);
      if (o.cultError) { skip('could not read the order from Cultivera (' + o.cultError + ')'); continue; }
      if (o.cancelled) { skip('cancelled in Cultivera'); continue; }
      if (o.released) { skip('already released'); continue; }
      const rec = st.orders[o.orderNo] || {};
      let steps;
      if (o.status === 'Sublotted') steps = ['manifest', 'invoice', 'email'];
      else if (o.status === 'Manifested' || o.status === 'Quarantined') steps = ['invoice', 'email'];
      else if (o.status === 'Invoiced') { if (rec.invoicedAt && !rec.emailedAt) steps = ['email']; else { skip(rec.emailedAt ? 'already invoiced and emailed by an earlier run' : 'already invoiced by hand (the run did not email it)'); continue; } }
      else { skip('Cultivera status is ' + (o.status || 'unknown') + ': an order has to be Sublotted before it can be manifested'); continue; }
      if (o.shortages.length) { skip('unresolved shortage', { shortageBlocked: true }); continue; }
      if (steps.includes('manifest')) {
        if (!o.driver || /needs driver/i.test(o.driver)) { skip('no driver on the delivery'); continue; }
        const isSample = o.sample === 'sample order';
        if (!o.delivers && isSample) { o.delivers = localDay(Date.parse(day + 'T12:00:00') + (Number(c().sampleArrivalDays) || 7) * 86400000); o.deliversAssumed = true; }
        if (!o.delivers) { skip('no delivery date on the delivery'); continue; }
        if (o.delivers < day) { skip('the delivery date ' + o.delivers + ' is before the pickup day'); continue; }
        o.departure = day + 'T' + (isSample ? c().sampleDeparture : c().departure) + ':00'; o.arrival = o.delivers + 'T' + (isSample ? c().sampleArrival : c().arrival) + ':00';
        if (!(Date.parse(o.departure) > now)) { skip('the pickup time ' + o.departure.replace('T', ' ').slice(0, 16) + ' has already passed (Cultivera needs a departure in the future)'); continue; }
        if (Date.parse(o.arrival) < Date.parse(o.departure)) { skip('the arrival time would be before the departure'); continue; }
        o.route = 'Oleum Labs to ' + (o.store || 'the store') + (o.city ? ', ' + o.city : '') + ' by the most direct route';
      }
      o.steps = steps; o.action = steps.join(', ');
    }
    // Driver / vehicle / agent ids and the CCRS check, only for the orders that would be manifested.
    const toManifest = orders.filter(o => o.steps && o.steps.includes('manifest'));
    if (toManifest.length) {
      let lists = null, listsError = '';
      try {
        const [d, v, a] = await Promise.all([erp.gateway('fulfillmentGetDrivers', { SearchKey: '' }), erp.gateway('fulfillmentGetVehicles', { SearchKey: '' }), erp.gateway('fulfillmentGetAllThirdPartyDeliveryAgents', {})]);
        lists = { drivers: rowsOf(d).filter(x => x.IsActive === true), vehicles: rowsOf(v).filter(x => x.IsActive === true), agents: rowsOf(a).filter(x => x.HideForFulfillment !== true) };
      } catch (e) { listsError = e.message; }
      await pool(toManifest, 4, async o => {
        const skip = why => { Object.assign(o, { action: 'skip', reason: why, steps: [] }); for (const k of ['departure', 'arrival', 'route', 'transport', 'ccrsFill']) delete o[k]; };
        if (!lists) return skip('could not read the Cultivera driver and vehicle lists through the Hub (' + listsError + ')');
        const tr = transport(o, lists);
        if (tr.error) return skip(tr.error);
        o.transport = tr;
        try { const why = await prepare(o); if (why) return skip(why); } catch (e) { return skip('could not read the order\'s delivery and CCRS information through the Hub (' + e.message + ')'); }
        if (noManifest) return skip('manifesting is not allowed: ' + noManifest);
        if (o.ccrsFill && noCcrs) return skip(o.ccrsFill.gaps.join(' and ') + ', and it cannot be filled in from here: saving CCRS contact details is ' + noCcrs);
      });
      if (noManifest) blockers.push('Manifesting is not allowed: ' + noManifest + '.');
      if (noCcrs) blockers.push('A blank CCRS store contact cannot be filled in: saving CCRS contact details is ' + noCcrs + '. Until that is turned on, an order with a blank CCRS contact is skipped.');
    }
    // Sample orders are entered in a run of consecutive numbers, and the Hub calendar has been seen to miss some of them.
    // A number missing inside the day's sample run that Cultivera says is a live sample order is pointed out (never added).
    const gaps = [];
    const sampleNos = orders.filter(o => o.sample === 'sample order').map(o => Number(o.orderNo)).sort((a, b) => a - b);
    if (sampleNos.length >= 2) {
      const have = new Set(orders.map(o => Number(o.orderNo))), missing = [];
      for (let n = sampleNos[0] + 1; n < sampleNos[sampleNos.length - 1]; n++) if (!have.has(n)) missing.push(n);
      await pool(missing.slice(0, 25), 4, async n => {
        try {
          const cult = await getOrder(n);
          if (cult.cancelled || cult.released || !cult.lines.length || !cult.lines.every(l => l.sample)) return;
          const row = await erp.readDelivery(n).catch(() => undefined);
          const where = row === undefined ? 'could not be looked up on the Hub calendar' : !row ? 'is not on the Hub calendar at all' : String(row.scheduled_date || '').slice(0, 10) ? 'is on the Hub calendar for ' + String(row.scheduled_date).slice(0, 10) + ', not this day' : 'is on the Hub calendar with no pickup day';
          gaps.push({ n, text: 'ORD-' + n + '  ' + (cult.customer || '') + ': a sample order (' + (cult.status || 'status unknown') + ' in Cultivera) that ' + where });
        } catch (e) {}
      });
      if (missing.length > 25) gaps.push({ n: Infinity, text: (missing.length - 25) + ' more missing numbers were not checked' });
    }
    return { day, hubLogin: acc ? acc.email + ' (' + (acc.role || 'no role') + ')' : '', blockers, orders, gaps: gaps.sort((a, b) => a.n - b.n).map(g => g.text) };
  }

  // The live steps for one planned order, in two phases, the way the office does a batch: 'manifest' for every order first,
  // then 'finish' (invoice + email). Cultivera does not offer Invoice until the CCRS manifest report has gone through,
  // usually within a minute, so invoicing straight after manifesting would be refused. Fills o.result { ok, done: [..], error }.
  async function runOrder(o, runId, phase) {
    const res = o.result || (o.result = { ok: false, done: [] });
    const done = res.done, key = step => 'bridge-run-' + runId + '-' + o.orderNo + '-' + step;
    const applied = r => (r && r.alreadyApplied === true ? ' (the Hub says it was already applied)' : '');
    const pickList = async () => (await erp.gateway('fulfillmentOrderPickList', {}, { path: o.id })) || {};
    const statusOf = pl => (pl.Released ? 'Released' : t(pl.Status));
    const until = async (ok, tries, gap = 5000) => { let pl = await pickList(); for (let i = 1; i < tries && !ok(pl); i++) { await sleep(gap); pl = await pickList(); } return pl; };
    try {
      if (phase === 'manifest') {
        if (o.ccrsFill) {
          const r = await erp.gateway('ccrsUpdateCcrsInfo', o.ccrsFill.model, { confirm: true, idempotencyKey: key('ccrs') });
          done.push(...o.ccrsFill.notes.map(n => n + applied(r)));
        }
        const tr = o.transport;
        const r = await erp.gateway('fulfillmentSaveAndManifestOrder', { Attested: false, ISForExtraction: false, DepartureTime: o.departure, ArrivalTime: o.arrival, Route: o.route, UtcOffsetInMinutes: -new Date().getTimezoneOffset(),
          DeliveryType: tr.type, PickupDriverId: null, PickupVehicleId: null, DeliveryDriverId: tr.type === '1' ? tr.driverId : null, DeliveryVehicleId: tr.type === '1' ? tr.vehicleId : null, ThirdPartyDeliveryAgentId: tr.type === '3' ? tr.agentId : null },
          { path: o.id, confirm: true, idempotencyKey: key('manifest') });
        markOrder(o.orderNo, { at: new Date().toISOString(), manifestedAt: new Date().toISOString() });
        done.push('manifested (' + tr.label + ')' + applied(r));
        cache.delete(o.orderNo);
        const after = await until(p => /^(Manifested|Quarantined|Invoiced)$/.test(statusOf(p)), 7);
        if (!/^(Manifested|Quarantined|Invoiced)$/.test(statusOf(after))) throw new Error('the manifest was sent but Cultivera still shows the order as "' + (statusOf(after) || 'unknown') + '"; check it in the Hub');
        if (statusOf(after) === 'Manifested') {
          await erp.gateway('fulfillmentStartQuarantine', { id: Number(o.id) }, { path: o.id, idempotencyKey: key('quarantine') });
          done.push('quarantine started');
        }
        return res;
      }
      let pl = await pickList();
      if (statusOf(pl) === 'Manifested' && pl.CanQuarantine === true) {
        await erp.gateway('fulfillmentStartQuarantine', { id: Number(o.id) }, { path: o.id, idempotencyKey: key('quarantine2') });
        done.push('quarantine started');
        pl = await pickList();
      }
      if (o.steps.includes('invoice')) {
        if (statusOf(pl) !== 'Invoiced') {
          if (!/^(Manifested|Quarantined)$/.test(statusOf(pl))) throw new Error('Cultivera shows the order as "' + (statusOf(pl) || 'unknown') + '", so it cannot be invoiced');
          pl = await until(p => statusOf(p) === 'Invoiced' || p.CanInvoice !== false, 25, 10000);       // wait out the CCRS report (up to 4 minutes)
          if (statusOf(pl) !== 'Invoiced') {
            if (pl.CanInvoice === false) throw new Error('Cultivera is not offering Invoice yet (the CCRS manifest report is probably still in progress); press Run now later, or the next run invoices and emails it');
            const r = await erp.gateway('fulfillmentInvoiceOrder', { id: String(o.id) }, { path: o.id, idempotencyKey: key('invoice') });
            done.push('invoiced' + applied(r));
          }
        }
        markOrder(o.orderNo, { at: new Date().toISOString(), invoicedAt: new Date().toISOString() });
        cache.delete(o.orderNo);
        pl = await until(p => statusOf(p) === 'Invoiced' && p.HasInvoiceDocument !== false, 13);
        if (statusOf(pl) !== 'Invoiced') throw new Error('the invoice was requested but Cultivera still shows the order as "' + statusOf(pl) + '"; the invoice email was not sent');
        if (pl.HasInvoiceDocument === false) throw new Error('the order is invoiced but Cultivera has not finished the invoice document; the invoice email was not sent (the next run sends it)');
      } else if (statusOf(pl) !== 'Invoiced') throw new Error('Cultivera shows the order as "' + statusOf(pl) + '", not Invoiced, so the invoice email was not sent');
      const clientId = o.clientId != null ? o.clientId : pl.ClientId;
      if (clientId == null) throw new Error('could not find the store\'s contact list, so the invoice email was not sent');
      const seen = new Set(), contacts = [];
      for (const x of rowsOf(await erp.gateway('clientsGetClientContacts1', {}, { path: clientId }))) {
        const email = t(x.Email); if (!EMAIL.test(email) || seen.has(email.toLowerCase())) continue;
        seen.add(email.toLowerCase()); contacts.push({ Name: t(x.Name) || [t(x.FirstName), t(x.LastName)].filter(Boolean).join(' ') || 'Contact', Email: email });
      }
      const r = await erp.gateway('fulfillmentEmailInvoice', { OrderId: String(o.id), ClientContactEmails: contacts, OtherEmails: contacts.length ? '' : c().fallbackEmail, Message: '', IncludeManifest: true,
        InvoiceMessage: pl.HasInvoiceDocument === true ? '' : t(pl.InvoiceMessage), IncludeCOA: true, IncludeWCIAJsonLink: true }, { confirm: true, idempotencyKey: key('email') });
      markOrder(o.orderNo, { at: new Date().toISOString(), emailedAt: new Date().toISOString() });
      done.push('invoice, manifest and COA emailed to ' + (contacts.length ? contacts.map(x => x.Email).join(', ') : c().fallbackEmail + ' (the store has no contact email)') + applied(r));
      res.ok = true;
    } catch (e) { res.ok = false; res.error = e.message; }
    return res;
  }

  function summaryText(run) {
    const line = o => 'ORD-' + o.orderNo + '  ' + (o.store || '') + (o.city ? ' (' + o.city + ')' : '') + (o.sample ? '  [' + o.sample + ']' : '');
    const did = run.orders.filter(o => o.result && o.result.ok), failed = run.orders.filter(o => o.result && !o.result.ok);
    const named = run.only && run.only.length ? new Set(run.only) : null;
    const todo = run.orders.filter(o => o.action !== 'skip'), skipped = run.orders.filter(o => o.action === 'skip' && (!named || named.has(o.orderNo)));
    const others = named ? run.orders.filter(o => !named.has(o.orderNo)).length : 0, absent = named ? [...named].filter(n => !run.orders.some(o => o.orderNo === n)) : [];
    const out = [];
    if (run.mode === 'preview') out.push('PREVIEW ONLY. Nothing was manifested, invoiced or emailed to a store. This is what the run would do for the orders leaving ' + dayLabel(run.day) + '.', '');
    else out.push('Orders leaving ' + dayLabel(run.day) + '.', '');
    if (named) out.push('This run was for ' + [...named].map(n => 'ORD-' + n).join(', ') + ' only' + (run.trigger === 'fixed' ? ' (started from the "shortage fixed" link)' : '') + '.' + (others ? ' The other ' + others + ' orders of the day were left alone.' : ''), '');
    if (absent.length) out.push('NOT ON THE CALENDAR FOR THIS DAY: ' + absent.map(n => 'ORD-' + n).join(', ') + '. Nothing was done for ' + (absent.length > 1 ? 'them' : 'it') + '.', '');
    if (run.late) out.push('This run started late (' + run.late + '): the warehouse PC or the bridge was not running at the usual time.', '');
    if (run.error) out.push('THE RUN STOPPED: ' + run.error, '');
    for (const b of run.blockers || []) out.push('ATTENTION: ' + b, '');
    if (!run.orders.length && !run.error) out.push('No orders are on the Hub calendar for that day.');
    if (run.mode === 'preview' && todo.length) {
      out.push('WOULD DO (' + todo.length + ')');
      for (const o of todo) {
        out.push(line(o), '   ' + o.action + (o.status ? '   (now ' + o.status + ')' : ''));
        if (o.transport) out.push('   ' + o.transport.label + '; leaves ' + o.departure.replace('T', ' ').slice(0, 16) + ', arrives ' + o.arrival.replace('T', ' ').slice(0, 16) + (o.deliversAssumed ? ' (no delivery date on the card: pickup day + ' + (Number(c().sampleArrivalDays) || 7) + ' days)' : ''),'   route: ' + o.route + (o.routeSaved ? '  (already saved on the order)' : ''));
        if (o.ccrsFill) for (const n of o.ccrsFill.notes) out.push('   ' + n.replace(/ entered/, ' would be entered'));
      }
      out.push('');
    }
    if (did.length) { out.push('DONE (' + did.length + ')'); for (const o of did) out.push(line(o), ...o.result.done.map(d => '   ' + d)); out.push(''); }
    if (failed.length) { out.push('FAILED (' + failed.length + '): finish these by hand in the Hub'); for (const o of failed) out.push(line(o), ...o.result.done.map(d => '   done: ' + d), '   STOPPED: ' + (o.result.error || 'the run ended before the invoice and email')); out.push(''); }
    const notReached = run.mode === 'live' ? todo.filter(o => !o.result) : [];
    if (notReached.length) { out.push('NOT REACHED (' + notReached.length + '): the run stopped before these'); for (const o of notReached) out.push(line(o), '   was going to: ' + o.action); out.push(''); }
    if (skipped.length) { out.push('SKIPPED (' + skipped.length + ')'); for (const o of skipped) out.push(line(o), '   ' + o.reason + (o.shortages && o.shortages.length ? ': ' + o.shortages.join('; ') : ''), ...(o.shortageBlocked ? ['   ORD-' + o.orderNo + ' - ' + (o.store || 'order') + ' - Fixed:  ' + fixLink([o.orderNo], run.day)] : [])); out.push(''); }
    if (!named && run.gaps && run.gaps.length) { out.push('SAMPLE ORDERS MISSING FROM THIS DAY (' + run.gaps.length + '): numbers inside the day\'s run of sample orders that are not on its calendar; schedule them in the Hub if they belong'); for (const g of run.gaps) out.push(g); out.push(''); }
    if (run.reminder) out.push('Shortage reminder: ' + run.reminder, '');
    out.push('Hub login used: ' + (run.hubLogin || cfg.erp.email || 'unknown') + '. Settings and the on/off switch: ' + (cfg.publicUrl || '').replace(/\/+$/, '') + '/admin', '', '— Oleum Orders (Pick Check bridge)');
    return out.join('\n');
  }

  // One whole run. opts: { day, mode: 'preview'|'live', trigger: 'schedule'|'manual', late, email }
  async function run(opts = {}) {
    if (busy) throw httpError(409, 'A manifest run is already in progress (started ' + new Date(busy.startedAt).toLocaleTimeString() + ').');
    const mode = opts.mode === 'live' ? 'live' : 'preview';
    const day = /^\d{4}-\d{2}-\d{2}$/.test(opts.day || '') ? opts.day : targetDay();
    if (!day) throw httpError(400, 'There is no manifest run on Friday, Saturday or Sunday. Give a pickup day to run one anyway.');
    if (!cfg.erp.enabled || !erp.configured()) throw httpError(400, 'The Hub link is off. Turn it on at /admin first.');
    const id = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const rec = { id, day, mode, trigger: opts.trigger || 'manual', ranOn: localDay(Date.now()), startedAt: new Date().toISOString(), status: 'running', late: opts.late || '', orders: [], blockers: [] };
    busy = { id, day, mode, trigger: rec.trigger, startedAt: rec.startedAt, step: 'reading the Hub calendar' };
    saveRun(rec);
    log('Manifest run (' + mode + ', ' + rec.trigger + ') for ' + day + ' started');
    try {
      const p = await plan(day);
      rec.orders = p.orders; rec.blockers = p.blockers; rec.hubLogin = p.hubLogin; rec.gaps = p.gaps;
      // "only": a run limited to the named orders (a watched first run does one order before the rest)
      const only = Array.isArray(opts.only) && opts.only.length ? new Set(opts.only.map(x => String(x).replace(/\D/g, '')).filter(Boolean)) : null;
      if (only) { rec.only = [...only]; for (const o of rec.orders) if (o.action !== 'skip' && !only.has(o.orderNo)) Object.assign(o, { action: 'skip', reason: 'left out on purpose: this run was limited to ' + [...only].map(n => 'ORD-' + n).join(', '), steps: [] }); }
      if (mode === 'live') {
        const todo = rec.orders.filter(x => x.action !== 'skip');
        const step = async (o, phase) => {                                       // one order at a time, like the office does
          busy.step = 'ORD-' + o.orderNo + ': ' + (phase === 'manifest' ? 'manifest' : o.steps.filter(x => x !== 'manifest').join(', '));
          lastEventAt = Date.now();                                              // keeps the self-updater from restarting mid-run
          await runOrder(o, id, phase); saveRun(rec);
        };
        for (const o of todo.filter(x => x.steps.includes('manifest'))) await step(o, 'manifest');     // pass 1: every manifest
        for (const o of todo) {                                                  // pass 2: invoice and email
          if (!(o.result && o.result.error)) await step(o, 'finish');
          const msg = 'ORD-' + o.orderNo + (o.result.ok ? ': ' + o.result.done.join('; ') : ' STOPPED: ' + o.result.error + (o.result.done.length ? ' (after: ' + o.result.done.join('; ') + ')' : ''));
          log('Manifest run: ' + msg);
          try { appendEvents([{ ts: Date.now(), picker: 'bridge', orderNo: o.orderNo, customer: o.store, event: o.result.ok ? 'manifest_done' : 'manifest_failed', product: '', lot: '', before: 0, after: 0, target: 0, detail: clip(msg, 900) }]); } catch (e) {}
          saveRun(rec);
        }
        const blocked = rec.orders.filter(o => o.shortageBlocked).map(o => o.orderNo);
        if (blocked.length && !only) { busy.step = 'emailing the open shortages'; const r = await remindShortages(blocked, 'These orders were NOT manifested by the scheduled manifest run because a shortage reported from the gun is still open.', day); rec.reminder = r.sent ? 'emailed again for ' + r.orders.map(n => 'ORD-' + n).join(', ') : 'NOT sent (' + r.message + ')'; }
      }
      rec.status = 'finished';
    } catch (e) { rec.status = 'error'; rec.error = e.message; log('Manifest run stopped: ' + e.message); }
    rec.finishedAt = new Date().toISOString();
    const n = { done: rec.orders.filter(o => o.result && o.result.ok).length, failed: rec.orders.filter(o => o.result && !o.result.ok).length, todo: rec.orders.filter(o => o.action !== 'skip').length, skipped: rec.orders.filter(o => o.action === 'skip' && (!rec.only || rec.only.includes(o.orderNo))).length };
    rec.counts = n;
    rec.summary = summaryText(rec);                                        // also shown on the admin page
    if (opts.email !== false) {
      const subject = rec.error ? 'Manifest run for ' + dayLabel(day) + ' STOPPED: ' + clip(rec.error, 120)
        : mode === 'preview' ? 'Manifest run PREVIEW for ' + dayLabel(day) + ': would do ' + n.todo + ', skip ' + n.skipped + ' (nothing was filed)'
        : 'Manifest run for ' + dayLabel(day) + (rec.only ? ' (' + rec.only.map(x => 'ORD-' + x).join(', ') + ' only)' : '') + ': ' + n.done + ' done, ' + n.failed + ' failed, ' + n.skipped + ' skipped';
      rec.subject = subject;
      const r = await notify.send(subject, rec.summary);
      rec.emailed = r.ok ? 'sent' : 'not sent: ' + r.message;
    }
    saveRun(rec);
    busy = null;
    log('Manifest run for ' + day + ' ' + rec.status + ': ' + n.done + ' done, ' + n.failed + ' failed, ' + n.skipped + ' skipped' + (mode === 'preview' ? ' (preview: ' + n.todo + ' would be done)' : ''));
    return rec;
  }

  // Timer: Mon-Thu at manifest.hour:minute, once per day. If the bridge was not running at that time it runs as soon as
  // it is back the same day, and says so; a day it missed entirely is reported by email the next time it starts.
  function tick() {
    try {
      const m = c(); if (busy) return;
      const now = new Date(), today = localDay(now.getTime()), dow = now.getDay();
      const s = load();
      // While it is switched off (or the Hub link is off) no day counts as missed.
      if (m.mode === 'off' || !cfg.erp.enabled || !erp.configured()) { if (s.armed !== today) { s.armed = today; save(s); } return; }
      if (!s.armed) { s.armed = today; save(s); }
      const ranOn = d => s.runs.some(r => r.trigger === 'schedule' && r.ranOn === d);
      // a run day that went by with no run at all (PC off all afternoon)
      for (let back = 1; back <= 4; back++) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 12), ds = localDay(d.getTime());
        if (d.getDay() < 1 || d.getDay() > 4) continue;
        if (ds > s.armed && !ranOn(ds) && !s.noticed[ds]) {
          s.noticed[ds] = new Date().toISOString(); save(s);
          notify.send('Manifest run MISSED on ' + dayLabel(ds), 'The daily manifest run did not happen on ' + dayLabel(ds) + ': the warehouse PC or the bridge was not running that afternoon.\n\nThe orders that were due to leave on the next pickup day were not manifested, invoiced or emailed by the run. Check them in the Hub.\n\n— Oleum Orders (Pick Check bridge)').catch(() => {});
        }
        break;                                                       // only the most recent run day
      }
      if (dow < 1 || dow > 4 || ranOn(today)) return;
      const due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m.hour) || 0, Number(m.minute) || 0);
      if (now < due) return;
      const lateMin = Math.round((now - due) / 60000);
      run({ mode: m.mode, trigger: 'schedule', late: lateMin >= 10 ? (lateMin >= 60 ? Math.floor(lateMin / 60) + ' h ' + (lateMin % 60) + ' min' : lateMin + ' minutes') + ' after the usual ' + due.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '' }).catch(e => log('Manifest run: ' + e.message));
    } catch (e) { log('Manifest run timer: ' + e.message); }
  }
  // A run that was cut off by a restart: say so once.
  function recover() {
    const s = load(); const cut = s.runs.filter(r => r.status === 'running');
    if (!cut.length) return;
    for (const r of cut) r.status = 'interrupted';
    save(s);
    const r = cut[cut.length - 1];
    notify.send('Manifest run for ' + dayLabel(r.day) + ' was INTERRUPTED', 'The ' + r.mode + ' manifest run that started ' + new Date(r.startedAt).toLocaleString() + ' was cut off because the bridge restarted.\n\n' + (r.mode === 'live' ? 'Some orders may be manifested or invoiced without the invoice email. Check the orders leaving ' + dayLabel(r.day) + ' in the Hub, or press "Run now" on the admin page: it picks up where each order stands.' : 'It was a preview, so nothing was filed.') + '\n\n— Oleum Orders (Pick Check bridge)').catch(() => {});
  }
  function status() {
    const m = c(), s = load(), now = new Date();
    return { mode: m.mode, hour: Number(m.hour) || 0, minute: Number(m.minute) || 0, fallbackEmail: m.fallbackEmail, targetDay: targetDay(now), running: busy,
      hubReady: !!(cfg.erp.enabled && erp.configured()), emailReady: !!(cfg.notify.enabled && cfg.notify.to),
      runs: s.runs.slice(-6).reverse().map((r, i) => ({ id: r.id, day: r.day, mode: r.mode, trigger: r.trigger, startedAt: r.startedAt, finishedAt: r.finishedAt || null, status: r.status, error: r.error || '', counts: r.counts || null, emailed: r.emailed || '', subject: r.subject || '',
        summary: i === 0 ? (r.summary || '') : undefined })) };
  }
  // The pickup day of the latest run that had one of these orders on its list (for the "shortage fixed" link).
  const dayOf = nos => { const want = new Set(nos.map(String)); const r = load().runs.slice().reverse().find(x => (x.orders || []).some(o => want.has(String(o.orderNo)))); return r ? r.day : ''; };
  // The orders live runs have manifested since a moment (for the morning CCRS check), newest run first, one row per order.
  const manifestedSince = ts => { const out = new Map();
    for (const r of load().runs.slice().reverse()) { if (r.mode !== 'live' || !(Date.parse(r.startedAt) >= ts)) continue;
      for (const o of r.orders || []) if (o.result && (o.result.done || []).some(d => /^manifested/.test(d)) && !out.has(String(o.orderNo))) out.set(String(o.orderNo), { orderNo: String(o.orderNo), store: o.store || '', city: o.city || '', day: r.day, manifestedAt: r.startedAt }); }
    return [...out.values()]; };
  return { run, plan, tick, recover, status, targetDay, dayOf, manifestedSince, running: () => !!busy };
})();

// ---------------------------------------------------------------- morning CCRS manifest check (Mon-Thu, through the Hub)
// After an order is manifested, Cultivera uploads the manifest data to the WSLCB's CCRS, and CCRS answers with the official
// manifest (the "Manifest Generated" email). Sometimes that answer never comes and the office has to re-submit the CCRS
// data by hand. Each morning this looks at the orders the bridge's own manifest run manifested most recently (since the
// previous Mon-Thu check time, so Monday covers Thursday's run) and, for one with no accepted CCRS manifest, re-submits the
// data the way the Hub's own "Re-submit CCRS data" button does (cultivera-gateway ccrsSubmitCcrs). It then looks again ccrs.recheckMinutes later and
// emails what arrived. "Has its manifest" = Cultivera shows the CCRS manifest accepted, or an accepted CCRS submission, or
// the "Official CCRS Manifest" document on the order.
// It does not re-submit when: the last submission is recent (CCRS is probably still working on it), CCRS rejected it (the
// data needs fixing first), the CCRS contact details are incomplete, or the order was already re-submitted once (by anyone).
// Cultivera's record is not always right: the WSLCB sometimes emails the manifest and Cultivera never records it. The office
// can mark such an order as received (/api/ccrs/received), and it is then counted as having its manifest.
const ccrsCheck = (() => {
  const FILE = path.join(DATA_DIR, 'ccrs-checks.json');
  const c = () => cfg.ccrs;
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const t = v => String(v == null ? '' : v).trim();
  const rowsOf = r => Array.isArray(r) ? r : (r && Array.isArray(r.Data) ? r.Data : []);
  const dayLabel = day => new Date(day + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const when = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString([], { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
  const mins = s => { const m = Math.round(s / 60); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };
  const STATUS = { 1: 'queued', 2: 'upload failed', 3: 'uploaded, no answer from CCRS', 4: 'rejected by CCRS', 5: 'accepted' };
  let busy = null, followUp = null;

  const load = () => { try { const s = JSON.parse(fs.readFileSync(FILE, 'utf8')); return { runs: s.runs || [], orders: s.orders || {} }; } catch (e) { return { runs: [], orders: {} }; } };
  const save = s => { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(s, null, 1)); } catch (e) { log('CCRS check: could not save its record: ' + e.message); } };
  const saveRun = run => { const s = load(); const i = s.runs.findIndex(r => r.id === run.id); if (i >= 0) s.runs[i] = run; else s.runs.push(run); s.runs = s.runs.slice(-30); save(s); };
  const prune = s => { const cut = Date.now() - 45 * 86400000; for (const k of Object.keys(s.orders)) { const o = s.orders[k]; if (!(o.resubmits || []).some(x => Date.parse(x) > cut) && !(o.received && Date.parse(o.received) > cut)) delete s.orders[k]; } };
  const noteResubmit = no => { const s = load(); const o = s.orders[no] ||= {}; (o.resubmits ||= []).push(new Date().toISOString()); prune(s); save(s); };
  // The office says the CCRS manifest for these orders arrived (by email) although Cultivera does not show it: stop flagging them.
  const markReceived = (nos, on) => { const s = load(); for (const no of nos) { const o = s.orders[no] ||= {}; if (on) o.received = new Date().toISOString(); else delete o.received; } prune(s); save(s); return received(); };
  const received = () => { const s = load(); return Object.keys(s.orders).filter(k => s.orders[k].received).sort().map(k => ({ orderNo: k, at: s.orders[k].received })); };
  const listBody = no => ({ Page: { Skip: 0, Take: 20, Sort: [{ field: 'DateCreated', dir: 'desc' }], HasSortInfo: true }, DateFrom: null, DateTo: null, ReportNames: [12], ManifestRef: '', Status: [], ReportTypes: [], OrderNumber: String(no), ShowUploadDisabledOnly: false });

  // Where one manifested order stands with CCRS. Reads only.
  async function inspect(o) {
    const pl = (await erp.gateway('fulfillmentOrderPickList', {}, { path: o.id })) || {};
    if (pl.CCRSAccepted === true) return { has: true, how: 'accepted by CCRS' + (pl.CCRSAcceptedRejectedDate ? ' ' + when(pl.CCRSAcceptedRejectedDate) : '') };
    const subs = rowsOf(await erp.gateway('ccrsCcrsList', listBody(o.orderNo)))
      .filter(x => Number(x.OrderId) === Number(o.id) || Number(x.OrderNo) === Number(o.orderNo))
      .filter(x => /manifest/i.test(t(x.ReportName)) || Number(x.Report) === 12)
      .sort((a, b) => (Date.parse(b.DateCreated) || 0) - (Date.parse(a.DateCreated) || 0));
    if (subs.some(x => x.Accepted === true || Number(x.Status) === 5)) return { has: true, how: 'a CCRS submission was accepted' };
    const docs = rowsOf(await erp.gateway('ordersFiles', {}, { path: o.id }));
    if (docs.some(d => /official\s*ccrs\s*manifest/i.test(t(d.Name)) && t(d.Path))) return { has: true, how: 'the Official CCRS Manifest is on the order' };
    const latest = subs[0] || null;
    return { has: false, submissions: subs.length, latest: latest ? { status: Number(latest.Status) || 0, at: latest.UploadedDate || latest.DateCreated || '', message: t(latest.UploadMessage) } : null, ccrsMessage: t(pl.CCRSMessage) };
  }
  // CCRS contact details Cultivera insists on before it will report a manifest (same check as the Hub's button).
  async function contactGaps(o) {
    const cc = (await erp.gateway('ccrsOrderCcrsInfo', {}, { path: o.id })) || {};
    const gaps = [];
    if (!t(cc.OriginLicenseePhone)) gaps.push('our licence phone');
    if (!EMAIL.test(t(cc.OriginLicenseeEmailAddress))) gaps.push('our licence email');
    if (!t(cc.DestinationLicenseePhone)) gaps.push('the store\'s CCRS phone');
    if (!EMAIL.test(t(cc.DestinationLicenseeEmailAddress))) gaps.push('the store\'s CCRS email');
    return gaps;
  }

  // The manifested orders on the calendar in the window, each with its CCRS standing and what to do about it.
  // Where "most recently" starts: the check time on the last Mon-Thu before today. Monday looks back to Thursday morning,
  // so it covers Thursday's run and anything manifested from a "shortage fixed" link since.
  const windowStart = now => { const d = new Date(now), h = Number(c().hour) || 0, m = Number(c().minute) || 0;
    for (let i = 1; i <= 7; i++) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() - i, h, m); if (x.getDay() >= 1 && x.getDay() <= 4) return x.getTime(); }
    return now - 7 * 86400000; };
  async function survey(now = Date.now()) {
    const since = windowStart(now);
    const all = manifestRun.manifestedSince(since);
    await pool(all, 5, async o => {
      try { const cult = await getOrder(o.orderNo, true); Object.assign(o, { id: cult.id, status: cult.released ? 'Released' : t(cult.status), cancelled: !!cult.cancelled }); if (!o.store) o.store = cult.customer || ''; }
      catch (e) { o.cultError = e.message; }
    });
    const manifested = all.filter(o => !o.cultError && !o.cancelled && /^(Manifested|Quarantined|Invoiced|Released)$/.test(o.status));
    let lag = 3600, lagNote = '';
    try {
      const st = (await erp.gateway('ccrsStats', {})) || {};
      const vals = [st.CurrentProcessingTimeSeconds, st.Last6Hours && st.Last6Hours.AvgSeconds, st.Last12Hours && st.Last12Hours.AvgSeconds, st.Last24Hours && st.Last24Hours.AvgSeconds].map(Number).filter(v => Number.isFinite(v) && v > 0);
      if (vals.length) { lag = Math.min(4 * 3600, Math.max(900, ...vals)); lagNote = 'CCRS has been taking about ' + mins(Math.max(...vals)) + ' to answer lately.'; }
    } catch (e) {}
    const st = load();
    await pool(manifested, 4, async o => {
      try {
        const r = await inspect(o);
        Object.assign(o, r);
        if (r.has) { o.action = 'ok'; return; }
        const mark = (st.orders[o.orderNo] || {}).received;
        if (mark) { o.action = 'ok'; o.marked = true; o.how = 'marked as received by the office ' + when(mark) + ' (Cultivera does not show it)'; return; }
        const age = r.latest && r.latest.at ? (now - Date.parse(r.latest.at)) / 1000 : null;
        const tried = ((st.orders[o.orderNo] || {}).resubmits || []).length;
        o.last = r.latest ? 'last submission ' + when(r.latest.at) + ': ' + (STATUS[r.latest.status] || 'status ' + r.latest.status) : 'no CCRS submission on record';
        if (r.latest && r.latest.status === 4) { o.action = 'report'; o.reason = (r.latest.message ? 'CCRS said: "' + clip(r.latest.message, 200) + '". ' : '') + 'The data has to be fixed in Cultivera before it is sent again'; return; }
        if (age != null && age < lag) { o.action = 'wait'; o.reason = 'submitted ' + mins(age) + ' ago; CCRS is probably still working on it'; return; }
        if (r.submissions >= 2 || tried >= 1) { o.action = 'report'; o.reason = 'Already re-submitted once (' + (r.submissions || 1) + ' submissions, none answered in Cultivera), so it is not sent again. The CCRS manifest may have come by email without Cultivera recording it: look in the ' + (c().inbox || 'office') + ' inbox. If it is there, mark the order as received on /admin; if not, re-submit it by hand'; return; }
        const gaps = await contactGaps(o);
        if (gaps.length) { o.action = 'report'; o.reason = 'Cultivera will not report this manifest without ' + gaps.join(', ') + ': fill that in on the order\'s Manifest Information page, then re-submit'; return; }
        o.action = 'resubmit';
      } catch (e) { o.action = 'report'; o.reason = 'could not be checked through the Hub (' + e.message + ')'; }
    });
    let blocked = '';
    try { const acc = await erp.access(); blocked = acc.can('ccrsSubmitCcrs') || ''; } catch (e) {}
    return { since, lagNote, blocked, checked: manifested, changed: all.filter(o => !o.cultError && !manifested.includes(o)).map(o => 'ORD-' + o.orderNo + ' (' + (o.cancelled ? 'cancelled' : o.status || 'unknown') + ')'), unreadable: all.filter(o => o.cultError).map(o => o.orderNo) };
  }

  function summaryText(run) {
    const line = o => 'ORD-' + o.orderNo + '  ' + (o.store || '') + '  (leaves ' + dayLabel(o.day) + ', ' + o.status + ')';
    const ok = run.orders.filter(o => o.action === 'ok'), todo = run.orders.filter(o => o.action === 'resubmit'), wait = run.orders.filter(o => o.action === 'wait'), rep = run.orders.filter(o => o.action === 'report');
    const out = [];
    if (run.followUpOf) out.push('Second look, ' + c().recheckMinutes + ' minutes after the ' + (run.trigger === 'schedule' ? 'morning ' : '') + 'check.', '');
    else if (run.mode === 'preview') out.push('PREVIEW ONLY. Nothing was re-submitted. This is what the morning CCRS check found and would do.', '');
    if (run.error) out.push('THE CHECK STOPPED: ' + run.error, '');
    const sinceTxt = new Date(run.since).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    if (!run.orders.length && !run.error) out.push('The manifest run has not manifested any order since ' + sinceTxt + ', so there was nothing to check.', '');
    else out.push('Orders the manifest run manifested since ' + sinceTxt + ': ' + run.orders.length + '. With their CCRS manifest: ' + ok.length + '. Without: ' + (run.orders.length - ok.length) + '.', '');
    if (run.blocked && todo.length) out.push('ATTENTION: re-submitting is not allowed: ' + run.blocked + '.', '');
    if (todo.length) {
      out.push(run.followUpOf ? 'STILL WITHOUT A CCRS MANIFEST (' + todo.length + ')' : run.mode === 'live' ? 'RE-SUBMITTED (' + todo.filter(o => o.result && o.result.ok).length + ' of ' + todo.length + ')' : 'WOULD RE-SUBMIT (' + todo.length + ')');
      for (const o of todo) out.push(line(o), '   ' + o.last, ...(o.result ? ['   ' + (o.result.ok ? 're-submitted ' + when(o.result.at) : 'RE-SUBMIT FAILED: ' + o.result.error)] : []));
      out.push('');
    }
    if (wait.length) { out.push('WAITING ON CCRS (' + wait.length + '): not re-submitted'); for (const o of wait) out.push(line(o), '   ' + o.reason); out.push(''); }
    if (rep.length) { out.push('NEEDS A PERSON (' + rep.length + ')'); for (const o of rep) out.push(line(o), '   ' + (o.last ? o.last + '. ' : '') + o.reason); out.push(''); }
    const marked = run.orders.filter(o => o.marked);
    if (marked.length) { out.push('MARKED AS RECEIVED BY THE OFFICE (' + marked.length + '): counted as having their manifest'); for (const o of marked) out.push(line(o)); out.push(''); }
    if (run.arrived && run.arrived.length) { out.push('ARRIVED SINCE THE FIRST CHECK (' + run.arrived.length + ')'); for (const o of run.arrived) out.push(line(o), '   ' + o.how); out.push(''); }
    if (run.lagNote) out.push(run.lagNote);
    if (run.changed && run.changed.length) out.push('Not checked, because Cultivera no longer shows them as manifested: ' + run.changed.join(', ') + '.');
    if (run.unreadable && run.unreadable.length) out.push('Could not be read from Cultivera: ' + run.unreadable.map(n => 'ORD-' + n).join(', ') + '.');
    out.push('', 'Settings and the on/off switch: ' + (cfg.publicUrl || '').replace(/\/+$/, '') + '/admin', '', '— Oleum Orders (Pick Check bridge)');
    return out.join('\n');
  }

  // One check. opts: { mode: 'preview'|'live', trigger, only: [order numbers], followUpOf: run id }
  async function run(opts = {}) {
    if (busy) throw httpError(409, 'A CCRS check is already in progress.');
    if (!cfg.erp.enabled || !erp.configured()) throw httpError(400, 'The Hub link is off. Turn it on at /admin first.');
    const mode = opts.mode === 'live' ? 'live' : 'preview';
    const id = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const rec = { id, mode, trigger: opts.trigger || 'manual', ranOn: localDay(Date.now()), startedAt: new Date().toISOString(), status: 'running', orders: [], since: Date.now(), followUpOf: opts.followUpOf || '' };
    busy = { id, mode, startedAt: rec.startedAt, step: 'reading the orders' };
    saveRun(rec);
    log('CCRS check (' + (opts.followUpOf ? 'second look' : mode + ', ' + rec.trigger) + ') started');
    try {
      const s = await survey();
      Object.assign(rec, { since: s.since, lagNote: s.lagNote, blocked: s.blocked, unreadable: s.unreadable, changed: s.changed });
      const slim = o => ({ orderNo: o.orderNo, id: o.id, store: o.store, day: o.day, status: o.status, action: o.action, how: o.how || '', last: o.last || '', reason: o.reason || '', marked: !!o.marked });
      rec.orders = s.checked.map(slim);
      if (opts.followUpOf) {
        // second look: nothing is re-submitted; say which of the morning's missing ones have arrived
        const prev = load().runs.find(r => r.id === opts.followUpOf), was = new Set(((prev && prev.orders) || []).filter(o => o.action !== 'ok').map(o => o.orderNo));
        rec.arrived = rec.orders.filter(o => o.action === 'ok' && was.has(o.orderNo));
        rec.firstResubmitted = (prev && prev.counts && prev.counts.resubmitted) || 0;
      } else {
        const only = Array.isArray(opts.only) && opts.only.length ? new Set(opts.only.map(x => String(x).replace(/\D/g, '')).filter(Boolean)) : null;
        if (only) for (const o of rec.orders) if (o.action === 'resubmit' && !only.has(o.orderNo)) { o.action = 'report'; o.reason = 'left out on purpose: this check was limited to ' + [...only].map(n => 'ORD-' + n).join(', '); }
        if (mode === 'live' && !s.blocked) {
          let n = 0;
          for (const o of rec.orders.filter(x => x.action === 'resubmit')) {
            if (++n > (Number(c().maxPerRun) || 30)) { o.action = 'report'; o.reason = 'not re-submitted: more than ' + c().maxPerRun + ' orders were missing their manifest in one check, which looks like a CCRS outage'; continue; }
            busy.step = 'ORD-' + o.orderNo + ': re-submitting CCRS data'; lastEventAt = Date.now();
            try { await erp.gateway('ccrsSubmitCcrs', {}, { path: o.id, confirm: true, idempotencyKey: 'bridge-ccrs-' + id + '-' + o.orderNo }); o.result = { ok: true, at: new Date().toISOString() }; noteResubmit(o.orderNo); }
            catch (e) { o.result = { ok: false, error: e.message }; }
            const msg = 'ORD-' + o.orderNo + (o.result.ok ? ': CCRS data re-submitted (' + o.last + ')' : ': CCRS re-submit FAILED: ' + o.result.error);
            log('CCRS check: ' + msg);
            try { appendEvents([{ ts: Date.now(), picker: 'bridge', orderNo: o.orderNo, customer: o.store, event: o.result.ok ? 'ccrs_resubmitted' : 'ccrs_resubmit_failed', product: '', lot: '', before: 0, after: 0, target: 0, detail: clip(msg, 600) }]); } catch (e) {}
            saveRun(rec);
          }
        }
      }
      rec.status = 'finished';
    } catch (e) { rec.status = 'error'; rec.error = e.message; log('CCRS check stopped: ' + e.message); }
    rec.finishedAt = new Date().toISOString();
    const missing = rec.orders.filter(o => o.action !== 'ok'), sent = rec.orders.filter(o => o.result && o.result.ok).length, would = rec.orders.filter(o => o.action === 'resubmit').length;
    rec.counts = { checked: rec.orders.length, missing: missing.length, resubmitted: sent, wouldResubmit: would };
    rec.summary = summaryText(rec);
    rec.subject = rec.error ? 'CCRS manifest check STOPPED: ' + clip(rec.error, 120)
      : opts.followUpOf ? 'CCRS manifests, second look: ' + (missing.length ? missing.length + ' still missing' : 'all ' + rec.orders.length + ' received')
      : !missing.length ? 'CCRS manifests: all ' + rec.orders.length + ' received'
      : mode === 'live' ? 'CCRS manifests: ' + missing.length + ' missing, ' + sent + ' re-submitted' : 'CCRS manifest check PREVIEW: ' + missing.length + ' missing, would re-submit ' + would + ' (nothing was sent)';
    // a second look is worth an email when a manifest arrived, or when one that was re-submitted is still missing
    const quiet = opts.followUpOf && !rec.error && !(rec.arrived && rec.arrived.length) && !(missing.length && rec.firstResubmitted);
    if (opts.email !== false && !quiet && (rec.orders.length || rec.error || rec.trigger !== 'schedule')) { const r = await notify.send(rec.subject, rec.summary); rec.emailed = r.ok ? 'sent' : 'not sent: ' + r.message; }
    saveRun(rec);
    busy = null;
    log('CCRS check ' + rec.status + ': ' + rec.orders.length + ' manifested orders, ' + missing.length + ' without a CCRS manifest, ' + sent + ' re-submitted');
    // look again later when something was re-submitted or is still waiting on CCRS
    if (!opts.followUpOf && rec.status === 'finished' && mode === 'live' && (sent || rec.orders.some(o => o.action === 'wait')) && Number(c().recheckMinutes) > 0) {
      clearTimeout(followUp);
      followUp = setTimeout(() => run({ mode: 'preview', trigger: rec.trigger, followUpOf: id }).catch(e => log('CCRS second look: ' + e.message)), Number(c().recheckMinutes) * 60000);
    }
    return rec;
  }

  // Timer: Mon-Thu at ccrs.hour:minute, once per day (later the same day if the bridge was not running then).
  function tick() {
    try {
      const m = c(); if (busy || m.mode === 'off' || !cfg.erp.enabled || !erp.configured() || manifestRun.running()) return;
      const now = new Date(), today = localDay(now.getTime()), dow = now.getDay();
      if (dow < 1 || dow > 4) return;
      if (load().runs.some(r => r.trigger === 'schedule' && r.ranOn === today && !r.followUpOf)) return;
      if (now < new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(m.hour) || 0, Number(m.minute) || 0)) return;
      run({ mode: m.mode, trigger: 'schedule' }).catch(e => log('CCRS check: ' + e.message));
    } catch (e) { log('CCRS check timer: ' + e.message); }
  }
  function status() {
    const m = c(), s = load();
    return { mode: m.mode, hour: Number(m.hour) || 0, minute: Number(m.minute) || 0, recheckMinutes: Number(m.recheckMinutes) || 0, received: received(), running: busy, secondLookPending: !!(followUp && !followUp._destroyed),
      hubReady: !!(cfg.erp.enabled && erp.configured()), emailReady: !!(cfg.notify.enabled && cfg.notify.to),
      runs: s.runs.slice(-6).reverse().map((r, i) => ({ id: r.id, mode: r.mode, trigger: r.trigger, startedAt: r.startedAt, finishedAt: r.finishedAt || null, status: r.status, error: r.error || '', counts: r.counts || null, emailed: r.emailed || '', subject: r.subject || '', secondLook: !!r.followUpOf, summary: i === 0 ? (r.summary || '') : undefined })) };
  }
  return { run, tick, status, markReceived, running: () => !!busy };
})();

const { productLine } = require('./locations.js');
// ---------------------------------------------------------------- slot map: where every lot sits (one lot per slot)
// Takes over from the Inventory Key workbook once config slotMap.use is on (the switch is on /slots). Until then it is
// filled in and checked alongside the workbook, and pick lists keep reading the workbook.
//   stock = every lot Cultivera has on hand right now: units for sale, plus units held by orders that are not released.
//   slots = the shelves, in data/slots.json. One lot per slot. A lot is put in a slot from the gun (scan the lot, scan the
//           slot) or on /slots. A slot empties when its lot is moved or taken out by a person. A lot that sells out stays
//           in its slot, marked sold out.
const stock = (() => {
  let snap = null, busy = null, lastError = '';
  const post = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  // Orders the gun has finished picking: their units have left the shelf even though Cultivera holds them until release.
  function pickedOrders() {
    const set = new Set(), now = Date.now();
    for (const e of readEvents(localDay(now - 30 * 86400000), localDay(now))) if (e.event === 'order_complete' || e.event === 'order_verified') set.add(String(e.orderNo));
    return set;
  }
  // A failed call fails the whole build: a partial list must never be taken for "that lot is gone".
  async function build() {
    const products = []; let total = Infinity;
    for (let skip = 0; skip < total && skip < 6000; skip += 200) {
      const r = await post('/v1/product/available-products', { ProductName: '', ProductLines: [], SubProductLines: [], Strains: [], ProductTagIds: [], MinPrice: null, MaxPrice: null, filterStatus: 0, ClientId: null,
        MinThca: null, MaxThca: null, MinThc: null, MaxThc: null, MinCbd: null, MaxCbd: null, MinTotal: null, MaxTotal: null, IsNonCannabis: false,
        Page: { take: 200, skip, page: skip / 200 + 1, pageSize: 200, sort: [{ field: 'ProductName', dir: 'asc' }] } });
      const rows = (r && r.Data) || []; total = num(r && r.Count); products.push(...rows);
      if (rows.length < 200) break;
    }
    const lots = new Map();
    await pool(products, 6, async p => {
      const rows = await post('/v1/product/available-batchs/' + p.Id);
      for (const b of Array.isArray(rows) ? rows : []) {
        const bc = String(b.Barcode || '').replace(/\D/g, ''); if (!bc) continue;
        lots.set(bc, { barcode: bc, product: p.ProductName || '', line: p.SubProductLine || p.ProductLine || '', units: num(b.UnitsAvailable), onOrders: 0, toPick: 0 });
      }
    });
    const res = await post('/v1/fulfillment/orders', { Page: { Skip: 0, Take: 500, Sort: [{ field: 'EstimateDeliveryDate', dir: 'desc' }], HasSortInfo: true },
      ShowSubmitted: true, ShowPartiallySublotted: true, ShowSublotted: true, ShowManifested: true, ShowQuarantined: true, ShowInvoiced: true,
      ShowBackorders: false, ShowOnlyNonCannabis: false, HideNonSamplesOnly: false, HideSamplesOnly: false, HideReleased: true, HideCancelled: true, PartnerName: '' });
    const orders = ((res && res.Data) || []).filter(o => !o.IsCanceled && !o.IsCancelled && !o.Released);
    const picked = pickedOrders();
    await pool(orders, 6, async o => {
      const pl = await rawPickList(o.OrderId);
      for (const p of pl.PickProducts || []) for (const a of p.Allocations || []) {
        const bc = String(a.Barcode || '').replace(/\D/g, ''), n = num(a.UnitsAllocated);
        if (!bc || !(n > 0)) continue;
        const l = lots.get(bc) || { barcode: bc, product: p.ProductName || '', line: productLine(p.ProductName || '', p.ProductStrain || '') || '', units: 0, onOrders: 0, toPick: 0 };
        l.onOrders += n; if (!picked.has(String(o.OrderNo))) l.toPick += n;
        lots.set(bc, l);
      }
    });
    snap = { at: Date.now(), lots, products: products.length, orders: orders.length }; lastError = '';
    return snap;
  }
  // The list, at most maxAge old. When Cultivera cannot be read, a list up to 6 hours old still serves lookups.
  function get(maxAge) {
    if (snap && Date.now() - snap.at < (maxAge == null ? 10 * 60000 : maxAge)) return Promise.resolve(snap);
    if (!busy) busy = build().catch(e => { lastError = e.message; log('Stock list: ' + e.message); if (snap && Date.now() - snap.at < 6 * 3600000) return snap; throw e; }).finally(() => { busy = null; });
    return busy;
  }
  // A scanned or typed lot: the whole barcode, or its last 4+ digits when only one lot in stock ends that way.
  function find(s, code) {
    const d = String(code || '').replace(/\D/g, '');
    if (d.length < 4) return { none: true };
    if (s.lots.has(d)) return { lot: s.lots.get(d) };
    if (d.length >= 17) return { none: true };
    const hits = [...s.lots.values()].filter(l => l.barcode.endsWith(d));
    return hits.length === 1 ? { lot: hits[0] } : hits.length ? { many: hits } : { none: true };
  }
  const inStock = l => !!l && (l.units > 0 || l.toPick > 0);   // still on the shelf: for sale, or waiting to be picked for an order

  // Cultivera's Inventory > Batches list (POST /v1/product/get-product-batches/): every lot with stock, whether or not
  // clients can order it. This is where a lot that is packaged but not for sale yet gets its barcode and product name.
  // Whether clients can order it is decided one level up, on the Manage Menu page (POST /v1/product/menu, Status 1 =
  // Available): the lot's parent product is Available there, or it is not. The batch's own Availability flag is not
  // used. Both are read-only.
  let menuSnap = null;
  async function menu(maxAge) {
    if (menuSnap && Date.now() - menuSnap.at < (maxAge == null ? 10 * 60000 : maxAge)) return menuSnap.ids;
    const ids = new Set(); let total = Infinity;
    for (let skip = 0; skip < total && skip < 20000; skip += 1000) {
      const r = await post('/v1/product/menu', { Page: { take: 1000, skip, page: skip / 1000 + 1, pageSize: 1000, sort: [{ field: 'ProductName', dir: 'asc' }] }, FilterKey: '', Status: 1, ProductLineIds: [], SubProductLineIds: [], ProductTagIds: [], IsNonCannabis: false, InventoryTypeCode: null });
      const rows = (r && r.Data) || []; total = num(r && r.Count);
      for (const p of rows) if (p.AvailableForSale !== false) ids.add(Number(p.ProductId));
      if (rows.length < 1000) break;
    }
    menuSnap = { at: Date.now(), ids };
    return ids;
  }
  const batchBody = (take, skip, extra) => Object.assign({ Page: { take, skip, page: skip / take + 1, pageSize: take, sort: [{ field: 'BatchDate', dir: 'desc' }] }, FilterKey: '', Status: 0, Barcode: null, FilterStatus: null,
    Rooms: [], ShowWithoutStock: false, Locations: [], ProductId: null, ShowNoTestResult: false, HideLockedBatches: false, ShowOnlyExcluded: false, ShowOnlyB2BListed: false, UseScanBarcodes: false, ScanBarcodes: [], IsNonCannabis: false }, extra || {});
  const batchLot = (b, onMenu) => ({ barcode: String(b.Barcode || '').replace(/\D/g, ''), product: b.ProductName || b.Name || '', line: b.SubProductLine || b.ProductLine || '', units: 0, onOrders: 0, toPick: 0,
    onHand: num(b.RemainingQuantity), free: num(b.RemainingQuantity) - num(b.UnitsAllocated) - num(b.UnitsOnHold), onMenu: onMenu.has(Number(b.ProductId)), notForSale: true });
  // One lot that is not on the for-sale list, by its whole barcode or its last 4+ digits (Cultivera matches the digits
  // anywhere in the barcode; only lots that END in them count here).
  async function batch(code) {
    const d = String(code || '').replace(/\D/g, '');
    if (d.length < 4 || d.length > 17) return { none: true };
    const [r, onMenu] = await Promise.all([post('/v1/product/get-product-batches/', batchBody(200, 0, { Barcode: d })), menu()]);
    const seen = new Set(), hits = [];
    for (const b of (r && r.Data) || []) { const l = batchLot(b, onMenu); if (!l.barcode || !l.barcode.endsWith(d) || seen.has(l.barcode)) continue; seen.add(l.barcode); hits.push(l); }
    return hits.length === 1 ? { lot: hits[0] } : hits.length ? { many: hits } : { none: true };
  }
  // A lot Cultivera has no stock for at all: its barcode and product name, from the depleted batches list
  // (POST /v1/product/get-depleted-product-batches/, read-only). Not found there = Cultivera has never had that barcode.
  async function depleted(code) {
    const d = String(code || '').replace(/\D/g, '');
    if (d.length < 4 || d.length > 17) return null;
    const r = await post('/v1/product/get-depleted-product-batches/', { Page: { take: 200, skip: 0, page: 1, pageSize: 200, sort: [{ field: 'BatchDate', dir: 'desc' }] }, FilterKey: '', Status: 0, Barcode: d, FilterStatus: null, Rooms: [], ShowWithoutStock: false, Locations: [] });
    const hits = new Map();
    for (const b of (r && r.Data) || []) { const bc = String(b.Barcode || '').replace(/\D/g, ''); if (bc && bc.endsWith(d)) hits.set(bc, { barcode: bc, product: b.ProductName || b.Name || '', line: b.SubProductLine || b.ProductLine || '' }); }
    return hits.size === 1 ? [...hits.values()][0] : null;
  }
  // The whole Batches list, by barcode (about 3 seconds; kept 10 minutes).
  let batchSnap = null;
  async function batches(maxAge) {
    if (batchSnap && Date.now() - batchSnap.at < (maxAge == null ? 10 * 60000 : maxAge)) return batchSnap;
    const lots = new Map(), onMenu = await menu(maxAge); let total = Infinity;
    for (let skip = 0; skip < total && skip < 20000; skip += 2000) {
      const r = await post('/v1/product/get-product-batches/', batchBody(2000, skip));
      const rows = (r && r.Data) || []; total = num(r && r.Count);
      for (const b of rows) { const l = batchLot(b, onMenu); if (l.barcode) lots.set(l.barcode, l); }
      if (rows.length < 2000) break;
    }
    return (batchSnap = { at: Date.now(), lots });
  }
  return { get, find, inStock, batch, batches, depleted, error: () => lastError, peek: () => snap };
})();

const slots = (() => {
  const FILE = path.join(DATA_DIR, 'slots.json'), LOG = path.join(DATA_DIR, 'slot-log.jsonl');
  let data = null;
  const keyOf = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const load = () => { if (!data) { try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { data = { slots: [] }; } if (!Array.isArray(data.slots)) data.slots = []; } return data; };
  const save = () => { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(data, null, 1)); fs.renameSync(FILE + '.tmp', FILE); };
  const bySlot = code => { const k = keyOf(code); return k ? load().slots.find(s => keyOf(s.code) === k) : null; };
  const byLot = bc => load().slots.find(s => s.lot && s.lot.barcode === bc);
  // A lot on the map that Cultivera has never listed (put away before it was for sale), found by the digits typed or scanned.
  const pending = (s, d) => load().slots.find(x => x.lot && !x.lot.seen && !s.lots.has(x.lot.barcode) && (x.lot.barcode.endsWith(d) || d.endsWith(x.lot.barcode)));
  // Such a lot, put away under its last digits, takes its real barcode and name once Cultivera lists exactly one lot ending in them.
  function link(s) {
    let changed = false;
    for (const slot of load().slots) {
      const l = slot.lot; if (!l || l.seen || l.barcode.length >= 17) continue;
      const hits = [...s.lots.values()].filter(x => x.barcode.endsWith(l.barcode));
      if (hits.length !== 1 || byLot(hits[0].barcode)) continue;
      l.barcode = hits[0].barcode; l.product = hits[0].product; l.line = hits[0].line || ''; l.seen = true; changed = true;
      record('linked', 'bridge', slot, l, 'Cultivera now lists this lot');
    }
    return changed;
  }
  const who = v => clip(v, 60) || cfg.pickerName;
  // Every change is kept in data/slot-log.jsonl (its own file: these are not order events).
  function record(what, by, slot, lot, detail) {
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), what, by, slot: slot ? slot.code : '', product: lot ? lot.product : '', lot: lot ? lot.barcode : '', detail: detail || '' }) + '\n'); } catch (e) {}
    log('Slots: ' + what + ' ' + (slot ? slot.code : '') + (lot ? ' ' + lot.product + ' (…' + lot.barcode.slice(-6) + ')' : '') + (detail ? ' — ' + detail : '') + ' by ' + by);
  }
  function recent(n) {
    try { return fs.readFileSync(LOG, 'utf8').trim().split('\n').slice(-n).reverse().map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); } catch (e) { return []; }
  }
  // Location history: where a lot has been, read from the change log. One "stay" per lot per slot: when it was put there
  // (scan, move, workbook) and when and why it left (moved, taken out, replaced, sold out). Found by product name, by
  // barcode digits or by slot name; with nothing typed, the lots that left a slot most recently and are in no slot now.
  // A lot the workbook placed has no line of its own in the log: its stay starts at the workbook reading before it left.
  function history(o) {
    const rows = []; try { for (const line of fs.readFileSync(LOG, 'utf8').split('\n')) { if (!line.trim()) continue; try { rows.push(JSON.parse(line)); } catch (e) {} } } catch (e) {}
    const stays = [], open = new Map(), lastEnd = new Map(), books = [];
    const same = (a, b) => !!a && !!b && (a === b || a.endsWith(b) || b.endsWith(a));
    const make = (slotCode, bc, product, from, by, how, note) => { const st = { slot: slotCode, barcode: bc, product: product || '', names: new Set(product ? [product] : []), from: from || '', fromBy: by || '', how, fromNote: note || '', approx: false, to: '', toBy: '', why: '', gone: false, counts: [], notes: [] }; stays.push(st); return st; };
    const named = (st, product) => { if (product) { st.names.add(product); st.product = product; } };
    const end = (st, at, by, why) => { const k = keyOf(st.slot); st.to = at; st.toBy = by || ''; st.why = why; if (open.get(k) === st) open.delete(k); if (!(lastEnd.get(k) > at)) lastEnd.set(k, at); };
    // A stay the log has no start for (the workbook placed the lot, or the line is missing): it starts at the workbook
    // reading that came after the slot was last emptied and before the lot left. More than one such reading: the first.
    const synth = (slotCode, bc, product, before) => {
      const k = keyOf(slotCode), after = lastEnd.get(k) || '', c = books.filter(b => b.at < before && b.at > after);
      const st = make(slotCode, bc, product, c.length ? c[0].at : '', c.length ? c[0].by : '', c.length ? 'workbook' : '', '');
      st.approx = c.length > 1; return st;
    };
    for (const x of rows) {
      if (x.what === 'workbook read') { if (/(^|\D)[1-9]\d* lots placed/.test(x.detail || '')) books.push(x); continue; }
      const k = keyOf(x.slot); if (!k || !x.lot) continue;
      let cur = open.get(k);
      if (x.what === 'put' || x.what === 'move') {
        if (cur && same(cur.barcode, x.lot)) { named(cur, x.product); continue; }
        if (cur) end(cur, x.at, x.by, 'Replaced by ' + (x.product || 'another lot'));
        let from = '';
        for (const st of [...open.values()]) if (same(st.barcode, x.lot)) { from = st.slot; end(st, x.at, x.by, 'Moved to ' + x.slot); }
        const m = /^from ([^,]+)/.exec(x.detail || '');
        if (!from && m) { from = m[1].trim(); end(synth(from, x.lot, x.product, x.at), x.at, x.by, 'Moved to ' + x.slot); }
        open.set(k, make(x.slot, x.lot, x.product, x.at, x.by, from ? 'move' : 'put', from ? 'Moved from ' + from : /^put back/.test(x.detail || '') ? 'Put back after it was emptied automatically' : ''));
      } else if (x.what === 'out') {
        const d = x.detail || '';
        const why = /^count is 0/.test(d) ? 'Sold out: count reached 0 in Cultivera. Emptied automatically (the rule until Dec 23, 2026)' : /^audit: the slot is empty/.test(d) ? 'Audit: the slot was found empty' : /^replaced by /.test(d) ? 'Replaced by ' + d.slice(12) : d === 'taken out by hand' ? 'Taken out by hand' : d || 'Taken out';
        if (cur && !same(cur.barcode, x.lot)) { cur.gone = true; open.delete(k); cur = null; }
        const st = cur || synth(x.slot, x.lot, x.product, x.at);
        named(st, x.product); if (x.lot.length > st.barcode.length) st.barcode = x.lot;
        end(st, x.at, x.by, why);
      } else if (x.what === 'sold out' || x.what === 'in stock again') {
        if (cur && same(cur.barcode, x.lot)) cur.notes.push({ at: x.at, what: x.what, detail: x.what === 'in stock again' ? x.detail || '' : '' });
      } else if (x.what === 'linked') {
        if (!cur) open.set(k, cur = make(x.slot, x.lot, x.product, '', '', '', ''));
        cur.barcode = x.lot; named(cur, x.product);
      }
    }
    // What the map holds now settles which stays are still open.
    for (const [k, st] of [...open]) { const slot = bySlot(st.slot); if (!slot || !slot.lot || !same(slot.lot.barcode, st.barcode)) { st.gone = true; open.delete(k); } else { st.barcode = slot.lot.barcode; named(st, slot.lot.product); } }
    for (const slot of load().slots) { const l = slot.lot; if (l && !open.get(keyOf(slot.code))) open.set(keyOf(slot.code), make(slot.code, l.barcode, l.product, l.at, l.by, /^workbook/.test(l.how || '') ? 'workbook' : 'put', '')); }
    const here = new Set(open.values());
    for (const r of auditRows()) {
      if (r.counted == null || !r.barcode) continue;
      // The audit line is written just after the change it belongs to: a few seconds either side still count as that stay.
      const t = Date.parse(r.at), st = stays.find(x => same(x.barcode, r.barcode) && keyOf(x.slot) === keyOf(r.slot) && !x.gone && (!x.from || t >= Date.parse(x.from) - 5000) && (!x.to || t <= Date.parse(x.to) + 5000));
      if (!st) continue;
      st.counts.push({ at: r.at, units: r.counted, by: r.by || '', kind: r.kind || '', expected: r.expected == null ? null : r.expected });
      if ((r.kind === 'zero' || r.kind === 'never') && st.from && Math.abs(t - Date.parse(st.from)) <= 5000) st.audit = true;
    }
    const q = clip(String((o && o.q) || '').trim(), 80), digits = q.replace(/[\s.…-]/g, ''), norm = v => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const byCode = /^\d{3,}$/.test(digits), slotKey = !byCode && q && stays.some(st => keyOf(st.slot) === keyOf(q)) ? keyOf(q) : '';
    const mode = !q ? 'recent' : byCode ? 'barcode' : slotKey ? 'slot' : 'name';
    const lots = new Map();
    for (const st of slotKey ? stays.filter(x => keyOf(x.slot) === slotKey) : stays) {
      let g = lots.get(st.barcode); if (!g) lots.set(st.barcode, g = { barcode: st.barcode, product: '', names: new Set(), now: '', left: '', last: '', stays: [] });
      g.stays.push(st); for (const n of st.names) g.names.add(n);
    }
    // The slot a lot is in now is looked up across every stay, also when only one slot's stays are listed.
    const nowIn = new Map(); for (const st of here) nowIn.set(st.barcode, st.slot);
    let list = [...lots.values()];
    for (const g of list) {
      g.stays.sort((a, b) => (a.from || a.to).localeCompare(b.from || b.to));
      const lastStay = g.stays[g.stays.length - 1];
      // The name: the latest one recorded, but a real name before the stand-in a never-listed lot is put away under.
      const real = n => !!n && !/^Lot not listed in Cultivera/.test(n);
      g.product = [...g.stays].reverse().map(st => st.product).find(real) || [...g.names].reverse().find(real) || lastStay.product || ''; g.now = nowIn.get(g.barcode) || '';
      for (const st of g.stays) { if (st.to > g.left) g.left = st.to; const t = st.to || st.from; if (t > g.last) g.last = t; }
    }
    if (mode === 'recent') list = list.filter(g => !g.now && g.left).sort((a, b) => b.left.localeCompare(a.left));
    else {
      if (mode === 'barcode') list = list.filter(g => g.barcode.includes(digits));
      if (mode === 'name') { const words = norm(q).split(' ').filter(Boolean); list = list.filter(g => { const hay = ' ' + norm([...g.names].join(' ')) + ' '; return words.every(w => hay.includes(w)); }); }
      list.sort((a, b) => b.last.localeCompare(a.last));
    }
    const max = mode === 'recent' ? 40 : 80;
    return { q, mode, slot: slotKey ? (g => g ? g.code : q)(bySlot(q)) : '', total: list.length, since: rows.length ? rows[0].at : '',
      lots: list.slice(0, max).map(g => ({ barcode: g.barcode, product: g.product, names: [...g.names].filter(n => n && n !== g.product), now: g.now,
        stays: g.stays.map(st => ({ slot: st.slot, from: st.from, fromBy: st.fromBy, how: st.how, fromNote: st.fromNote, audit: !!st.audit, approx: st.approx, to: st.to, toBy: st.toBy, why: st.why, gone: st.gone, here: here.has(st), counts: st.counts, notes: st.notes })) })) };
  }
  // Audit: what should be on the shelf for a lot (for sale plus waiting to be picked; all of it when it is not for sale
  // yet; nothing when Cultivera has no stock for it). A lot with fewer than slotMap.audit.countUnder has to be counted.
  const countUnder = () => Number((cfg.slotMap.audit || {}).countUnder) || 10;
  const shelf = l => l.unknown ? 0 : l.notForSale ? num(l.onHand) : num(l.units) + num(l.toPick);
  const needCount = l => !!l.unknown || shelf(l) < (countUnder());
  const pubLot = l => ({ barcode: l.barcode, product: l.product, line: l.line || '', units: l.units || 0, onOrders: l.onOrders || 0, toPick: l.toPick || 0, unknown: !!l.unknown,
    notForSale: !!l.notForSale, onMenu: !!l.onMenu, onHand: l.onHand || 0, noStock: !!l.unknown, zero: !!l.zero, needCount: needCount(l) });
  async function inDepleted(d) { try { return await stock.depleted(d); } catch (e) { log('Depleted lookup: ' + e.message); return null; } }
  // A lot that is not on the for-sale list: is it in Cultivera's Batches? When Batches cannot be read the answer is "not found".
  async function inBatches(d) { try { return await stock.batch(d); } catch (e) { log('Batches lookup: ' + e.message); return { none: true }; } }
  function pubSlot(slot, s) {
    if (!slot.lot) return { code: slot.code, area: slot.area || '', lot: null, check: slot.check || null };
    const live = s ? s.lots.get(slot.lot.barcode) : null;
    return { code: slot.code, area: slot.area || '', lot: { barcode: slot.lot.barcode, product: (live && live.product) || slot.lot.product, line: (live && live.line) || slot.lot.line || '', at: slot.lot.at, by: slot.lot.by, how: slot.lot.how || '',
      units: live ? live.units : 0, onOrders: live ? live.onOrders : 0, toPick: live ? live.toPick : 0, inStock: s ? stock.inStock(live) : null, seen: !!slot.lot.seen, toCheck: !!slot.lot.toCheck, soldOut: slot.lot.soldOut && !(s && stock.inStock(live)) ? slot.lot.soldOut.at : '' } };
  }

  // Put a lot in a slot. The lot leaves whatever slot it was in. A slot that holds another lot is not overwritten unless
  // replace is set (the gun asks first). force: a lot Cultivera does not list yet (packaged, not yet for sale).
  async function put(b) {
    const by = who(b.by), slot = bySlot(b.slot), audit = b.audit === true;
    if (!slot) throw httpError(404, 'There is no slot called "' + clip(b.slot, 20) + '". Slots are added on the Inventory page.');
    const d = String(b.lot || '').replace(/\D/g, '');
    let s = await stock.get(), f = stock.find(s, b.lot);
    // Not on the list: read Cultivera again before saying so (a lot made for sale a few minutes ago is not on an older list).
    if (!f.lot && !f.many && d.length >= 4 && Date.now() - s.at > 2 * 60000) { try { s = await stock.get(0); f = stock.find(s, b.lot); } catch (e) {} }
    let lot;
    if (f.lot) lot = f.lot;
    else if (f.many) throw httpError(409, 'Those digits match ' + f.many.length + ' lots in stock. Scan the label, or type more digits.');
    else if (d.length < 4 || d.length > 17) throw httpError(400, 'Scan the lot label, or type at least the last 4 digits of its barcode.');
    else {
      // Not for sale and not on an open order. If Cultivera's Batches has it (packaged, not on the menu yet) it is put away
      // under its real barcode and name. Otherwise it can still be put away under the digits given.
      const held = pending(s, d), bf = await inBatches(d);
      if (bf.many) throw httpError(409, 'Those digits match ' + bf.many.length + ' lots in Cultivera. Scan the label, or type more digits.');
      if (bf.lot) {
        // the same lot may already sit in a slot under its last digits only: it takes its real barcode and name first
        if (held && held.lot.barcode !== bf.lot.barcode && bf.lot.barcode.endsWith(held.lot.barcode) && !byLot(bf.lot.barcode)) { held.lot.barcode = bf.lot.barcode; held.lot.product = bf.lot.product; held.lot.line = bf.lot.line; save(); }
        lot = bf.lot;
      }
      else if (held) { if (d.length > held.lot.barcode.length) { held.lot.barcode = d; save(); } lot = { barcode: held.lot.barcode, product: held.lot.product, line: held.lot.line || '', units: 0, onOrders: 0, toPick: 0, unknown: true }; }
      else if (b.force === true || audit) {
        // Cultivera has no stock for it. An audit needs the whole barcode (the units are added back in Cultivera by it).
        if (audit && d.length < 17) throw httpError(400, 'Scan the label: a lot Cultivera has no stock for needs its whole barcode.');
        const dep = await inDepleted(d);
        lot = { barcode: dep ? dep.barcode : d, product: clip(b.product, 120) || (dep ? dep.product : '') || 'Lot not listed in Cultivera yet', line: dep ? dep.line : '', units: 0, onOrders: 0, toPick: 0, unknown: true, zero: !!dep };
      }
      else return { ok: false, notListed: true, lot: { barcode: d }, slot: pubSlot(slot, s) };
    }
    // Audit: a lot Cultivera has no stock for, or fewer than 10 of, is counted before anything is saved.
    let counted = null;
    if (audit) {
      if (lot.unknown && lot.zero == null && lot.barcode.length >= 17) { const dep = await inDepleted(lot.barcode); lot.zero = !!dep; if (dep && dep.product && /not listed in Cultivera/.test(lot.product)) lot.product = dep.product; }
      if (b.counted != null && b.counted !== '') { counted = Number(b.counted); if (!Number.isInteger(counted) || counted < 0 || counted > 99999) throw httpError(400, 'Type the count as a whole number.'); }
      if (needCount(lot) && counted == null) return { ok: false, needCount: true, lot: pubLot(lot), slot: pubSlot(slot, s) };
      if (counted === 0) {
        if (lot.unknown) throw httpError(400, 'The count is 0: there is nothing to put away.');
        auditRecord({ by, slot: slot.code, lot, kind: 'count', counted: 0, expected: shelf(lot) });
        return { ok: true, countedZero: true, slot: pubSlot(slot, s) };
      }
    }
    const noted = from => { if (audit) auditRecord({ by, slot: slot.code, lot, kind: lot.unknown ? (lot.zero ? 'zero' : 'never') : counted != null ? 'count' : 'ok', counted, expected: shelf(lot), from: from || '' }); };
    const found = () => { let n = 0; for (const x of load().slots) if (x.check && (x === slot || x.check.barcode === lot.barcode)) { delete x.check; n++; } return n; };   // the slot is in use again, or the sold-out lot turned up
    if (slot.lot && slot.lot.barcode === lot.barcode) {
      if (counted != null) slot.lot.counted = { units: counted, at: new Date().toISOString(), by };
      const checked = audit && slot.lot.toCheck ? 1 : 0; if (checked) delete slot.lot.toCheck;   // the audit has been to this slot
      if (found() + (counted != null ? 1 : 0) + checked) save();
      noted();
      return { ok: true, same: true, counted, slot: pubSlot(slot, s) };
    }
    if (slot.lot && b.replace !== true) return { ok: false, occupied: true, slot: pubSlot(slot, s), lot: pubLot(lot) };
    const from = byLot(lot.barcode), old = slot.lot;
    if (old) record('out', by, slot, old, 'replaced by ' + lot.product);
    const carried = from && from.lot ? from.lot.soldOut : null;
    if (from) from.lot = null;
    const state = lot.unknown ? 'not listed in Cultivera yet' : lot.notForSale ? (lot.onMenu ? 'none of this lot for sale right now' : 'product not available for sale yet') : '';
    slot.lot = { barcode: lot.barcode, product: lot.product, line: lot.line || '', at: new Date().toISOString(), by, how: audit ? 'audit' : clip(b.how, 20) || 'scan', seen: !(lot.unknown || lot.notForSale) };
    if (counted != null) slot.lot.counted = { units: counted, at: slot.lot.at, by };
    if (carried && lot.unknown) slot.lot.soldOut = carried;
    found();
    save(); record(from ? 'move' : 'put', by, slot, slot.lot, [from ? 'from ' + from.code : '', state, counted != null ? counted + ' counted' : ''].filter(Boolean).join(', '));
    noted(from ? from.code : '');
    return { ok: true, slot: pubSlot(slot, s), movedFrom: from ? from.code : '', replaced: old ? old.product : '', notForSale: !!lot.notForSale, onMenu: !!lot.onMenu, counted };
  }
  // Put back the lot the old rule took out of a slot (the slot is empty and still carries the "to be checked" mark).
  // The lot keeps that status (toCheck) so the audit still goes there. Sold out stays on it unless Cultivera shows stock.
  async function putBack(b) {
    const slot = bySlot(b.slot), by = who(b.by);
    if (!slot) throw httpError(404, 'There is no slot called "' + clip(b.slot, 20) + '".');
    if (slot.lot) throw httpError(409, slot.code + ' holds ' + slot.lot.product + '.');
    const c = slot.check;
    if (!c || !c.barcode) throw httpError(409, slot.code + ' has no sold-out lot to put back.');
    const at = byLot(c.barcode);
    if (at) throw httpError(409, (c.product || 'That lot') + ' is in ' + at.code + ' now.');
    const s = await stock.get(), live = s.lots.get(c.barcode);
    slot.lot = { barcode: c.barcode, product: (live && live.product) || c.product || '', line: (live && live.line) || '', at: new Date().toISOString(), by, how: 'put back', seen: true, toCheck: { at: c.at } };
    if (!stock.inStock(live)) slot.lot.soldOut = { at: c.at };
    delete slot.check; save();
    record('put', by, slot, slot.lot, 'put back: this slot was emptied automatically ' + shortDay(c.at) + '. Still to be checked');
    return { ok: true, slot: pubSlot(slot, s) };
  }
  function clear(b) {
    const slot = bySlot(b.slot);
    if (!slot) throw httpError(404, 'There is no slot called "' + clip(b.slot, 20) + '".');
    if (!slot.lot) return { ok: true, empty: true, slot: pubSlot(slot, stock.peek()) };
    const old = slot.lot; slot.lot = null; save(); record('out', who(b.by), slot, old, clip(b.reason, 80) || 'taken out by hand');
    return { ok: true, slot: pubSlot(slot, stock.peek()), was: old.product };
  }
  // "HC 01-36" -> HC 01 … HC 36; anything else is taken as slot names separated by commas or new lines.
  function expand(text) {
    const out = [];
    for (const part of String(text || '').split(/[,\n;]+/).map(x => x.trim()).filter(Boolean)) {
      const m = part.match(/^(.*?)(\d+)\s*-\s*(\d+)$/);
      if (m && +m[3] >= +m[2] && +m[3] - +m[2] < 300) { for (let i = +m[2]; i <= +m[3]; i++) out.push(m[1] + String(i).padStart(m[2].length, '0')); }
      else out.push(part);
    }
    return out.map(c => clip(c.replace(/\s+/g, ' '), 16)).filter(c => keyOf(c));
  }
  function add(b) {
    const area = clip(String(b.area || '').trim(), 40), codes = expand(b.codes);
    if (!area) throw httpError(400, 'Name the area these slots are in (for example Honey Crystal).');
    if (!codes.length) throw httpError(400, 'Type the slot names, for example HC 01-36.');
    if (codes.length + load().slots.length > 3000) throw httpError(400, 'That is more slots than the map holds.');
    let added = 0; const skipped = [];
    for (const c of codes) { if (bySlot(c)) skipped.push(c); else { data.slots.push({ code: c, area, lot: null }); added++; } }
    if (added) { save(); record('slots added', who(b.by), null, null, added + ' in ' + area); }
    return { ok: true, added, skipped };
  }
  function remove(b) {
    const slot = bySlot(b.slot);
    if (!slot) throw httpError(404, 'There is no slot called "' + clip(b.slot, 20) + '".');
    if (slot.lot) throw httpError(409, slot.code + ' holds ' + slot.lot.product + '. Empty it first.');
    data.slots = data.slots.filter(s => s !== slot); save(); record('slot removed', who(b.by), slot, null, '');
    return { ok: true };
  }

  // The whole map for /slots: every slot by area with live counts, the lots in stock that have no slot, and recent changes.
  async function view(o) {
    let s = null, err = '';
    try { s = await stock.get(o && o.refresh ? 0 : undefined); } catch (e) { err = e.message; }
    if (s && link(s)) save();
    const areas = [], placed = new Set(); let filled = 0, gone = 0;
    for (const slot of load().slots) {
      let a = areas.find(x => x.name === (slot.area || '')); if (!a) areas.push(a = { name: slot.area || '', slots: [] });
      const p = pubSlot(slot, s); a.slots.push(p);
      if (p.lot) { filled++; placed.add(p.lot.barcode); if (p.lot.soldOut) gone++; }
    }
    for (const a of areas) a.slots.sort((x, y) => x.code.localeCompare(y.code, 'en', { numeric: true }));
    const unplaced = s ? [...s.lots.values()].filter(l => stock.inStock(l) && !placed.has(l.barcode)).map(pubLot).sort((x, y) => x.line.localeCompare(y.line) || x.product.localeCompare(y.product)) : [];
    return { use: !!cfg.slotMap.use, autoClear: false, stock: s ? { at: new Date(s.at).toISOString(), lots: [...s.lots.values()].filter(stock.inStock).length, products: s.products, orders: s.orders } : null, stockError: err,
      counts: { slots: data.slots.length, filled, empty: data.slots.length - filled, unplaced: unplaced.length, gone }, areas, unplaced, log: recent(60), workbook: !!(locations && locations.tables) };
  }

  // What the gun just scanned: a slot label, or a lot label.
  async function scan(code) {
    const raw = String(code || '').trim(), d = raw.replace(/\D/g, '');
    const s = await stock.get();
    const slot = /[a-z]/i.test(raw) ? bySlot(raw) : null;
    if (slot) return { kind: 'slot', slot: pubSlot(slot, s) };
    if (d.length >= 4) {
      const f = stock.find(s, d);
      if (f.lot) { const at = byLot(f.lot.barcode); return { kind: 'lot', lot: pubLot(f.lot), slot: at ? at.code : '' }; }
      if (f.many) return { kind: 'many', count: f.many.length, code: d };
      if (d.length <= 17) {
        const at = pending(s, d) || byLot(d), bf = await inBatches(d);
        if (bf.lot) { const there = byLot(bf.lot.barcode) || (at && bf.lot.barcode.endsWith(at.lot.barcode) ? at : null); return { kind: 'lot', lot: pubLot(bf.lot), slot: there ? there.code : '' }; }
        if (bf.many && !at) return { kind: 'many', count: bf.many.length, code: d };
        const dep = at ? null : await inDepleted(d);                    // Cultivera has 0 units of it: it still knows the name
        return { kind: 'lot', lot: pubLot({ barcode: at ? at.lot.barcode : dep ? dep.barcode : d, product: at ? at.lot.product : dep ? dep.product : '', line: '', units: 0, onOrders: 0, toPick: 0, unknown: true, zero: !!dep }), slot: at ? at.code : '' };
      }
    }
    return { kind: 'unknown', code: clip(raw, 40) };
  }
  const list = () => ({ areas: [...new Set(load().slots.map(s => s.area || ''))], slots: data.slots.map(s => ({ code: s.code, area: s.area || '', full: !!s.lot })) });

  // Sold out: a lot with none for sale and none waiting to be picked, on two stock lists at least 20 minutes apart, and
  // no units in Cultivera's Batches list either, is MARKED sold out. It stays in its slot until a person takes it out:
  // the count in Cultivera can be wrong, and units may still be on the shelf or on an order. Nothing is ever emptied
  // here. The mark goes when Cultivera shows stock for the lot again. A lot Cultivera has never listed (put away before
  // it was for sale) is left alone until it has been seen once.
  async function sweep() {
    if (!load().slots.some(s => s.lot)) return;
    let s; try { s = await stock.get(9 * 60000); } catch (e) { return; }
    if (Date.now() - s.at > 15 * 60000) return;                         // an old list (Cultivera unreachable) proves nothing
    let changed = link(s), all = null;
    for (const slot of data.slots) {
      const l = slot.lot; if (!l) continue;
      const live = s.lots.get(l.barcode);
      if (live && !l.seen) { l.seen = true; l.product = live.product; l.line = live.line; changed = true; }
      if (stock.inStock(live)) {
        if (l.goneAt) { delete l.goneAt; changed = true; }
        if (l.soldOut) { delete l.soldOut; changed = true; record('in stock again', 'bridge', slot, l, 'Cultivera shows ' + num(live.units) + ' for sale' + (live.toPick ? ' and ' + live.toPick + ' waiting to be picked' : '')); }
        continue;
      }
      if (!l.seen) { if (l.goneAt) { delete l.goneAt; changed = true; } continue; }
      if (l.soldOut) continue;
      if (!l.goneAt) { l.goneAt = s.at; changed = true; continue; }
      if (s.at - l.goneAt < 20 * 60000) continue;
      if (all === null) { try { all = (await stock.batches()).lots; } catch (e) { all = false; } }
      if (!all) continue;                                               // Batches could not be read: decided on a later round
      const b = all.get(l.barcode);
      if (b && b.onHand > 0) continue;                                  // Cultivera still has units of it (not for sale): not sold out
      l.soldOut = { at: new Date().toISOString() }; changed = true;
      record('sold out', 'bridge', slot, l, 'Cultivera shows 0 units: none for sale, none waiting to be picked. It stays in the slot until someone takes it out');
    }
    if (changed) save();
  }

  // Lots sitting in a slot that clients cannot order: the lot's parent product is not Available on Cultivera's Manage
  // Menu page, or the lot is not in the Batches list at all (no stock under that barcode). A lot whose product is on the
  // menu is not listed, whatever its own batch says. Nor is a lot with nothing left to sell: every unit of it is already
  // held by orders (Cultivera shows such a sold-out product as not available too).
  async function notForSale() {
    const s = await stock.get(), all = (await stock.batches()).lots, rows = [];
    for (const slot of load().slots) {
      const l = slot.lot; if (!l) continue;
      const live = s.lots.get(l.barcode);
      if (live && live.units > 0) continue;
      let b = all.get(l.barcode);
      if (!b && l.barcode.length < 17) { const hits = [...all.values()].filter(x => x.barcode.endsWith(l.barcode)); if (hits.length === 1) b = hits[0]; }
      if (b ? (b.onMenu || !(b.free > 0)) : !!live) continue;          // its product is on the menu, or orders hold all of it
      rows.push({ slot: slot.code, area: slot.area || '', product: (b && b.product) || l.product, barcode: (b && b.barcode) || l.barcode, inCultivera: !!b, onHand: b ? b.onHand : 0, counted: l.counted ? l.counted.units : null, at: l.at, by: l.by || '' });
    }
    return rows;
  }
  const REPORT = path.join(DATA_DIR, 'slot-report.json');
  const reportState = () => { try { return JSON.parse(fs.readFileSync(REPORT, 'utf8')); } catch (e) { return {}; } };
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const shortDay = iso => iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
  // The weekly email: every such lot, the ones put away in the last 7 days first.
  async function report(o) {
    const rows = await notForSale(), weekAgo = Date.now() - 7 * 86400000;
    const isNew = r => r.at && new Date(r.at).getTime() >= weekAgo;
    const groups = [['Put away in the last 7 days, not available for sale', rows.filter(r => r.inCultivera && isNew(r))],
      ['Put away earlier, still not available for sale', rows.filter(r => r.inCultivera && !isNew(r))],
      ['In a slot, but Cultivera has no stock under that barcode', rows.filter(r => !r.inCultivera)]].filter(g => g[1].length);
    const subject = rows.length ? 'Inventory: ' + rows.length + ' lot' + (rows.length === 1 ? '' : 's') + ' in a slot ' + (rows.length === 1 ? 'is' : 'are') + ' not available for sale' : 'Inventory: every lot in a slot is available for sale';
    const intro = rows.length ? 'These lots are in an inventory slot, but clients cannot order them: the product is not Available on Cultivera\'s Manage Menu page.' : 'Every lot that sits in an inventory slot belongs to a product that is Available on Cultivera\'s Manage Menu page. Nothing to do.';
    const line = r => '  ' + r.slot.padEnd(7) + r.product + '  |  lot ...' + r.barcode.slice(-6) + (r.inCultivera ? '  |  ' + r.onHand + ' on hand' : r.counted != null ? '  |  ' + r.counted + ' counted' : '') + '  |  put away ' + shortDay(r.at) + (r.by ? ' by ' + r.by : '');
    const foot = 'Sent every ' + DAYS[Number(cfg.slotMap.report.day) || 0] + ' by Oleum Orders. The live list is on the Inventory page.';
    const text = [intro, ''].concat(...groups.map(g => [g[0] + ' (' + g[1].length + '):'].concat(g[1].map(line), ['']))).concat([foot]).join('\n');
    const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const td = 'padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:left;vertical-align:top';
    const html = '<!doctype html><html><body><div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#111111"><p>' + esc(intro) + '</p>' +
      groups.map(g => '<p style="font-weight:bold;margin:18px 0 6px">' + esc(g[0]) + ' (' + g[1].length + ')</p><table cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:14px">' +
        '<tr>' + ['Slot', 'Product', 'Lot', 'On hand', 'Put away', 'By'].map(h => '<th style="' + td + ';border-bottom:2px solid #9ca3af">' + h + '</th>').join('') + '</tr>' +
        g[1].map(r => '<tr>' + [r.slot, r.product, '...' + r.barcode.slice(-6), r.inCultivera ? r.onHand : r.counted != null ? r.counted + ' counted' : '', shortDay(r.at), r.by].map(v => '<td style="' + td + '">' + esc(v) + '</td>').join('') + '</tr>').join('') + '</table>').join('') +
      '<p style="color:#6b7280;margin-top:18px">' + esc(foot) + '</p></div></body></html>';
    const out = { subject, text, count: rows.length, rows };
    if (o && o.send) {
      const r = await notify.send(subject, text, html);
      out.emailed = r.ok; out.message = r.message;
      const st = reportState(); st.last = { at: new Date().toISOString(), ok: r.ok, count: rows.length, trigger: o.trigger || 'manual', message: r.message };
      if (r.ok) st.sentAt = Date.now();
      try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(REPORT, JSON.stringify(st, null, 1)); } catch (e) {}
    }
    return out;
  }
  // Timer: once a week at slotMap.report day/hour (later that week if the bridge was not running then). A failed send is tried again an hour later.
  let reportBusy = false, reportTriedAt = 0;
  function reportTick() {
    try {
      const c = cfg.slotMap.report;
      if (reportBusy || !c.on || !load().slots.length || !cfg.notify.enabled || !notify.status().configured || Date.now() - reportTriedAt < 3600000) return;
      const now = new Date(), due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(c.hour) || 0, Number(c.minute) || 0);
      due.setDate(due.getDate() - ((now.getDay() - (Number(c.day) || 0) + 7) % 7));
      if (due > now) due.setDate(due.getDate() - 7);
      if ((reportState().sentAt || 0) >= due.getTime()) return;
      reportBusy = true; reportTriedAt = Date.now();
      report({ send: true, trigger: 'schedule' }).catch(e => log('Weekly inventory email: ' + e.message)).finally(() => { reportBusy = false; });
    } catch (e) { log('Weekly inventory email timer: ' + e.message); }
  }
  function reportStatus() {
    const c = cfg.slotMap.report, st = reportState();
    return { on: !!c.on, day: DAYS[Number(c.day) || 0], hour: Number(c.hour) || 0, minute: Number(c.minute) || 0, to: cfg.notify.to || '', emailReady: !!(cfg.notify.enabled && notify.status().configured), last: st.last || null };
  }

  // ---- audit (the gun's Audit screen) ----
  // The user scans a slot and the item in it. A lot Cultivera has no stock for, or fewer than 10 of, is counted. A slot that
  // emptied because its lot sold out carries "check": the next audit is sent there to confirm it is empty (or to count
  // what is still in it). What was found is kept in data/audit-log.jsonl and emailed at slotMap.audit hour:minute.
  const AUDIT = path.join(DATA_DIR, 'audit-log.jsonl'), AUDIT_STATE = path.join(DATA_DIR, 'audit-report.json');
  function auditRecord(e) {
    const row = { at: new Date().toISOString(), by: e.by, slot: e.slot, barcode: e.lot ? e.lot.barcode : '', product: e.lot ? e.lot.product : (e.product || ''), kind: e.kind, counted: e.counted == null ? null : e.counted, expected: e.expected == null ? null : e.expected, from: e.from || '' };
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.appendFileSync(AUDIT, JSON.stringify(row) + '\n'); } catch (err) {}
    log('Audit: ' + row.kind + ' ' + row.slot + (row.product ? ' ' + row.product : '') + (row.counted != null ? ', ' + row.counted + ' counted' : '') + ' by ' + row.by);
    return row;
  }
  const auditRows = () => { try { return fs.readFileSync(AUDIT, 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); } catch (e) { return []; } };
  const auditState = () => { try { return JSON.parse(fs.readFileSync(AUDIT_STATE, 'utf8')); } catch (e) { return {}; } };
  // Slots that emptied because their lot sold out before this was kept: read once from the change log.
  function seedChecks() {
    if (load().checksSeeded) return;
    const last = new Map();
    try { for (const line of fs.readFileSync(LOG, 'utf8').trim().split('\n')) { try { const x = JSON.parse(line); if (x.slot) last.set(keyOf(x.slot), x); } catch (e) {} } } catch (e) {}
    for (const slot of data.slots) {
      const x = last.get(keyOf(slot.code));
      if (!slot.lot && !slot.check && x && x.what === 'out' && x.by === 'bridge' && /count is 0/.test(x.detail || '') && x.lot) slot.check = { barcode: x.lot, product: x.product || '', at: x.at };
    }
    data.checksSeeded = true; save();
  }
  const distinct = rows => new Set(rows.map(r => r.barcode)).size;   // a lot audited twice in a day is one lot
  function auditView() {
    seedChecks();
    const today = localDay(Date.now()), rows = auditRows().filter(r => localDay(new Date(r.at).getTime()) === today);
    // To check: a lot put back after the old rule took it out, and a sold-out lot nobody has counted since it sold out.
    const due = l => !!l.toCheck || (!!l.soldOut && !(l.counted && l.counted.at > l.soldOut.at));
    const checks = data.slots.filter(s => s.lot ? due(s.lot) : s.check)
      .map(s => s.lot ? { slot: s.code, area: s.area || '', product: s.lot.product, barcode: s.lot.barcode, at: (s.lot.soldOut || s.lot.toCheck).at, filled: true } : { slot: s.code, area: s.area || '', product: s.check.product, barcode: s.check.barcode, at: s.check.at, filled: false })
      .sort((a, b) => a.slot.localeCompare(b.slot, 'en', { numeric: true }));
    return { checks, countUnder: countUnder(),
      today: { lots: distinct(rows.filter(r => r.kind !== 'empty')), counted: distinct(rows.filter(r => r.counted != null)), noStock: distinct(rows.filter(r => r.kind === 'zero' || r.kind === 'never')), empty: rows.filter(r => r.kind === 'empty').length } };
  }
  // The user looked: the slot is empty.
  function auditEmpty(b) {
    seedChecks();
    const slot = bySlot(b.slot);
    if (!slot) throw httpError(404, 'There is no slot called "' + clip(b.slot, 20) + '".');
    if (slot.lot && b.takeOut !== true) throw httpError(409, 'The Inventory page has ' + slot.lot.product + ' in ' + slot.code + '. If the slot is empty, take that lot out first.');
    if (slot.lot) {
      // The page says a lot is here and the slot is empty: take it out, and tell the office when Cultivera still shows units.
      const old = slot.lot, snap = stock.peek(), live = snap && snap.lots.get(old.barcode), expected = live ? shelf(live) : 0, by = who(b.by);
      slot.lot = null; delete slot.check; save(); record('out', by, slot, old, 'audit: the slot is empty');
      auditRecord({ by, slot: slot.code, lot: { barcode: old.barcode, product: old.product }, kind: expected > 0 ? 'count' : 'empty', counted: expected > 0 ? 0 : null, expected: expected > 0 ? expected : null });
      return { ok: true, slot: pubSlot(slot, snap), was: old.product };
    }
    const was = slot.check; delete slot.check; if (was) save();
    auditRecord({ by: who(b.by), slot: slot.code, lot: was ? { barcode: was.barcode, product: was.product } : null, kind: 'empty' });
    return { ok: true, slot: pubSlot(slot, stock.peek()) };
  }
  // The list to walk: sold-out slots to confirm empty, lots Cultivera shows 0 of that are still in a slot, and lots
  // under the count threshold. Emailed on request (Inventory page: "Email the audit list now").
  async function auditList(o) {
    seedChecks();
    const s = await stock.get(), under = countUnder();
    let all = new Map(); try { all = (await stock.batches()).lots; } catch (e) {}
    const byCode = (a, b) => a.slot.localeCompare(b.slot, 'en', { numeric: true });
    const checks = data.slots.filter(x => x.lot ? x.lot.toCheck : x.check).map(x => x.lot ? { slot: x.code, product: x.lot.product, barcode: x.lot.barcode, note: 'sold out ' + shortDay(x.lot.toCheck.at) + ', put back in the slot' }
      : { slot: x.code, product: x.check.product, barcode: x.check.barcode, note: 'sold out ' + shortDay(x.check.at) }).sort(byCode);
    const zero = [], low = [];
    for (const slot of data.slots) {
      const l = slot.lot; if (!l || l.toCheck) continue;
      const live = s.lots.get(l.barcode), b = all.get(l.barcode);
      const row = { slot: slot.code, product: (b && b.product) || (live && live.product) || l.product, barcode: l.barcode };
      if (live && stock.inStock(live)) { const n = num(live.units) + num(live.toPick); if (n < under) low.push(Object.assign(row, { note: String(n) })); }
      else if (b && b.onHand > 0) { if (b.onHand < under) low.push(Object.assign(row, { note: b.onHand + ' (not for sale)' })); }
      else zero.push(Object.assign(row, { note: l.counted ? l.counted.units + ' counted by ' + l.counted.by + ' ' + shortDay(l.counted.at) : '' }));
    }
    zero.sort(byCode); low.sort(byCode);
    const groups = [['Sold out: check these slots are empty', 'The lot in each of these slots sold out in Cultivera. At the slot: nothing there, tap Empty (or scan the slot and tap Slot is empty). Something there, scan the slot and the item, and count it if asked.', checks, 'Sold out'],
      ['Cultivera shows 0 units, still in a slot', 'Nothing for sale and nothing waiting to be picked. Check the slot: if units are there, scan the item and count them.', zero, 'Note'],
      ['Fewer than ' + under + ' units: count these', 'The gun asks for a count when these are scanned. "Cultivera shows" is units for sale plus units waiting to be picked.', low, 'Cultivera shows']].filter(g => g[2].length);
    const total = checks.length + zero.length + low.length;
    const subject = 'Inventory audit: ' + total + ' slot' + (total === 1 ? '' : 's') + ' to check';
    const intro = total ? 'Slots to check on the gun (Home, Audit).' : 'Nothing to check right now: no sold-out slots, and no lot in a slot under ' + under + ' units.';
    const text = [intro, ''].concat(...groups.map(g => [g[0] + ' (' + g[2].length + ')', g[1]].concat(g[2].map(r => '  ' + r.slot + '  |  ' + r.product + '  |  ...' + r.barcode.slice(-6) + (r.note ? '  |  ' + r.note : '')), ['']))).join('\n');
    const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const td = 'padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:left;vertical-align:top';
    const html = '<!doctype html><html><body><div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#111111"><p>' + esc(intro) + '</p>' +
      groups.map(g => '<p style="font-weight:bold;margin:18px 0 2px">' + esc(g[0]) + ' (' + g[2].length + ')</p><p style="color:#6b7280;margin:0 0 6px">' + esc(g[1]) + '</p><table cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:14px">' +
        '<tr>' + ['Slot', 'Product', 'Barcode ends', g[3]].map(h => '<th style="' + td + ';border-bottom:2px solid #9ca3af">' + esc(h) + '</th>').join('') + '</tr>' +
        g[2].map(r => '<tr>' + [r.slot, r.product, r.barcode.slice(-6), g[3] === 'Sold out' ? r.note.replace('sold out ', '') : r.note].map(v => '<td style="' + td + '">' + esc(v) + '</td>').join('') + '</tr>').join('') + '</table>').join('') + '</div></body></html>';
    const out = { subject, text, total, checks: checks.length, zero: zero.length, low: low.length };
    if (o && o.send) { const r = await notify.send(subject, text, html); out.emailed = r.ok; out.message = r.message; log('Audit list emailed: ' + (r.ok ? total + ' slots' : 'not sent, ' + r.message)); }
    return out;
  }
  // The email: what the audit found since the last one. Only sent when there is something to fix.
  async function auditReport(o) {
    const st = auditState(), rows = auditRows().filter(r => !st.through || r.at > st.through);
    const latest = new Map(); for (const r of rows) if (r.kind !== 'empty') latest.set(r.barcode, r);          // a lot audited twice: the last word counts
    const lots = [...latest.values()], zero = lots.filter(r => r.kind === 'zero'), never = lots.filter(r => r.kind === 'never'), diff = lots.filter(r => r.kind === 'count' && r.counted !== r.expected);
    const fine = lots.length - zero.length - never.length - diff.length, empty = rows.filter(r => r.kind === 'empty').length;
    const time = iso => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const units = n => n + ' unit' + (n === 1 ? '' : 's');
    const groups = [['Add back to inventory in Cultivera (it shows 0 units of these lots)', zero, r => units(r.counted) + ' counted'],
      ['Barcode Cultivera has never listed: check the label before adding it', never, r => units(r.counted) + ' counted'],
      ['Counted, and different from Cultivera', diff, r => 'counted ' + r.counted + ', Cultivera shows ' + r.expected]].filter(g => g[1].length);
    const fix = zero.length + never.length + diff.length;
    const subject = 'Inventory audit: ' + [zero.length + never.length ? (zero.length + never.length) + ' lot' + (zero.length + never.length === 1 ? '' : 's') + ' to add back to Cultivera' : '', diff.length ? diff.length + ' count' + (diff.length === 1 ? '' : 's') + ' that differ' + (diff.length === 1 ? 's' : '') : ''].filter(Boolean).join(', ');
    const also = 'Also checked: ' + fine + ' lot' + (fine === 1 ? '' : 's') + ' with nothing to fix, ' + empty + ' sold-out slot' + (empty === 1 ? '' : 's') + ' confirmed empty.';
    const note = diff.length ? '"Cultivera shows" is units for sale plus units waiting to be picked for open orders.' : '';
    const text = ['Found during the inventory audit.', ''].concat(...groups.map(g => [g[0] + ' (' + g[1].length + '):'].concat(g[1].map(r => '  ' + r.barcode + '  ' + r.product + '  |  ' + g[2](r) + '  |  slot ' + r.slot + '  |  ' + r.by + ', ' + time(r.at)), ['']))).concat([also, note].filter(Boolean)).join('\n');
    const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const td = 'padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:left;vertical-align:top';
    const html = '<!doctype html><html><body><div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#111111"><p>Found during the inventory audit.</p>' +
      groups.map(g => '<p style="font-weight:bold;margin:18px 0 6px">' + esc(g[0]) + ' (' + g[1].length + ')</p><table cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:14px">' +
        '<tr>' + ['Barcode', 'Product', 'Units', 'Slot', 'By', 'When'].map(h => '<th style="' + td + ';border-bottom:2px solid #9ca3af">' + h + '</th>').join('') + '</tr>' +
        g[1].map(r => '<tr>' + [r.barcode, r.product, g[2](r), r.slot, r.by, time(r.at)].map(v => '<td style="' + td + '">' + esc(v) + '</td>').join('') + '</tr>').join('') + '</table>').join('') +
      '<p style="margin-top:18px">' + esc(also) + '</p>' + (note ? '<p style="color:#6b7280">' + esc(note) + '</p>' : '') + '</div></body></html>';
    const out = { subject, text, fix, rows: rows.length };
    if (o && o.send && rows.length) {
      const through = rows[rows.length - 1].at;
      if (!fix) { st.through = through; st.last = { at: new Date().toISOString(), ok: true, fix: 0, message: 'nothing to fix: no email' }; }
      else { const r = await notify.send(subject, text, html); out.emailed = r.ok; out.message = r.message; st.last = { at: new Date().toISOString(), ok: r.ok, fix, message: r.message }; if (r.ok) st.through = through; }
      try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(AUDIT_STATE, JSON.stringify(st, null, 1)); } catch (e) {}
    }
    return out;
  }
  // Timer: at slotMap.audit hour:minute on a day something was audited (the next morning if the bridge was off then).
  let auditBusy = false, auditTriedAt = 0;
  function auditTick() {
    try {
      const c = cfg.slotMap.audit || { hour: 17, minute: 0 };
      if (auditBusy || !cfg.notify.enabled || !notify.status().configured || Date.now() - auditTriedAt < 3600000) return;
      const now = new Date(), due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(c.hour) || 0, Number(c.minute) || 0);
      if (due > now) due.setDate(due.getDate() - 1);
      const st = auditState();
      if (st.ranAt >= due.getTime()) return;
      const rows = auditRows().filter(r => !st.through || r.at > st.through);
      if (!rows.length) return;
      auditBusy = true; auditTriedAt = Date.now();
      auditReport({ send: true }).then(r => { if (r.emailed !== false) { const s2 = auditState(); s2.ranAt = Date.now(); fs.writeFileSync(AUDIT_STATE, JSON.stringify(s2, null, 1)); } })
        .catch(e => log('Audit email: ' + e.message)).finally(() => { auditBusy = false; });
    } catch (e) { log('Audit email timer: ' + e.message); }
  }

  // Pick lists (when slotMap.use is on): each lot shows the slot it sits in; a lot with no slot shows its product line.
  function applyTo(lines) {
    const map = new Map(load().slots.filter(s => s.lot).map(s => [s.lot.barcode, s.code]));
    for (const l of lines) {
      const codes = [];
      for (const a of l.allocs) { const hit = a.barcodes.map(b => map.get(String(b).replace(/\D/g, ''))).find(Boolean); a.location = hit || ''; if (hit) codes.push(hit); }
      l.location = codes.length ? [...new Set(codes)].join(' · ') : (productLine(l.name, l.strain) || '');
      l.locationSource = codes.length ? 'slotmap' : 'productLine';
    }
  }

  // Read the Inventory Key workbook into the map: every row's slot is created, and a row whose barcode (or, if asked, whose
  // item name) points at exactly one lot in stock is placed. Nothing already placed by scanning is moved or overwritten.
  const TYPE_LINE = { 'honey crystal': 'Honey Crystal', 'live resin': 'Live Resin', 'vaporizer': 'Neon Vaporizer', 'cartridge': 'Neon Cartridge', 'cured stick': 'Cured Resin Stick Vape', 'cured resin stick vape': 'Cured Resin Stick Vape',
    'lr vaporizer': 'Live Resin Stick Vape', 'lr stick vape': 'Live Resin Stick Vape', 'lr cartridge': 'Live Resin Cartridge', 'liquid diamond': 'Liquid Diamond Vaporizer', 'cured diamond': 'Cured Diamond Vaporizer',
    'sugar cone 2 pack': 'Sugar Cone 2 Pack', 'sugar cone 5 pack': 'Sugar Cone 5 Pack' };
  const plain = v => String(v || '').toLowerCase().replace(/\*[^*]*\*/g, ' ').replace(/\bdoh\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  async function importWorkbook(o) {
    if (!locations || !locations.tables) throw httpError(400, 'No Inventory Key workbook is set up on this bridge.');
    const tables = await locations.tables(), s = await stock.get(), lc = cfg.locations || {};
    const col = (h, name, dflt) => h.indexOf(plain(name || dflt));
    const lots = [...s.lots.values()].filter(stock.inStock).map(l => ({ l, n: ' ' + plain(l.product) + ' ' }));
    const rows = [], taken = new Map(), by = who(o.by);
    for (const t of tables) {
      const body = t.rows.filter(r => r.some(Boolean)), h = (body[0] || []).map(plain);
      const cs = col(h, lc.locationColumn, 'Slot'), cn = col(h, lc.nameColumn, 'Item Name'), ct = col(h, lc.typeColumn, 'Product Type'), cb = col(h, lc.barcodeColumn, 'Barcode');
      if (cs < 0) continue;
      for (const r of body.slice(1)) {
        const code = clip(String(r[cs] || '').replace(/\s+/g, ' ').trim(), 16); if (!keyOf(code)) continue;
        const item = cn >= 0 ? r[cn] || '' : '', type = ct >= 0 ? r[ct] || '' : '', d = cb >= 0 ? String(r[cb] || '').replace(/\D/g, '') : '';
        const row = { area: t.sheet, slot: code, item, type, barcode: d, action: '', note: '', lot: null };
        const want = TYPE_LINE[plain(type)];
        if (!item && !d) row.action = 'empty';
        else if (d) { const f = stock.find(s, d); if (f.lot && stock.inStock(f.lot)) { row.action = 'place'; row.lot = f.lot; } else if (f.many) { row.action = 'check'; row.note = 'The digits match ' + f.many.length + ' lots; enter more of the barcode.'; } else { row.action = 'check'; row.note = 'No lot in stock ends in ' + d + '.'; } }
        else { const hits = lots.filter(x => (!want || x.l.line === want) && x.n.includes(' ' + plain(item) + ' ')); if (hits.length === 1) { row.action = 'name'; row.lot = hits[0].l; row.note = 'No barcode on the row; one lot in stock has this name.'; } else { row.action = 'check'; row.note = hits.length ? 'No barcode on the row and ' + hits.length + ' lots in stock have this name.' : 'No barcode on the row and no lot in stock has this name.'; } }
        if (row.lot) { const first = taken.get(row.lot.barcode); if (first) { row.action = 'check'; row.note = 'The same lot is already on row ' + first + '. One lot per slot.'; row.lot = null; } else taken.set(row.lot.barcode, code); }
        rows.push(row);
      }
    }
    const apply = o.apply === true, withNames = o.byName === true; let created = 0, placed = 0;
    for (const row of rows) {
      let slot = bySlot(row.slot);
      if (!slot && apply) { load().slots.push(slot = { code: row.slot, area: row.area, lot: null }); created++; }
      if (!row.lot) continue;
      const at = byLot(row.lot.barcode);
      if (at) { row.action = 'kept'; row.note = keyOf(at.code) === keyOf(row.slot) ? 'Already there.' : 'The map already has this lot in ' + at.code + '; left as it is.'; continue; }
      if (slot && slot.lot) { row.action = 'kept'; row.note = 'The map already has ' + slot.lot.product + ' in this slot; left as it is.'; continue; }
      if (row.action === 'name' && !withNames) continue;
      if (apply) { slot.lot = { barcode: row.lot.barcode, product: row.lot.product, line: row.lot.line || '', at: new Date().toISOString(), by, how: row.action === 'name' ? 'workbook (name)' : 'workbook', seen: true }; placed++; row.done = true; }
    }
    if (apply && (created || placed)) { save(); record('workbook read', by, null, null, created + ' slots added, ' + placed + ' lots placed'); }
    const count = a => rows.filter(r => r.action === a).length;
    return { applied: apply, created, placed, counts: { rows: rows.length, place: count('place'), name: count('name'), check: count('check'), kept: count('kept'), empty: count('empty') },
      rows: rows.map(r => ({ area: r.area, slot: r.slot, item: r.item, type: r.type, barcode: r.barcode, action: r.action, note: r.note, done: !!r.done, product: r.lot ? r.lot.product : '', lot: r.lot ? r.lot.barcode : '' })) };
  }
  return { put, putBack, clear, add, remove, view, scan, list, sweep, history, applyTo, importWorkbook, notForSale, report, reportTick, reportStatus, auditView, auditEmpty, auditReport, auditTick, auditList };
})();

// ---------------------------------------------------------------- self-update from GitHub
// The code lives in a GitHub repo (config "updates.repo", e.g. "oleumlabs/pickcheck"). "Update now" downloads the latest
// commit, checks the new server files load, backs up the current files, swaps them in and restarts. config.json, data/
// and logs/ are never touched. "Roll back" restores the previous files.
const { readZip } = require('./locations.js');
const APP_ROOT = path.join(ROOT, '..');
const VERSION_FILE = path.join(ROOT, 'VERSION');
const BACKUP_DIR = path.join(ROOT, 'backup');
const UPDATABLE = /^(pickcheck\.html|bridge\/(server\.js|locations\.js|[A-Za-z0-9._-]+\.html|README\.md|MOVE-TO-NEW-PC\.md|config\.example\.json|[A-Za-z0-9._-]+\.cmd|static\/[^/]+))$/;   // any bridge page, script, static file

function currentVersion() { try { return JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8')); } catch (e) { return { sha: null, at: null, message: 'installed by hand (no version recorded)' }; } }
const shortSha = s => (s || '').slice(0, 7);

async function ghFetch(pathname) {
  const u = cfg.updates;
  if (!u.repo) throw httpError(400, 'No update source configured. Set "updates": { "repo": "owner/name" } in config.json.');
  const res = await fetch('https://api.github.com/repos/' + u.repo + pathname, {
    redirect: 'follow', signal: AbortSignal.timeout(60000),
    headers: { 'User-Agent': 'PickCheckBridge', Accept: 'application/vnd.github+json', ...(u.token ? { Authorization: 'Bearer ' + u.token } : {}) },
  });
  if (!res.ok) throw httpError(502, 'GitHub answered ' + res.status + ' for ' + pathname + (res.status === 404 || res.status === 401 ? '. Check updates.repo and updates.token in config.json.' : ''));
  return res;
}
async function latestCommit() {
  const j = await (await ghFetch('/commits/' + encodeURIComponent(cfg.updates.branch || 'main'))).json();
  return { sha: j.sha, at: j.commit && j.commit.committer && j.commit.committer.date, message: j.commit ? j.commit.message.split('\n')[0] : '' };
}
async function updateStatus() {
  const current = currentVersion();
  if (!cfg.updates.repo) return { configured: false, current };
  const latest = await latestCommit();
  return { configured: true, repo: cfg.updates.repo, branch: cfg.updates.branch || 'main', current, latest, updateAvailable: latest.sha !== current.sha, autoHour: cfg.updates.autoHour, auto: cfg.updates.auto, idleMinutes: cfg.updates.idleMinutes, idleFor: Math.round((Date.now() - Math.max(lastEventAt, Date.parse(STARTED_AT))) / 60000) };
}

let updating = false;
async function applyUpdate(why) {
  if (updating) throw httpError(409, 'An update is already running.');
  updating = true;
  try {
    const latest = await latestCommit();
    log('Update (' + why + '): downloading ' + shortSha(latest.sha) + ' "' + latest.message + '"');
    const buf = Buffer.from(await (await ghFetch('/zipball/' + latest.sha)).arrayBuffer());
    const zip = readZip(buf);
    const files = {};
    for (const name of Object.keys(zip)) { const rel = name.replace(/^[^/]+\//, ''); if (UPDATABLE.test(rel)) files[rel] = zip[name](); }
    if (!files['bridge/server.js'] || !files['pickcheck.html']) throw httpError(502, 'The download did not contain the app files.');

    const stage = path.join(BACKUP_DIR, 'staging'); fs.rmSync(stage, { recursive: true, force: true });
    for (const [rel, data] of Object.entries(files)) { const p = path.join(stage, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); }
    for (const f of ['bridge/server.js', 'bridge/locations.js']) {
      if (!files[f]) continue;
      const r = require('child_process').spawnSync(process.execPath, ['--check', path.join(stage, f)], { encoding: 'utf8' });
      if (r.status !== 0) throw httpError(502, 'The new ' + f + ' failed its load check; nothing was changed. ' + (r.stderr || '').slice(0, 300));
    }
    const prev = path.join(BACKUP_DIR, 'previous'); fs.rmSync(prev, { recursive: true, force: true });
    for (const rel of Object.keys(files)) {
      const live = path.join(APP_ROOT, rel);
      if (fs.existsSync(live)) { const p = path.join(prev, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.copyFileSync(live, p); }
    }
    fs.mkdirSync(prev, { recursive: true }); fs.writeFileSync(path.join(prev, 'VERSION.json'), JSON.stringify(currentVersion()));
    for (const rel of Object.keys(files)) { const live = path.join(APP_ROOT, rel); fs.mkdirSync(path.dirname(live), { recursive: true }); fs.copyFileSync(path.join(stage, rel), live); }
    fs.writeFileSync(VERSION_FILE, JSON.stringify({ sha: latest.sha, at: new Date().toISOString(), message: latest.message }));
    fs.rmSync(stage, { recursive: true, force: true });
    log('Update applied: ' + Object.keys(files).length + ' files -> ' + shortSha(latest.sha) + '. Restarting.');
    return latest;
  } finally { updating = false; }
}
function rollback() {
  const prev = path.join(BACKUP_DIR, 'previous');
  if (!fs.existsSync(prev)) throw httpError(404, 'No previous version is saved to roll back to.');
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  let n = 0;
  for (const f of walk(prev)) {
    const rel = path.relative(prev, f).replace(/\\/g, '/');
    if (rel === 'VERSION.json') continue;
    const live = path.join(APP_ROOT, rel); fs.mkdirSync(path.dirname(live), { recursive: true }); fs.copyFileSync(f, live); n++;
  }
  try { fs.writeFileSync(VERSION_FILE, fs.readFileSync(path.join(prev, 'VERSION.json'))); } catch (e) {}
  fs.rmSync(prev, { recursive: true, force: true });
  log('Rolled back ' + n + ' files to the previous version. Restarting.');
  return n;
}
function restartSoon() { setTimeout(() => process.exit(0), 700); }   // the service wrapper (NSSM) or start.cmd starts it again

// ---------------------------------------------------------------- rebrand checklist (/rebrand): who ticked what, kept in data/
const REBRAND_FILE = path.join(DATA_DIR, 'rebrand-state.json');
function rebrandState() { try { return JSON.parse(fs.readFileSync(REBRAND_FILE, 'utf8')); } catch (e) { return { done: {} }; } }
function rebrandTick(id, done, by) {
  const s = rebrandState(); s.done = s.done || {};
  if (done) s.done[id] = { at: localDay(Date.now()), by }; else delete s.done[id];
  fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(REBRAND_FILE, JSON.stringify(s));
  return s;
}

// ---------------------------------------------------------------- HTTP server
const STATIC_DIR = path.join(ROOT, 'static');
const MIME = { '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.gz': 'application/gzip' };

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(payload);
}

function page(res, file, title) {
  if (!fs.existsSync(file)) return send(res, 500, path.basename(file) + ' not found in the bridge folder.', 'text/plain');
  const head = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><link rel="icon" href="/static/favicon-32.png"><link rel="apple-touch-icon" href="/static/favicon-180.png"><meta name="theme-color" content="#223549"></head><body style="margin:0">';
  return send(res, 200, head + fs.readFileSync(file, 'utf8') + '</body></html>', 'text/html; charset=utf-8');
}

function authorized(req, url) { return isAuthed(req, url); }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    const isGet = req.method === 'GET' || req.method === 'HEAD';
    if (isGet && (p === '/' || p === '/pickcheck.html' || p === '/index.html')) return page(res, APP_HTML);
    if (isGet && p === '/reports') return page(res, REPORTS_HTML);
    if (isGet && p === '/admin') return page(res, path.join(STATIC_DIR, 'admin.html'));   // lives in static/ so the updater ships it
    if (isGet && (p === '/inventory' || p === '/slots')) return page(res, path.join(ROOT, 'slots.html'));          // the slot map: where every lot sits
    if (isGet && p === '/rebrand') return page(res, path.join(ROOT, 'rebrand.html'));    // sales team's rebrand photo checklist (built by the Rebrand Audit tools)
    if (isGet && /^\/picklist\/\d+$/.test(p)) return page(res, path.join(ROOT, 'picklist.html'));
    if (isGet && p.startsWith('/static/')) {
      const file = path.join(STATIC_DIR, path.basename(p));
      if (!fs.existsSync(file)) return send(res, 404, 'Not found', 'text/plain');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
      return res.end(fs.readFileSync(file));
    }
    if (req.method === 'POST' && p === '/api/login') return signIn(req, res, await readBody(req));
    if (req.method === 'POST' && p === '/api/logout') return signOut(req, res);
    if (p === '/api/me') {
      if (!authorized(req, url)) return send(res, 401, { error: 'Sign in required.', signInRequired: true });
      return send(res, 200, { ok: true, pickerName: cfg.pickerName, open: !cfg.appPassword });
    }
    if (p === '/api/health') {
      if (!authorized(req, url)) return send(res, 401, { ok: true, bridge: 'pickcheck', signInRequired: true });
      return send(res, 200, {
        ok: true, bridge: 'pickcheck', loggedIn: !!token && tokenExp > Date.now(),
        sessionUntil: token ? new Date(tokenExp).toISOString() : null, user: cfg.cultiveraUsername, lastError, keyRequired: !!cfg.accessKey, pickerName: cfg.pickerName, countNeedsScan: !!cfg.countNeedsScan,
        locations: locations ? locations.status() : null, slotMap: !!cfg.slotMap.use, version: currentVersion(), startedAt: STARTED_AT, erp: erp.status(),
      });
    }
    if (p.startsWith('/api/')) {
      if (!authorized(req, url)) return send(res, 401, { error: 'Sign in required.', signInRequired: true });
      let m;
      if (p === '/api/rebrand') {                                          // shared ticks for /rebrand
        if (isGet) return send(res, 200, rebrandState());
        if (req.method !== 'POST') return send(res, 405, { error: 'POST or GET' });
        const body = await readBody(req);
        if (typeof body.id !== 'string' || !/^(central|sent|swapped):[a-z0-9-]{1,80}$/.test(body.id)) return send(res, 400, { error: 'bad id' });
        return send(res, 200, rebrandTick(body.id, !!body.done, String(body.by || '').slice(0, 40)));
      }
      if (req.method === 'POST' && p === '/api/events') {
        const body = await readBody(req);
        const events = sanitizeEvents(body.events);
        if (events.length) { appendEvents(events); lastEventAt = Date.now(); }
        send(res, 200, { ok: true, stored: events.length, countNeedsScan: !!cfg.countNeedsScan });   // the gun learns the switch with every batch
        // After answering the gun: email shortages to the office, and mark completed orders as Picked in the ERP.
        for (const e of events) if (e.event === 'line_short') notify.shortage(e).catch(() => {});   // one email per shortage; finishing the order is only logged
        if (cfg.erp.enabled) {
          // "order_short" = Finish pressed with declared shortages: the order is picked as far as it can be, so it counts as verified.
          const trigger = cfg.erp.markOn === 'verified' ? /^(order_verified|order_short)$/ : /^(order_complete|order_verified|order_short)$/;
          const nos = [...new Set(events.filter(e => trigger.test(e.event) && e.orderNo).map(e => String(e.orderNo)))];
          for (const no of nos) { const shortEv = events.find(e => e.event === 'order_short' && String(e.orderNo) === no); erp.markPicked(no, shortEv ? 'gun finished the order with shortages: ' + (shortEv.detail || '') : 'gun completed the order').catch(() => {}); }
        }
        return;
      }
      if (p === '/api/notify/status') return send(res, 200, notify.status());
      if (req.method === 'POST' && p === '/api/notify/test') return send(res, 200, await notify.test());
      if (p === '/api/shortages') return send(res, 200, { shortages: openShortages(Number(url.searchParams.get('days')) || 14) });
      // The daily manifest run skips an order that still has an open shortage and asks for the shortage to be emailed again:
      // ONE email listing every open shortage on the orders it names. Orders with nothing open are ignored.
      if (req.method === 'POST' && p === '/api/shortages/remind') {
        const body = await readBody(req);
        const r = await remindShortages(body.orders, body.reason, /^\d{4}-\d{2}-\d{2}$/.test(body.day || '') ? body.day : '');
        if (!r.shortages.length) return send(res, 200, { ok: true, sent: false, shortages: [] });
        return send(res, 200, { ok: r.sent, sent: r.sent, message: r.message, orders: r.orders, shortages: r.shortages });
      }
      // Daily manifest run (Mon-Thu through the Hub): status, settings, and "run now". A run answers at once and carries
      // on in the background (it can take minutes); the admin page follows it through /api/manifest/status.
      if (p === '/api/manifest/status') return send(res, 200, manifestRun.status());
      if (req.method === 'POST' && p === '/api/settings/manifest') {
        const body = await readBody(req);
        const patch = { manifest: {} };
        if (/^(off|preview|live)$/.test(body.mode || '')) patch.manifest.mode = body.mode;
        if (Number.isInteger(body.hour) && body.hour >= 0 && body.hour <= 23) patch.manifest.hour = body.hour;
        if (Number.isInteger(body.minute) && body.minute >= 0 && body.minute <= 59) patch.manifest.minute = body.minute;
        saveConfigPatch(patch); Object.assign(cfg.manifest, patch.manifest);
        log('Manifest run settings saved (mode ' + cfg.manifest.mode + ', ' + cfg.manifest.hour + ':' + pad(cfg.manifest.minute) + ')');
        return send(res, 200, manifestRun.status());
      }
      // Morning CCRS manifest check: status, settings, and "check now" (answers at once, carries on in the background).
      if (p === '/api/ccrs/status') return send(res, 200, ccrsCheck.status());
      if (req.method === 'POST' && p === '/api/settings/ccrs') {
        const body = await readBody(req);
        const patch = { ccrs: {} };
        if (/^(off|preview|live)$/.test(body.mode || '')) patch.ccrs.mode = body.mode;
        if (Number.isInteger(body.hour) && body.hour >= 0 && body.hour <= 23) patch.ccrs.hour = body.hour;
        if (Number.isInteger(body.minute) && body.minute >= 0 && body.minute <= 59) patch.ccrs.minute = body.minute;
        saveConfigPatch(patch); Object.assign(cfg.ccrs, patch.ccrs);
        log('CCRS check settings saved (mode ' + cfg.ccrs.mode + ', ' + cfg.ccrs.hour + ':' + pad(cfg.ccrs.minute) + ')');
        return send(res, 200, ccrsCheck.status());
      }
      if (req.method === 'POST' && p === '/api/ccrs/received') {
        const body = await readBody(req);
        const nos = (Array.isArray(body.orders) ? body.orders : []).map(x => String(x).replace(/\D/g, '')).filter(x => x.length >= 3).slice(0, 60);
        if (!nos.length) return send(res, 400, { error: 'Name at least one order number.' });
        ccrsCheck.markReceived(nos, body.received !== false);
        log('CCRS check: ' + nos.map(n => 'ORD-' + n).join(', ') + (body.received !== false ? ' marked as received by the office' : ' no longer marked as received'));
        return send(res, 200, ccrsCheck.status());
      }
      if (req.method === 'POST' && p === '/api/ccrs/run') {
        const body = await readBody(req);
        const mode = body.mode === 'live' ? 'live' : 'preview';
        if (mode === 'live' && body.confirm !== true) return send(res, 400, { error: 'A live check needs "confirm": true.' });
        if (ccrsCheck.running()) return send(res, 409, { error: 'A CCRS check is already in progress.' });
        if (!cfg.erp.enabled || !erp.configured()) return send(res, 400, { error: 'The Hub link is off. Turn it on above first.' });
        ccrsCheck.run({ mode, trigger: 'manual', only: Array.isArray(body.orders) ? body.orders.slice(0, 60) : null }).catch(e => log('CCRS check: ' + e.message));
        return send(res, 200, { ok: true, started: true, mode });
      }
      // "Shortage fixed" (the link in the Not manifested email): what is open on the named orders, and the button behind it,
      // which clears those shortages and starts a live manifest run for just those orders.
      if (p === '/api/manifest/fixed') {
        const body = isGet ? { orders: (url.searchParams.get('orders') || '').split(','), day: url.searchParams.get('day') || '' } : await readBody(req);
        const nos = [...new Set((Array.isArray(body.orders) ? body.orders : []).map(x => String(x).replace(/\D/g, '')).filter(x => x.length >= 3))].slice(0, 20);
        if (!nos.length) return send(res, 400, { error: 'Name at least one order number.' });
        const day = /^\d{4}-\d{2}-\d{2}$/.test(body.day || '') ? body.day : manifestRun.dayOf(nos);
        const open = openShortages(60).filter(x => nos.includes(String(x.orderNo)));
        if (isGet) return send(res, 200, { day, running: manifestRun.running(), orders: nos.map(no => ({ orderNo: no, store: (open.find(x => String(x.orderNo) === no) || {}).customer || '', shortages: open.filter(x => String(x.orderNo) === no).map(x => x.product + ': found ' + x.found + ' of ' + x.ordered) })) });
        if (req.method !== 'POST') return send(res, 405, { error: 'Use POST.' });
        if (body.confirm !== true) return send(res, 400, { error: 'This needs "confirm": true.' });
        if (!day) return send(res, 400, { error: 'The pickup day of ' + nos.map(n => 'ORD-' + n).join(', ') + ' is not known here. Use Run now with the pickup day instead.' });
        if (manifestRun.running()) return send(res, 409, { error: 'A manifest run is already in progress. Try again when it has finished.' });
        if (!cfg.erp.enabled || !erp.configured()) return send(res, 400, { error: 'The Hub link is off. Turn it on above first.' });
        if (open.length) appendEvents(open.map(x => ({ ts: Date.now(), picker: 'office', orderNo: x.orderNo, customer: x.customer, event: 'line_unshort', product: x.product, lot: x.lot, before: x.found, after: x.found, target: x.ordered, detail: 'resolved: the office said the order is fixed (manifest link)' })));
        log('Shortage fixed link: ' + nos.map(n => 'ORD-' + n).join(', ') + ' (' + open.length + ' shortage' + (open.length === 1 ? '' : 's') + ' cleared), manifesting for ' + day);
        manifestRun.run({ day, mode: 'live', trigger: 'fixed', only: nos }).catch(e => log('Manifest run: ' + e.message));
        return send(res, 200, { ok: true, started: true, day, cleared: open.length });
      }
      if (req.method === 'POST' && p === '/api/manifest/run') {
        const body = await readBody(req);
        const mode = body.mode === 'live' ? 'live' : 'preview';
        if (mode === 'live' && body.confirm !== true) return send(res, 400, { error: 'A live run needs "confirm": true.' });
        if (manifestRun.running()) return send(res, 409, { error: 'A manifest run is already in progress.' });
        const day = /^\d{4}-\d{2}-\d{2}$/.test(body.day || '') ? body.day : manifestRun.targetDay();
        if (!day) return send(res, 400, { error: 'There is no manifest run on Friday, Saturday or Sunday. Pick the pickup day to run one anyway.' });
        if (!cfg.erp.enabled || !erp.configured()) return send(res, 400, { error: 'The Hub link is off. Turn it on above first.' });
        manifestRun.run({ day, mode, trigger: 'manual', only: Array.isArray(body.orders) ? body.orders.slice(0, 60) : null }).catch(e => log('Manifest run: ' + e.message));
        return send(res, 200, { ok: true, started: true, day, mode });
      }
      if (req.method === 'POST' && p === '/api/shortages/resolve') {                 // office clears a shortage from the reports page
        const body = await readBody(req);
        const orderNo = clip(body.orderNo, 12), product = clip(body.product, 120);
        const s = openShortages(60).find(x => x.orderNo === orderNo && x.product === product);
        if (!s) return send(res, 404, { error: 'That shortage is not open (already resolved?)' });
        appendEvents([{ ts: Date.now(), picker: 'office', orderNo, customer: s.customer, event: 'line_unshort', product, lot: s.lot, before: s.found, after: s.found, target: s.ordered, detail: 'resolved from the reports page' }]);
        log('Shortage resolved from reports: ORD-' + orderNo + ' ' + product);
        return send(res, 200, { ok: true, shortages: openShortages(14) });
      }
      if (req.method === 'POST' && p === '/api/settings/notify') {
        const body = await readBody(req);
        const patch = { notify: {} };
        for (const k of ['host', 'user', 'from', 'to']) if (typeof body[k] === 'string') patch.notify[k] = body[k].trim();
        if (body.port) patch.notify.port = Number(body.port) || 465;
        if (typeof body.password === 'string' && body.password.trim()) patch.notify.password = body.password.replace(/\s+/g, ''); // Google shows app passwords as 'abcd efgh ijkl mnop'; the spaces are not part of it
        if (typeof body.enabled === 'boolean') patch.notify.enabled = body.enabled;
        saveConfigPatch(patch); Object.assign(cfg.notify, patch.notify);
        log('Email settings saved (' + (cfg.notify.enabled ? 'enabled' : 'disabled') + ', to ' + (cfg.notify.to || 'nobody') + ')');
        return send(res, 200, notify.status());
      }
      if (p === '/api/erp/status') { let catchUp = null; try { catchUp = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'erp-catchup-2026-11.json'), 'utf8')); } catch (e) {} return send(res, 200, { ...erp.status(), catchUp }); }
      if (req.method === 'POST' && p === '/api/erp/test') return send(res, 200, await erp.test());
      if (req.method === 'POST' && (m = p.match(/^\/api\/erp\/mark\/(\d+)$/))) { const b = await readBody(req).catch(() => ({})); return send(res, 200, await erp.markPicked(m[1], clip(b.why, 400) || 'marked from the reports page', b.at)); }
      if ((m = p.match(/^\/api\/erp\/delivery\/(\d+)$/))) { const row = await erp.readDelivery(m[1]); return send(res, 200, { delivery: row }); }
      if (p === '/api/erp/recent') return send(res, 200, await erp.readRecent());
      // Orders leaving the facility. GET lists the Hub calendar's deliveries for a day with their live Cultivera status;
      // POST marks orders picked up in the Hub and releases them in Cultivera.
      if (p === '/api/pickups' && isGet) {
        if (!cfg.erp.enabled || !erp.configured()) return send(res, 400, { error: 'The Hub link is off. Turn it on at /admin to use pickups.' });
        const day = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('day') || '') ? url.searchParams.get('day') : localDay(Date.now());
        const list = await erp.leaving(day);
        await pool(list, 6, async o => {
          try { const c = await getOrder(o.orderNo); o.cultStatus = c.released ? 'Released' : (c.status || ''); o.released = !!c.released; o.cancelled = !!c.cancelled; if (!o.store) o.store = c.customer || ''; }
          catch (e) { o.cultStatus = ''; o.cultError = e.message; }
        });
        return send(res, 200, { day, orders: list });
      }
      if (req.method === 'POST' && p === '/api/pickups/mark') {
        const body = await readBody(req);
        const nos = [...new Set((Array.isArray(body.orders) ? body.orders : []).map(n => String(n).replace(/\D/g, '')).filter(Boolean))].slice(0, 60);
        if (!nos.length) return send(res, 400, { error: 'No orders given.' });
        const by = clip(body.picker, 60) || cfg.pickerName;
        lastEventAt = Date.now();
        const results = [];
        for (const no of nos) {
          let cult = null, cultError = '';
          try { cult = await getOrder(no, true); } catch (e) { cultError = e.message; }
          const hub = await erp.markPickedUp(no, by);
          const release = await erp.releaseOrder(no, cult, by);
          results.push({ orderNo: no, customer: cult ? cult.customer : '', hub, release, cultError });
        }
        lastEventAt = Date.now();
        send(res, 200, { results });
        pickupProblems(by, results.filter(r => !r.hub.ok || !r.release.ok));
        return;
      }
      if (req.method === 'POST' && p === '/api/settings/erp') {
        const body = await readBody(req);
        const patch = { erp: {} };
        if (typeof body.email === 'string') patch.erp.email = body.email.trim();
        if (typeof body.password === 'string' && body.password) patch.erp.password = body.password;
        if (typeof body.enabled === 'boolean') patch.erp.enabled = body.enabled;
        if (body.markOn === 'complete' || body.markOn === 'verified') patch.erp.markOn = body.markOn;
        saveConfigPatch(patch); Object.assign(cfg.erp, patch.erp); erp.reset();
        log('ERP settings saved (' + (cfg.erp.enabled ? 'enabled' : 'disabled') + ', ' + (cfg.erp.email || 'no email') + ')');
        return send(res, 200, erp.status());
      }
      if (p === '/api/picks' || p === '/api/picks.csv') {
        const { from, to } = dateRange(url);
        const events = readEvents(from, to);
        if (p.endsWith('.csv')) {
          res.setHeader('Content-Disposition', 'attachment; filename="picks-' + from + '-to-' + to + '.csv"');
          return send(res, 200, CSV_HEADER.join(',') + '\n' + events.map(e => CSV_HEADER.map(h => csvCell(e[h])).join(',')).join('\n') + '\n', 'text/csv; charset=utf-8');
        }
        return send(res, 200, { from, to, count: events.length, events });
      }
      if (p === '/api/stats') {
        const { from, to } = dateRange(url);
        return send(res, 200, { from, to, ...buildStats(readEvents(from, to)) });
      }
      if ((m = p.match(/^\/api\/order\/([^/]+)$/))) {
        const data = await getOrder(decodeURIComponent(m[1]));
        log('Order ' + data.orderNo + ' -> ' + data.lines.length + ' lines for ' + data.customer + ' [' + data.status + ']');
        return send(res, 200, data);
      }
      if (p === '/api/update/status') return send(res, 200, await updateStatus());
      if (req.method === 'POST' && /^\/api\/update\/(apply|rollback)$/.test(p) && (manifestRun.running() || ccrsCheck.running())) return send(res, 409, { error: 'A manifest run or CCRS check is in progress. Try again when it has finished.' });
      if (req.method === 'POST' && p === '/api/update/apply') { const latest = await applyUpdate('requested from the reports page'); send(res, 200, { ok: true, restarting: true, version: latest }); return restartSoon(); }
      if (req.method === 'POST' && p === '/api/update/rollback') { const n = rollback(); send(res, 200, { ok: true, restarting: true, restored: n }); return restartSoon(); }
      if (p === '/api/open-orders') return send(res, 200, { orders: await openOrders(), fetchedAt: new Date(openCache.at).toISOString() });
      if ((m = p.match(/^\/api\/find-by-lot\/([^/]+)$/))) {
        const matches = await findByLot(decodeURIComponent(m[1]));
        log('Lot lookup ' + m[1].slice(-6) + ' -> ' + matches.map(x => x.orderNo).join(', ') || 'no match');
        return send(res, 200, { matches });
      }
      if (p === '/api/order-log') return send(res, 200, orderLog(url.searchParams.get('q')));
      // Count without a scanned label: the gun asks, the office decides from the emailed link, the gun reads the answer.
      // Slot map: /slots (office) and the gun's Put away screen.
      if (p === '/api/slots' && isGet) return send(res, 200, await slots.view({ refresh: url.searchParams.get('refresh') === '1' }));
      if (p === '/api/slots/list' && isGet) return send(res, 200, slots.list());
      if (p === '/api/slots/history' && isGet) return send(res, 200, slots.history({ q: url.searchParams.get('q') || '' }));
      if (p === '/api/audit' && isGet) return send(res, 200, slots.auditView());
      if (req.method === 'POST' && p === '/api/audit/empty') { lastEventAt = Date.now(); return send(res, 200, slots.auditEmpty(await readBody(req))); }
      if (req.method === 'POST' && p === '/api/audit/list') { const b = await readBody(req); return send(res, 200, await slots.auditList({ send: b.send === true })); }
      if (req.method === 'POST' && p === '/api/audit/report') { const b = await readBody(req); const r = await slots.auditReport({ send: b.send === true }); return send(res, 200, { subject: r.subject, text: r.text, fix: r.fix, rows: r.rows, emailed: r.emailed, message: r.message }); }
      if (p === '/api/slots/not-for-sale' && isGet) return send(res, 200, { rows: await slots.notForSale(), email: slots.reportStatus() });
      if (req.method === 'POST' && p === '/api/slots/report') { const b = await readBody(req); const r = await slots.report({ send: b.send === true, trigger: 'manual' }); return send(res, 200, { subject: r.subject, text: r.text, count: r.count, emailed: r.emailed, message: r.message, email: slots.reportStatus() }); }
      if (p === '/api/slots/scan' && isGet) return send(res, 200, await slots.scan(url.searchParams.get('code')));
      if (req.method === 'POST' && p === '/api/slots/put') { const b = await readBody(req); if (b.gun === true) lastEventAt = Date.now(); return send(res, 200, await slots.put(b)); }
      if (req.method === 'POST' && p === '/api/slots/clear') return send(res, 200, slots.clear(await readBody(req)));
      if (req.method === 'POST' && p === '/api/slots/put-back') return send(res, 200, await slots.putBack(await readBody(req)));
      if (req.method === 'POST' && p === '/api/slots/add') return send(res, 200, slots.add(await readBody(req)));
      if (req.method === 'POST' && p === '/api/slots/remove') return send(res, 200, slots.remove(await readBody(req)));
      if (req.method === 'POST' && p === '/api/slots/import') return send(res, 200, await slots.importWorkbook(await readBody(req)));
      if (req.method === 'POST' && p === '/api/settings/slot-map') { const b = await readBody(req); const on = b.use === true; saveConfigPatch({ slotMap: { use: on } }); cfg.slotMap.use = on; cache.clear(); log('Pick-list locations now come from ' + (on ? 'the slot map' : 'the workbook')); return send(res, 200, { use: on }); }
      if (req.method === 'POST' && p === '/api/settings/password') return changePassword(req, res, await readBody(req));
      if (req.method === 'POST' && p === '/api/settings/count-scan') { const b = await readBody(req); const on = b.on === true; saveConfigPatch({ countNeedsScan: on }); cfg.countNeedsScan = on; log('Count needs a scanned label: ' + (on ? 'ON' : 'off')); return send(res, 200, { countNeedsScan: on }); }
      if (req.method === 'POST' && p === '/api/override/request') return send(res, 200, await overrides.request(await readBody(req)));
      if (req.method === 'POST' && p === '/api/override/decide') { const b = await readBody(req); return send(res, 200, overrides.decide(b.id, b.k, b.allow === true)); }
      if (isGet && p === '/api/override') {
        if (url.searchParams.get('id')) return send(res, 200, overrides.view(url.searchParams.get('id'), url.searchParams.get('k')));
        if (url.searchParams.get('order')) return send(res, 200, { requests: overrides.forOrder(url.searchParams.get('order')) });
        return send(res, 200, { requests: overrides.recent() });
      }
      if (p === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim();
        if (q.length < 2) return send(res, 200, []);
        return send(res, 200, await searchOrders(q));
      }
      return send(res, 404, { error: 'Unknown API route' });
    }
    return send(res, 404, 'Not found', 'text/plain');
  } catch (e) {
    lastError = { at: new Date().toISOString(), message: e.message };
    log('ERROR ' + req.method + ' ' + p + ' -> ' + e.message);
    return send(res, e.status || 500, { error: e.message });
  }
});

function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address + '  (' + name + ')');
  }
  return out;
}

// Listen on both IPv4 and IPv6 ("localhost" resolves to ::1 for some clients, including the tunnel service).
// One-time catch-up for the Hub's move of crm_deliveries into its main project (Nov 2026). Until this version, finished
// orders were marked in the old CRM project, which the Hub had stopped reading, so the calendar kept saying "Not picked".
// Re-mark the orders the gun finished that are still upcoming and still not picked in the Hub, with the gun's real finish
// time. Runs once: data/erp-catchup-2026-11.json records it, so later restarts leave the Hub alone and a pick someone
// undid on purpose stays undone.
async function erpCatchUp() {
  const marker = path.join(DATA_DIR, 'erp-catchup-2026-11.json');
  if (!cfg.erp.enabled || !erp.configured() || fs.existsSync(marker)) return;
  if (await erp.where() !== 'local') return;                       // old layout: the marks already went to the right place
  const today = localDay(Date.now());
  const trigger = cfg.erp.markOn === 'verified' ? /^(order_verified|order_short)$/ : /^(order_complete|order_verified|order_short)$/;
  const finished = new Map();                                      // order -> its latest finish event
  for (const e of readEvents(localDay(Date.now() - 21 * 86400000), today)) if (trigger.test(e.event) && e.orderNo && e.picker !== 'bridge') finished.set(String(e.orderNo), e);
  const out = { at: new Date().toISOString(), checked: 0, marked: [], alreadyPicked: 0, past: 0, notOnCalendar: 0, failed: [] };
  for (const [no, e] of finished) {
    try {
      const row = await erp.readDelivery(no); out.checked++;
      if (!row) { out.notOnCalendar++; continue; }
      if (row.pick_status === 'picked' || row.pick_status === 'picked_up') { out.alreadyPicked++; continue; }
      const day = String(row.scheduled_date || row.delivery_date || '').slice(0, 10);
      if (!day || day < today) { out.past++; continue; }             // already out the door: leave old records alone
      const r = await erp.markPicked(no, e.event === 'order_short' ? 'gun finished the order with shortages: ' + (e.detail || '') : 'gun completed the order', e.timestamp);
      if (r.ok) out.marked.push(no); else out.failed.push(no + ': ' + r.message);
    } catch (err) { out.failed.push(no + ': ' + err.message); }
  }
  log('ERP catch-up: ' + out.marked.length + ' marked picked in the Hub, ' + out.alreadyPicked + ' already picked, ' + out.past + ' past, ' + out.notOnCalendar + ' not on the calendar, ' + out.failed.length + ' failed');
  // Record it only when the Hub answered for every order; otherwise try again on the next start.
  if (out.checked === finished.size && !out.failed.length) fs.writeFileSync(marker, JSON.stringify(out, null, 2));
}

server.listen(cfg.port, '::', async () => {
  console.log('\nPick Check bridge listening on port ' + cfg.port);
  console.log('Open on the gun:');
  for (const a of lanAddresses()) console.log('   http://' + a.split(' ')[0] + ':' + cfg.port + '/');
  if (cfg.publicUrl) console.log('   ' + cfg.publicUrl + '  (via the Cloudflare Tunnel service)');
  console.log(cfg.appPassword ? 'Sign-in: shared password is set.' : 'Sign-in: NO PASSWORD SET — anyone who can reach this address can use it. Set "appPassword" in config.json before publishing it on the internet.');
  console.log('');
  try { await login(); }
  catch (e) { lastError = { at: new Date().toISOString(), message: e.message }; console.error(ts(), 'WARNING: ' + e.message); }
  if (locations) await locations.ensure();
  // Pre-build the lot index for open orders so the first "scan a package to find its order" is instant.
  const warmLots = () => openOrders().then(list => Promise.all(list.filter(o => o.ready).map(o => rawPickList(o.id).catch(() => null)))).then(() => log('Lot index ready (' + openCache.list.length + ' open orders)')).catch(e => log('Lot index: ' + e.message));
  setTimeout(warmLots, 3000);
  setInterval(warmLots, 4 * 60 * 1000);
  setTimeout(() => erpCatchUp().catch(e => log('ERP catch-up: ' + e.message)), 45000);
  // Daily manifest run: Mon-Thu at manifest.hour:minute (default 2:00 pm). "preview" mode files nothing.
  log('Manifest run: ' + (cfg.manifest.mode === 'off' ? 'off' : cfg.manifest.mode + ' mode, Mon-Thu at ' + cfg.manifest.hour + ':' + pad(cfg.manifest.minute)));
  setTimeout(() => { manifestRun.recover(); manifestRun.tick(); setInterval(manifestRun.tick, 30000); }, 60000);
  // Morning CCRS manifest check: Mon-Thu at ccrs.hour:minute (default 6:00 am). "preview" mode re-submits nothing.
  log('CCRS check: ' + (cfg.ccrs.mode === 'off' ? 'off' : cfg.ccrs.mode + ' mode, Mon-Thu at ' + cfg.ccrs.hour + ':' + pad(cfg.ccrs.minute)));
  setTimeout(() => { ccrsCheck.tick(); setInterval(ccrsCheck.tick, 30000); }, 90000);
  // Slot map: every 10 minutes, mark the lots that sold out (they stay in their slot) and unmark the ones back in stock.
  setInterval(() => slots.sweep().catch(e => log('Slots: ' + e.message)), 10 * 60000);
  setTimeout(() => { slots.reportTick(); setInterval(slots.reportTick, 5 * 60000); }, 3 * 60000);   // weekly email: lots in a slot that are not for sale
  setTimeout(() => { slots.auditTick(); setInterval(slots.auditTick, 5 * 60000); }, 4 * 60000);     // 5 pm email: what the day's audit found
  // Unattended updates. "idle": check GitHub every 10 minutes and install a pending update once the gun has been idle
  // for updates.idleMinutes. "hour": only during updates.autoHour. "manual": never (reports page only).
  if (cfg.updates.repo) {
    const u = cfg.updates;
    const mode = u.auto === 'manual' ? 'manual only (reports page)' : u.auto === 'hour' ? 'automatic at ' + u.autoHour + ':00' : 'automatic within ~10 min of a push, once the gun is idle ' + u.idleMinutes + ' min';
    log('Updates: ' + u.repo + ' (' + (u.branch || 'main') + '), running version ' + (shortSha(currentVersion().sha) || 'unrecorded') + ', ' + mode);
    if (u.auto !== 'manual') setInterval(async () => {
      try {
        if (u.auto === 'hour' && new Date().getHours() !== u.autoHour) return;
        if (manifestRun.running() || ccrsCheck.running()) return;        // never restart in the middle of a manifest run or CCRS check
        if (Date.now() - Math.max(lastEventAt, Date.parse(STARTED_AT)) < u.idleMinutes * 60 * 1000) return;   // gun busy, or just restarted
        const s = await updateStatus();
        if (s.updateAvailable) { await applyUpdate('automatic'); restartSoon(); }
      } catch (e) { log('Automatic update: ' + e.message); }
    }, 10 * 60 * 1000);
  }
  // Keep the session warm so the first scan of the morning is instant. After a network blip, retry every 2 minutes
  // until Cultivera is reachable again; otherwise check every 30 minutes.
  let warmTimer = null;
  const keepWarm = async () => {
    let delay = 30 * 60 * 1000;
    try { await ensureToken(); }
    catch (e) {
      lastError = { at: new Date().toISOString(), message: e.message };
      log((e.network ? 'Keep-alive: ' : 'Keep-alive login failed: ') + e.message);
      if (e.network) delay = 2 * 60 * 1000;
    }
    warmTimer = setTimeout(keepWarm, delay);
  };
  warmTimer = setTimeout(keepWarm, 30 * 60 * 1000);
});
