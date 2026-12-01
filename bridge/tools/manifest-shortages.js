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

(async () => {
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
