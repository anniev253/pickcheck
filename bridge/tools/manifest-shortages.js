#!/usr/bin/env node
'use strict';
/*
 * Shortage gate for the daily manifest run (runs on the office laptop, not on the warehouse PC).
 *
 *   node manifest-shortages.js check 16515 16516 16517     -> which of these orders still have an OPEN shortage from the gun
 *   node manifest-shortages.js remind 16515 16517          -> ask the bridge to email those open shortages again (ONE email)
 *
 * Prints one JSON object. It talks to the live bridge (config "publicUrl", default https://oleumorders.com) with the team
 * password from bridge/config.json, which is never printed. The sign-in is kept in bridge/data/laptop-session.txt and
 * reused, because the bridge allows only 10 sign-ins per address per 15 minutes.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const base = String(cfg.publicUrl || 'https://oleumorders.com').replace(/\/+$/, '');
const jar = path.join(ROOT, 'data', 'laptop-session.txt');
let cookie = ''; try { cookie = fs.readFileSync(jar, 'utf8').trim(); } catch (e) {}

async function raw(p, body) {
  const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  const sc = r.headers.get('set-cookie');
  if (sc) { cookie = sc.split(';')[0]; try { fs.mkdirSync(path.dirname(jar), { recursive: true }); fs.writeFileSync(jar, cookie); } catch (e) {} }
  const t = await r.text();
  try { return JSON.parse(t); } catch (e) { return { error: 'HTTP ' + r.status + ': ' + t.slice(0, 160) }; }
}
async function api(p, body) {
  let j = await raw(p, body);
  if (j && j.signInRequired) {
    if (!cfg.appPassword) throw new Error('the bridge asks for a sign-in and config.json has no appPassword');
    const si = await raw('/api/login', { password: cfg.appPassword });
    if (!si.ok) throw new Error('sign-in to the bridge failed: ' + (si.error || 'unknown'));
    j = await raw(p, body);
  }
  return j;
}

// ---- plan: what the manifest run should do for one pickup day -------------------------------------------------------
// Target day: Mon/Tue/Wed -> tomorrow; Thursday -> the coming Monday (nothing leaves on Friday); Fri/Sat/Sun -> no run.
const pad = n => String(n).padStart(2, '0');
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
function targetDay(now = new Date()) {
  const dow = now.getDay();                                   // 0 Sun .. 6 Sat
  if (dow === 0 || dow >= 5) return null;
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (dow === 4 ? 4 : 1));
  return ymd(d);
}
async function plan(dayArg) {
  const today = ymd(new Date());
  const day = /^\d{4}-\d{2}-\d{2}$/.test(dayArg || '') ? dayArg : targetDay();
  if (!day) return { ok: true, today, targetDay: null, note: 'No manifest run on Friday, Saturday or Sunday.', orders: [] };
  const r = await api('/api/pickups?day=' + day);
  if (!r || !Array.isArray(r.orders)) throw new Error((r && r.error) || 'the bridge did not return the orders leaving ' + day);
  const sh = await api('/api/shortages?days=30');
  if (!sh || !Array.isArray(sh.shortages)) throw new Error((sh && sh.error) || 'the bridge did not return the shortage list');
  const orders = r.orders.map(o => {
    const no = String(o.orderNo), driver = String(o.driver || '').trim(), vehicle = String(o.vehicle || '').trim();
    const status = String(o.cultStatus || '').trim(), delivers = String(o.deliveryDate || '').slice(0, 10);
    const shortages = sh.shortages.filter(x => String(x.orderNo) === no).map(x => x.product + ': found ' + x.found + ' of ' + x.ordered);
    const out = { orderNo: no, store: o.store || '', city: o.city || '', units: o.units, driver: driver || null, vehicle: vehicle || null, delivers: delivers || null, status: o.released ? 'Released' : status, picked: o.pick || 'none', shortages };
    const skip = why => Object.assign(out, { action: 'skip', reason: why });
    if (o.cancelled) return skip('cancelled in Cultivera');
    if (o.released) return skip('already released');
    if (status === 'Invoiced') return skip('already invoiced (check whether the invoice email went out)');
    if (!/^(Sublotted|Manifested|Quarantined)$/.test(status)) return skip('status is ' + (status || 'unknown') + ', not Sublotted');
    if (shortages.length) return Object.assign(skip('unresolved shortage'), { shortageBlocked: true });
    if (!driver || /needs driver/i.test(driver)) return skip('no driver on the delivery');
    const third = /terpene/i.test(driver);
    if (!third && !vehicle) return skip('in-house driver ' + driver + ' has no vehicle on the delivery');
    if (!delivers) return skip('no delivery date on the delivery');
    if (delivers < day) return skip('delivery date ' + delivers + ' is before the pickup day');
    return Object.assign(out, {
      action: status === 'Sublotted' ? 'manifest, invoice, email' : 'invoice, email (already manifested)',
      method: third ? 'Third-Party Agent' : 'Delivery (our driver)', agent: third ? 'TERPENE TRANSIT' : null,
      departure: day + 'T08:00', arrival: delivers + 'T17:00',
      route: 'Oleum Labs to ' + (o.store || 'the store') + (o.city ? ', ' + o.city : '') + ' by the most direct route',
    });
  });
  // Sample orders (every line is a sample) belong to the sample manifest routine, not this run: skip them.
  const todo = orders.filter(o => o.action !== 'skip');
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(4, todo.length) }, async () => {
    while (i < todo.length) {
      const o = todo[i++];
      try {
        const d = await api('/api/order/' + o.orderNo), lines = (d && d.lines) || [];
        if (!lines.length) throw new Error((d && d.error) || 'no lines');
        const samples = lines.filter(l => l.sample).length;
        if (samples) { for (const k of ['method', 'agent', 'departure', 'arrival', 'route']) delete o[k]; Object.assign(o, { action: 'skip', reason: samples === lines.length ? 'sample order (handled by the sample manifest routine)' : 'has ' + samples + ' sample line(s) among ' + lines.length + ': do by hand', sample: true }); }
      } catch (e) { for (const k of ['method', 'agent', 'departure', 'arrival', 'route']) delete o[k]; Object.assign(o, { action: 'skip', reason: 'could not read the order from Cultivera (' + e.message + ')' }); }
    }
  }));
  return { ok: true, today, targetDay: day, count: orders.length, toDo: orders.filter(o => o.action !== 'skip').map(o => o.orderNo),
    shortageBlocked: orders.filter(o => o.shortageBlocked).map(o => o.orderNo), orders };
}

(async () => {
  if (process.argv[2] === 'plan') { console.log(JSON.stringify(await plan(process.argv[3]), null, 1)); return; }
  const [mode, ...rest] = process.argv.slice(2);
  const orders = [...new Set(rest.map(x => String(x).replace(/\D/g, '')).filter(Boolean))];
  if (!/^(check|remind)$/.test(mode || '') || !orders.length) { console.log(JSON.stringify({ ok: false, error: 'usage: manifest-shortages.js check|remind <order numbers>' })); process.exit(2); }
  if (mode === 'check') {
    const r = await api('/api/shortages?days=30');
    if (!r || !Array.isArray(r.shortages)) throw new Error((r && r.error) || 'the bridge did not return the shortage list');
    const open = r.shortages.filter(x => orders.includes(String(x.orderNo)));
    const blocked = [...new Set(open.map(x => String(x.orderNo)))];
    console.log(JSON.stringify({ ok: true, checked: orders, blocked, clear: orders.filter(n => !blocked.includes(n)),
      shortages: open.map(x => ({ orderNo: x.orderNo, customer: x.customer, product: x.product, lot: x.lot, found: x.found, ordered: x.ordered, reported: x.at })) }, null, 1));
  } else {
    const r = await api('/api/shortages/remind', { orders, reason: 'These orders were NOT manifested by the scheduled manifest run because a shortage reported from the gun is still open.' });
    if (!r || r.error) throw new Error((r && r.error) || 'the bridge did not answer');
    console.log(JSON.stringify({ ok: !!r.ok, sent: !!r.sent, message: r.message || (r.sent ? 'sent' : 'nothing open on those orders, no email sent'), orders: r.orders || [] }, null, 1));
  }
})().catch(e => { console.log(JSON.stringify({ ok: false, error: e.message })); process.exit(1); });
