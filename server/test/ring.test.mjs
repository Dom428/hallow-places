// 1.4: "Ring" - find a family member's phone. Over real HTTP on 127.0.0.1 with a test clock and a made-up family: who may
// ring whom, the phone's own "Let family ring this phone", the ring travelling in the feed / family checks and /pub
// replies (no push service), "Rang" vs "Will ring when the phone next checks in", the expiry, the rate limit and the
// family's activity.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.js';
import { decryptOwnTracks } from '../lib/secretbox.js';
import { RING_SECONDS, RING_EXPIRES_MIN, deviceKnowsRing } from '../lib/ring.js';
import { HOME, offset } from './helpers.mjs';

let now = Date.UTC(2026, 10, 16, 9, 0);
let app, base, dir, admin, tok = {}, keys = {}, web = {};

async function call(method, p, { body, cookie, auth, raw } = {}) {
  const h = {};
  if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
  if (method === 'POST' && p.startsWith('/api/')) h['X-Hallow'] = '1';
  if (cookie) h.Cookie = cookie;
  if (auth) h.Authorization = 'Basic ' + Buffer.from(`${auth}:${tok[auth]}`).toString('base64');
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { }
  const set = r.headers.get('set-cookie');
  return { status: r.status, json, cookie: set ? set.split(';')[0] : null };
}
const hello = (who, ring, app = 'Hallow Places for Android 1.4') => call('POST', '/api/phone/hello', { auth: who, body: { name: 'Made-up phone', app, ...(ring === undefined ? {} : { ring }) } });
const fix = (p, extra = {}) => ({ _type: 'location', lat: +p.lat.toFixed(6), lon: +p.lon.toFixed(6), tst: Math.floor(now / 1000), acc: 12, ...extra });

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-ring-'));
  app = createServer({ dataDir: dir, adminPassword: 'admin-password-123', log: false, now: () => now, tickMs: 3600000, ringWaitMs: 400 });
  base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
  admin = (await call('POST', '/api/login', { body: { user: 'admin', password: 'admin-password-123' } })).cookie;
  for (const n of ['Ava', 'Ben', 'Cal', 'Dee']) await call('POST', '/api/admin/person', { cookie: admin, body: { name: n, password: 'made-up-pass-' + n, encrypt: n === 'Ava' } });
  for (const id of ['ava', 'ben', 'cal', 'dee']) tok[id] = (await call('POST', '/api/admin/person/phone', { cookie: admin, body: { id } })).json.token;
  keys.ava = app.store.config.people.find(p => p.id === 'ava').encryptionKey;
  for (const id of ['ava', 'ben']) web[id] = (await call('POST', '/api/login', { body: { user: id, password: 'made-up-pass-' + id[0].toUpperCase() + id.slice(1) } })).cookie;
  await hello('ava', true); await hello('ben', true);
  await hello('cal', false);                                        // Cal turned "Let family ring this phone" off
  await hello('dee', undefined, 'Hallow Places for Android 1.3');   // Dee's app is older than 1.4
});
test.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('who can be rung: the phone says so in its hello; the family sees it on the cards', async () => {
  const fam = (await call('GET', '/api/map', { cookie: web.ben })).json;
  assert.deepEqual(Object.fromEntries(fam.people.map(p => [p.id, p.ring])), { ava: true, ben: true, cal: false, dee: false });
  assert.equal(deviceKnowsRing({ app: 'Hallow Places for Android 1.4', ring: false }), true);
  assert.equal(deviceKnowsRing({ app: 'Hallow Places for Android 1.3' }), false);
  const me = (await call('GET', '/api/me', { cookie: web.ava })).json;
  assert.equal(me.devices[0].ring, true, 'the Me page shows that the family can ring this phone');
});

test('refused: the admin account, not signed in, a phone that turned it off, an old app, someone paused, an unknown person', async () => {
  assert.equal((await call('POST', '/api/ring', { cookie: admin, body: { to: 'ava' } })).status, 403, 'the admin is not a family member');
  assert.equal((await call('POST', '/api/ring', { body: { to: 'ava' } })).status, 401);
  const off = await call('POST', '/api/ring', { cookie: web.ben, body: { to: 'cal' } });
  assert.equal(off.status, 403); assert.match(off.json.error, /doesn't let the family ring it/);
  const old = await call('POST', '/api/phone/ring', { auth: 'ben', body: { to: 'dee' } });
  assert.equal(old.status, 409); assert.match(old.json.error, /1\.4 or newer/);
  assert.equal((await call('POST', '/api/phone/ring', { auth: 'ben', body: { to: 'nobody' } })).status, 400);
  // a ring from a phone needs the X-Hallow header like every phone POST
  assert.equal((await fetch(base + '/api/phone/ring', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from('ben:' + tok.ben).toString('base64') }, body: '{"to":"ava"}' })).status, 403);
  // paused: nobody rings them (it would tell whether their phone is on); nothing was logged or queued by any of these
  await call('POST', '/api/phone/pause', { auth: 'ava', body: { paused: true } });
  const p = await call('POST', '/api/ring', { cookie: web.ben, body: { to: 'ava' } });
  assert.equal(p.status, 409); assert.match(p.json.error, /paused/);
  await call('POST', '/api/phone/pause', { auth: 'ava', body: { paused: false } });
  assert.equal(app.store.state.rings.length, 0);
  assert.ok(!app.store.state.feed.some(a => a.kind === 'ring'));
});

test('the phone answers in time: "Rang", the phone got it in its feed check, and the activity says it rang', async () => {
  const pending = call('POST', '/api/ring', { cookie: web.ben, body: { to: 'ava' } });
  let ring = null;
  for (let i = 0; i < 40 && !ring; i++) { ring = (await call('GET', '/api/phone/feed?since=' + now, { auth: 'ava' })).json.rings[0]; if (!ring) await new Promise(r => setTimeout(r, 10)); }
  assert.ok(ring, 'the ring arrives with the feed check');
  assert.deepEqual(Object.keys(ring).sort(), ['expires', 'format', 'from', 'fromName', 'id', 'seconds', 'to', 'ts']);
  assert.equal(ring.fromName, 'Ben'); assert.equal(ring.to, 'ava'); assert.equal(ring.seconds, RING_SECONDS);
  assert.equal(ring.expires - ring.ts, RING_EXPIRES_MIN * 60000);
  assert.equal((await call('GET', '/api/phone/feed?since=0', { auth: 'ben' })).json.rings.length, 0, "only the rung phone gets it");
  assert.equal((await call('POST', '/api/phone/ring/ack', { auth: 'ben', body: { id: ring.id, state: 'rang' } })).status, 404, 'only the rung phone may answer');
  assert.equal((await call('POST', '/api/phone/ring/ack', { auth: 'ava', body: { id: ring.id, state: 'rang' } })).json.status, 'rang');
  const r = await pending;
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.ring.status, r.json.ring.text, r.json.ring.toName], ['rang', 'Rang', 'Ava']);
  const item = (await call('GET', '/api/feed', { cookie: web.ava })).json.feed.find(a => a.kind === 'ring');
  assert.equal(item.text, "Ben rang Ava's phone - it rang at 09:00");
  assert.equal(item.pushed, false, 'the activity, not a Discord / ntfy push');
  assert.equal((await call('GET', '/api/phone/feed?since=0', { auth: 'ava' })).json.rings.length, 0, 'answered: not again');
  await call('POST', '/api/phone/ring/ack', { auth: 'ava', body: { id: ring.id, state: 'stopped' } });
  assert.match((await call('GET', '/api/feed', { cookie: web.ava })).json.feed.find(a => a.kind === 'ring').text, /stopped on the phone at 09:00/);
});

test('once a minute per sender', async () => {
  const again = await call('POST', '/api/ring', { cookie: web.ben, body: { to: 'ava' } });
  assert.equal(again.status, 429); assert.match(again.json.error, /a moment ago/); assert.ok(again.json.retryAfter > 0 && again.json.retryAfter <= 60);
  assert.equal((await call('POST', '/api/phone/ring', { auth: 'ben', body: { to: 'ava' } })).status, 429, 'the app and the web page are the same sender');
  now += 61000;
});

test('the phone does not answer: "Will ring when the phone next checks in", it rides on the /pub reply, then expires', async () => {
  const r = await call('POST', '/api/phone/ring', { auth: 'ava', body: { to: 'ben' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.ring.status, 'waiting');
  assert.equal(r.json.ring.text, 'Will ring when the phone next checks in (until 09:06)');
  // Ben's phone posts a position: the reply carries the ring as an OwnTracks-style cmd (Ben's phone is unencrypted)
  const pubR = await fetch(base + '/pub', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from('ben:' + tok.ben).toString('base64') }, body: JSON.stringify(fix(offset(HOME.lat, HOME.lon, 900, 0))) });
  const items = await pubR.json();
  const cmd = items.find(x => x._type === 'cmd' && x.action === 'hallowRing');
  assert.equal(cmd.ring.id, r.json.ring.id); assert.equal(cmd.ring.fromName, 'Ava');
  // the family check carries it too
  assert.equal((await call('GET', '/api/phone/family', { auth: 'ben' })).json.rings[0].id, r.json.ring.id);
  // nobody answered for 5 minutes: dropped, and the activity says so
  now += RING_EXPIRES_MIN * 60000 + 1000;
  app.tick();
  assert.equal((await call('GET', '/api/phone/feed?since=0', { auth: 'ben' })).json.rings.length, 0);
  assert.equal((await call('POST', '/api/phone/ring/ack', { auth: 'ben', body: { id: r.json.ring.id, state: 'rang' } })).json.status, 'expired', 'too late to ring');
  const item = app.store.state.feed.find(a => a.ring === r.json.ring.id);
  assert.equal(item.text, "Ava rang Ben's phone - the phone didn't check in in time, so it didn't ring");
});

test('sealed /pub replies carry the ring sealed; an OwnTracks phone or a phone with ringing off never gets one', async () => {
  now += 61000;
  const r = await call('POST', '/api/phone/ring', { auth: 'ben', body: { to: 'ava' } });
  assert.equal(r.json.ring.status, 'waiting');
  const body = JSON.stringify({ _type: 'encrypted', data: (await import('../lib/secretbox.js')).encryptOwnTracks(JSON.stringify(fix(offset(HOME.lat, HOME.lon, 900, 0))), keys.ava) });
  const items = await (await fetch(base + '/pub', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from('ava:' + tok.ava).toString('base64') }, body })).json();
  const opened = items.map(x => JSON.parse(decryptOwnTracks(x.data, keys.ava)));
  assert.ok(opened.some(x => x.action === 'hallowRing' && x.ring.id === r.json.ring.id));
  // Ava turns ringing off on her phone before it rang: it says "refused", the ring stops and is not sent again
  await hello('ava', false);
  assert.equal((await call('GET', '/api/phone/feed?since=0', { auth: 'ava' })).json.rings.length, 0);
  await call('POST', '/api/phone/ring/ack', { auth: 'ava', body: { id: r.json.ring.id, state: 'refused' } });
  assert.match(app.store.state.feed.find(a => a.ring === r.json.ring.id).text, /doesn't allow ringing/);
  await hello('ava', true);
});

test('ringing your own phone (lost at home) is fine, even while paused; a person removed takes their rings along', async () => {
  now += 61000;
  await call('POST', '/api/phone/pause', { auth: 'ben', body: { paused: true } });
  const r = await call('POST', '/api/ring', { cookie: web.ben, body: { to: 'ben' } });
  assert.equal(r.status, 200); assert.equal(r.json.ring.status, 'waiting');
  assert.equal(app.store.state.feed.find(a => a.ring === r.json.ring.id).text, 'Ben rang their own phone');
  await call('POST', '/api/phone/pause', { auth: 'ben', body: { paused: false } });
  await call('POST', '/api/admin/person/delete', { cookie: admin, body: { id: 'ben' } });
  assert.ok(!app.store.state.rings.some(x => x.to === 'ben' || x.from === 'ben'));
});
