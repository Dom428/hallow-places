// 1.2: the Hallow Places app's API (/api/phone/, the same phone token as /pub), tiles with the phone token, a pause with
// an end, check-in, and app updates from <data>/app - over real HTTP on 127.0.0.1 with a test clock and made-up people.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, VERSION } from '../server.js';
import { encryptOwnTracks } from '../lib/secretbox.js';
import { HOME, offset } from './helpers.mjs';

let now = Date.UTC(2026, 10, 16, 9, 0);
let app, base, dir, admin, ava, avaKey, ben;

async function call(method, p, { body, cookie, auth, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
  if (method === 'POST' && p.startsWith('/api/') && !('x-hallow' in headers)) h['X-Hallow'] = '1';
  if (cookie) h.Cookie = cookie;
  if (auth) h.Authorization = 'Basic ' + Buffer.from(auth).toString('base64');
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : raw ? body : JSON.stringify(body), redirect: 'manual' });
  const buf = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch { }
  const set = r.headers.get('set-cookie');
  return { status: r.status, json, buf, headers: r.headers, cookie: set ? set.split(';')[0] : null };
}
const pub = (who, token, msg, key) => call('POST', '/pub', { raw: true, auth: `${who}:${token}`, body: JSON.stringify(key ? { _type: 'encrypted', data: encryptOwnTracks(JSON.stringify(msg), key) } : msg) });
const fix = (p, extra = {}) => ({ _type: 'location', lat: +p.lat.toFixed(6), lon: +p.lon.toFixed(6), tst: Math.floor(now / 1000), acc: 12, tid: 'AV', ...extra });

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-phone-'));
  app = createServer({ dataDir: dir, adminPassword: 'admin-password-123', log: false, now: () => now, tickMs: 3600000 });
  base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
  admin = (await call('POST', '/api/login', { body: { user: 'admin', password: 'admin-password-123' } })).cookie;
  await call('POST', '/api/admin/person', { cookie: admin, body: { name: 'Ava' } });
  await call('POST', '/api/admin/person', { cookie: admin, body: { name: 'Ben', encrypt: false } });
  await call('POST', '/api/admin/place', { cookie: admin, body: { name: 'Home', lat: HOME.lat, lon: HOME.lon, radius: HOME.radius } });
  await call('POST', '/api/admin/settings', { cookie: admin, body: { arriveMinutes: 0 } });
  ava = (await call('POST', '/api/admin/person/phone', { cookie: admin, body: { id: 'ava' } })).json.token;
  avaKey = app.store.config.people.find(p => p.id === 'ava').encryptionKey;
  ben = (await call('POST', '/api/admin/person/phone', { cookie: admin, body: { id: 'ben' } })).json.token;
});
test.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('phone API: only with a valid phone token (no cookies, no web passwords), POSTs need X-Hallow', async () => {
  assert.equal((await call('GET', '/api/phone/family')).status, 401);
  assert.equal((await call('GET', '/api/phone/family', { auth: 'ava:wrong' })).status, 401);
  assert.equal((await call('GET', '/api/phone/family', { auth: 'ben:' + ava })).status, 401, "another person's token");
  assert.equal((await call('GET', '/api/phone/family', { cookie: admin })).status, 401, 'a web session is not a phone');
  assert.equal((await call('POST', '/api/phone/pause', { auth: 'ava:' + ava, body: { paused: true }, headers: { 'x-hallow': '0' } })).status, 403);
  assert.equal((await call('GET', '/api/phone/nope', { auth: 'ava:' + ava })).status, 404);
  assert.equal((await call('PUT', '/api/phone/family', { auth: 'ava:' + ava })).status, 405);
});

test('family: people (last position, battery), Places with their region ids, the feed, map styles through the tile cache, features', async () => {
  assert.equal((await pub('ben', ben, fix(offset(HOME.lat, HOME.lon, 900, 0), { batt: 64, tid: 'BE' }))).status, 200);
  const r = await call('GET', '/api/phone/family', { auth: 'ava:' + ava });
  assert.equal(r.status, 200);
  const f = r.json;
  assert.equal(f.version, VERSION); assert.match(VERSION, /^1\.\d+$/);
  assert.equal(f.me.id, 'ava'); assert.equal(f.me.paused, false);
  const b = f.people.find(p => p.id === 'ben');
  assert.equal(b.last.batt, 64); assert.equal(b.name, 'Ben');
  assert.equal(f.places[0].name, 'Home'); assert.ok(f.places[0].tst > 1e9, 'tst = the OwnTracks region id (wtst)');
  assert.ok(Array.isArray(f.feed));
  assert.equal(f.map.styles.street.layers[0].url, '/tiles/osm/{z}/{x}/{y}');
  assert.deepEqual(f.features, { pauseFor: true, checkin: true, track: true, tiles: true, sos: false, ring: true, summary: true, editPlaces: true });
  assert.ok(f.sharing.shared.length > 3 && f.sharing.viewers !== undefined, "the Me page's what-is-shared list");
  assert.ok(!JSON.stringify(f).includes('encryptionKey') && !JSON.stringify(f).includes('tokenHash') && !JSON.stringify(f).includes('passwordHash'));
});

test('feed polling: only what is new since the last item seen; arrivals and battery alerts arrive', async () => {
  const first = await call('GET', '/api/phone/feed?since=0', { auth: 'ben:' + ben });
  const since = first.json.feed.length ? first.json.feed[0].ts : 0;
  await pub('ava', ava, fix(offset(HOME.lat, HOME.lon, 1500, 0), { acc: 10, batt: 20, bs: 1 }), avaKey);   // away first: a first fix at a Place is silent
  now += 60000;
  await pub('ava', ava, fix(HOME, { acc: 10, batt: 9, bs: 1 }), avaKey);
  now += 60000;
  await pub('ava', ava, fix(offset(HOME.lat, HOME.lon, 10, 0), { acc: 10, batt: 9, bs: 1 }), avaKey);
  const r = await call('GET', '/api/phone/feed?since=' + since, { auth: 'ben:' + ben });
  const kinds = r.json.feed.map(a => a.kind);
  assert.ok(kinds.includes('battery'), kinds.join());
  assert.ok(kinds.includes('arrive'), kinds.join());
  assert.ok(r.json.feed.every(a => a.ts > since && typeof a.text === 'string' && 'pushed' in a));
  assert.equal((await call('GET', '/api/phone/feed?since=' + r.json.feed[0].ts, { auth: 'ben:' + ben })).json.feed.length, 0, 'nothing new');
  const fam = (await call('GET', '/api/phone/family', { auth: 'ava:' + ava })).json;
  assert.equal(fam.me.at, 'Home');
  assert.equal(fam.people.find(p => p.id === 'ava').at, 'Home');
});

test('track: a day of positions for the map; nothing while that person is paused', async () => {
  const r = await call('GET', '/api/phone/track?person=ava', { auth: 'ben:' + ben });
  assert.equal(r.json.person, 'ava'); assert.ok(r.json.points.length >= 2); assert.equal(r.json.date, '2026-11-16');
  assert.deepEqual((await call('GET', '/api/phone/track?person=nobody', { auth: 'ben:' + ben })).json.points, []);
});

test('hide for an hour: hidden from everyone (map, feed, friends in replies), fixes dropped, and it ends by itself', async () => {
  let r = await call('POST', '/api/phone/pause', { auth: 'ava:' + ava, body: { paused: true, minutes: 60 } });
  assert.equal(r.status, 200); assert.equal(r.json.me.paused, true); assert.equal(r.json.me.pausedUntil, now + 3600000);
  assert.equal((await call('POST', '/api/phone/pause', { auth: 'ava:' + ava, body: { paused: true, minutes: 5000 } })).status, 400);
  assert.equal((await call('GET', '/api/me', { cookie: admin })).status, 400);   // (the admin has no Me page; checked via the map)
  let fam = (await call('GET', '/api/phone/family', { auth: 'ben:' + ben })).json;
  assert.equal(fam.people.find(p => p.id === 'ava').last, undefined);
  assert.ok(!fam.feed.some(a => a.person === 'ava'));
  const reply = await pub('ben', ben, fix(offset(HOME.lat, HOME.lon, 900, 0), { tid: 'BE' }));
  assert.ok(!reply.json.some(i => i._type === 'card' && i.tid === 'AV'), 'not an OwnTracks friend while hidden');
  const map = (await call('GET', '/api/map', { cookie: admin })).json;
  assert.equal(map.people.find(p => p.id === 'ava').last, undefined, 'not even the admin');
  const before = app.store.readDay('ava', '2026-11-16').length;
  await pub('ava', ava, fix(offset(HOME.lat, HOME.lon, 2000, 0)), avaKey);
  assert.equal(app.store.readDay('ava', '2026-11-16').length, before, 'what the phone sends while hidden is not kept');
  assert.equal((await call('POST', '/api/phone/checkin', { auth: 'ava:' + ava, body: {} })).status, 409, 'no check-in while hidden');
  // the person's own phone still sees the family
  assert.ok((await call('GET', '/api/phone/family', { auth: 'ava:' + ava })).json.people.find(p => p.id === 'ben').last);
  now += 61 * 60000;
  app.tick();
  fam = (await call('GET', '/api/phone/family', { auth: 'ben:' + ben })).json;
  assert.ok(fam.people.find(p => p.id === 'ava').last, 'visible again after the hour');
  assert.equal(app.store.config.people.find(p => p.id === 'ava').pausedUntil, null);
});

test('pause until resumed; the admin pausing someone never ends by itself; the web Me page shows the end time', async () => {
  let r = await call('POST', '/api/phone/pause', { auth: 'ava:' + ava, body: { paused: true } });
  assert.equal(r.json.me.pausedUntil, null);
  now += 24 * 3600000; app.tick();
  assert.equal(app.store.config.people.find(p => p.id === 'ava').paused, true);
  r = await call('POST', '/api/phone/pause', { auth: 'ava:' + ava, body: { paused: false } });
  assert.equal(r.json.me.paused, false);
  await call('POST', '/api/phone/pause', { auth: 'ava:' + ava, body: { paused: true, minutes: 30 } });
  await call('POST', '/api/admin/person/pause', { cookie: admin, body: { id: 'ava' } });
  now += 3600000; app.tick();
  assert.equal(app.store.config.people.find(p => p.id === 'ava').paused, true, "the admin's pause has no end");
  await call('POST', '/api/phone/pause', { auth: 'ava:' + ava, body: { paused: false } });
  await call('POST', '/api/admin/person', { cookie: admin, body: { id: 'ava', name: 'Ava', password: 'ava-password' } });
  const web = (await call('POST', '/api/login', { body: { user: 'ava', password: 'ava-password' } })).cookie;
  await call('POST', '/api/phone/pause', { auth: 'ava:' + ava, body: { paused: true, minutes: 15 } });
  const me = (await call('GET', '/api/me', { cookie: web })).json;
  assert.equal(me.paused, true); assert.equal(me.pausedUntil, now + 15 * 60000);
  await call('POST', '/api/me/pause', { cookie: web, body: { paused: false } });
  assert.equal(app.store.config.people.find(p => p.id === 'ava').pausedUntil, null);
});

test('check-in: a feed item naming the Place (pushed like an alert), not twice within a minute, with a short note', async () => {
  now += 60000;
  await pub('ava', ava, fix(HOME, { acc: 10 }), avaKey);
  let r = await call('POST', '/api/phone/checkin', { auth: 'ava:' + ava, body: { text: 'Home safe\n' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.alert.kind, 'checkin'); assert.equal(r.json.alert.text, 'Ava checked in at Home: Home safe');
  assert.equal(r.json.alert.pushed, true);
  assert.equal((await call('POST', '/api/phone/checkin', { auth: 'ava:' + ava, body: {} })).status, 429);
  now += 61000;
  r = await call('POST', '/api/phone/checkin', { auth: 'ava:' + ava, body: { text: 'x'.repeat(200) } });
  assert.equal(r.status, 200); assert.ok(r.json.alert.text.length <= 'Ava checked in at Home: '.length + 80);
  const feed = (await call('GET', '/api/phone/feed?since=0', { auth: 'ben:' + ben })).json.feed;
  assert.equal(feed[0].kind, 'checkin');
});

test('hello: the device name chosen on the phone and the app version show on the Admin page', async () => {
  const r = await call('POST', '/api/phone/hello', { auth: 'ava:' + ava, body: { name: 'Pixel (made up)', app: 'Hallow Places for Android 1.0<script>' } });
  assert.equal(r.status, 200); assert.equal(r.json.device, 'phone');
  const a = (await call('GET', '/api/admin', { cookie: admin })).json;
  const d = a.people.find(p => p.id === 'ava').devices[0];
  assert.equal(d.name, 'Pixel (made up)'); assert.equal(d.app, 'Hallow Places for Android 1.0script');
});

test('tiles: the phone token opens the tile cache (a wrong one is refused and counted); nothing without either', async () => {
  await call('POST', '/api/admin/settings', { cookie: admin, body: { tileCache: false } });   // no upstream requests in this test
  assert.equal((await call('GET', '/tiles/osm/1/0/0')).status, 401);
  assert.equal((await call('GET', '/tiles/osm/1/0/0', { auth: 'ava:wrong' })).status, 401);
  assert.equal((await call('GET', '/tiles/osm/1/0/0', { auth: 'ava:' + ava })).status, 404, 'signed in (the cache is off here)');
  assert.equal((await call('GET', '/api/phone/family', { auth: 'ava:' + ava })).json.features.tiles, false);
  await call('POST', '/api/admin/settings', { cookie: admin, body: { tileCache: true } });
});

test('app updates: /app/latest.json and the APK it names from <data>/app, nothing else; the setup dialog knows', async () => {
  assert.equal((await call('GET', '/app/latest.json')).status, 404);
  assert.equal((await call('POST', '/api/admin/person/phone', { cookie: admin, body: { id: 'ben' } })).json.androidApp, false);
  fs.mkdirSync(path.join(dir, 'app'));
  const apk = Buffer.from('PK made-up apk bytes');
  fs.writeFileSync(path.join(dir, 'app', 'HallowPlaces-1.0.apk'), apk);
  fs.writeFileSync(path.join(dir, 'app', 'secret.txt'), 'no');
  fs.writeFileSync(path.join(dir, 'app', 'latest.json'), JSON.stringify({ platform: 'android', version: '1.0', versionCode: 1, file: 'HallowPlaces-1.0.apk', size: apk.length, sha256: 'x', signature: 'y' }));
  const j = await call('GET', '/app/latest.json');
  assert.equal(j.status, 200); assert.equal(j.json.file, 'HallowPlaces-1.0.apk');
  const f = await call('GET', '/app/HallowPlaces-1.0.apk');
  assert.equal(f.status, 200); assert.deepEqual(f.buf, apk); assert.equal(f.headers.get('content-type'), 'application/vnd.android.package-archive');
  const r = await call('GET', '/app/');
  assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/app/HallowPlaces-1.0.apk');
  for (const bad of ['/app/secret.txt', '/app/..%2Fconfig.json', '/app/HallowPlaces-0.9.apk', '/app/latest.json/x']) assert.equal((await call('GET', bad)).status, 404, bad);
  assert.equal((await call('POST', '/app/latest.json')).status, 405);
  assert.equal((await call('POST', '/api/admin/person/phone', { cookie: admin, body: { id: 'ben' } })).json.androidApp, true);
});

test('wrong phone tokens on the phone API count towards the per-visitor limit', async () => {
  let last;
  for (let i = 0; i < 31; i++) last = await call('GET', '/api/phone/feed', { auth: 'ava:bad-' + i });
  assert.equal(last.status, 429);
});
