// 1.5: the family edits shared Places from Hallow Places for Android - POST /api/phone/place and /api/phone/place/delete with
// the phone token, the admin's checks, the admin's switch (on by default), a feed line and the log, the phones' new region list
// (setWaypoints) - over real HTTP on 127.0.0.1 with a test clock, a temp data folder and made-up people and places.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.js';
import { HOME, SCHOOL, PARK, offset } from './helpers.mjs';

let now = Date.UTC(2026, 10, 16, 9, 0);
let app, base, dir, admin, ava, ben, logs = [];

async function call(method, p, { body, cookie, auth, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (method === 'POST' && p.startsWith('/api/') && !('x-hallow' in headers)) h['X-Hallow'] = '1';
  if (cookie) h.Cookie = cookie;
  if (auth) h.Authorization = 'Basic ' + Buffer.from(auth).toString('base64');
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { }
  const set = r.headers.get('set-cookie');
  return { status: r.status, json, cookie: set ? set.split(';')[0] : null };
}
const asAva = (p, body) => call('POST', p, { auth: 'ava:' + ava, body });
const family = async (who = 'ava', tok = ava) => (await call('GET', '/api/phone/family', { auth: `${who}:${tok}` })).json;

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-places-'));
  console.log = (...a) => logs.push(a.join(' '));   // the server's log, kept for the checks (this test file runs in its own process)
  app = createServer({ dataDir: dir, adminPassword: 'admin-password-123', log: true, now: () => now, tickMs: 3600000 });
  base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
  admin = (await call('POST', '/api/login', { body: { user: 'admin', password: 'admin-password-123' } })).cookie;
  await call('POST', '/api/admin/person', { cookie: admin, body: { name: 'Ava' } });
  await call('POST', '/api/admin/person', { cookie: admin, body: { name: 'Ben', encrypt: false } });
  await call('POST', '/api/admin/place', { cookie: admin, body: HOME });
  ava = (await call('POST', '/api/admin/person/phone', { cookie: admin, body: { id: 'ava' } })).json.token;
  ben = (await call('POST', '/api/admin/person/phone', { cookie: admin, body: { id: 'ben' } })).json.token;
});
test.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('on by default: the family check says editPlaces, the admin page has the setting', async () => {
  assert.equal((await family()).features.editPlaces, true);
  const a = await call('GET', '/api/admin', { cookie: admin });
  assert.equal(a.json.settings.familyEditPlaces, true);
});

test('add a Place from the app: checked like the admin page, a new id and region id, a feed line and the log', async () => {
  const r = await asAva('/api/phone/place', { name: '  School ', lat: SCHOOL.lat, lon: SCHOOL.lon, radius: SCHOOL.radius });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const pl = r.json.place;
  assert.match(pl.id, /^pl-[a-z0-9]+$/); assert.equal(pl.name, 'School'); assert.equal(pl.radius, 150); assert.ok(pl.tst > 1e9);
  assert.ok(r.json.places.some(x => x.id === pl.id && x.tst === pl.tst), 'the whole new list comes back');
  const f = await family('ben', ben);
  assert.ok(f.places.some(x => x.name === 'School'), 'the rest of the family sees it');
  assert.ok(f.feed.some(a => a.kind === 'place' && a.text === 'Ava added the Place School' && a.pushed === false && a.place === pl.id));
  assert.ok(logs.some(l => l.includes('ava added the Place School in the app')), logs.join('\n'));
  // the phones' regions: the next /pub reply carries setWaypoints with both Places
  const pub = await call('POST', '/pub', { auth: 'ben:' + ben, body: { _type: 'location', lat: HOME.lat, lon: HOME.lon, tst: Math.floor(now / 1000), acc: 10, tid: 'BE' } });
  assert.equal(pub.status, 200);
  const wp = pub.json.find(x => x._type === 'cmd' && x.action === 'setWaypoints');
  assert.deepEqual(wp.waypoints.waypoints.map(w => w.desc).sort(), ['Home', 'School']);
});

test('the checks: name, where, radius 25-5000 m, no second Place with the same name, a Place that is gone', async () => {
  const bad = [
    [{ name: '', lat: 12.3, lon: -32.1, radius: 100 }, 'a name, please'],
    [{ name: 'X', lat: 95, lon: -32.1, radius: 100 }, 'latitude / longitude'],
    [{ name: 'X', lat: 12.3, lon: 'east', radius: 100 }, 'latitude / longitude'],
    [{ name: 'X', lat: 12.3, lon: -32.1, radius: 24 }, 'radius: 25-5000 m'],
    [{ name: 'X', lat: 12.3, lon: -32.1, radius: 5001 }, 'radius: 25-5000 m'],
    [{ name: 'home', lat: 12.3, lon: -32.1, radius: 100 }, 'there is already a Place called home'],
  ];
  for (const [body, msg] of bad) { const r = await asAva('/api/phone/place', body); assert.equal(r.status, 400, msg); assert.equal(r.json.error, msg); }
  const gone = await asAva('/api/phone/place', { id: 'pl-nope', name: 'X', lat: 12.3, lon: -32.1, radius: 100 });
  assert.equal(gone.status, 404); assert.equal(gone.json.error, 'no such Place');
  assert.equal((await asAva('/api/phone/place/delete', { id: 'pl-nope' })).status, 404);
  assert.equal((await call('POST', '/api/phone/place', { auth: 'ava:' + ava, body: { name: 'X', lat: 1, lon: 1, radius: 100 }, headers: { 'x-hallow': '0' } })).status, 403, 'X-Hallow like every phone POST');
  assert.equal((await call('POST', '/api/phone/place', { auth: 'ava:wrong', body: { name: 'X', lat: 1, lon: 1, radius: 100 } })).status, 401);
  assert.equal((await family()).places.length, 2, 'nothing was added');
});

test('change a Place: moved (its arrive / leave state starts fresh), renamed (feed says so), the same name kept is fine', async () => {
  const school = (await family()).places.find(x => x.name === 'School');
  app.store.state.geo.ava = { [school.id]: { status: 'inside' } };
  const p2 = offset(SCHOOL.lat, SCHOOL.lon, 300, 0);
  const r = await call('POST', '/api/phone/place', { auth: 'ben:' + ben, body: { id: school.id, name: 'School', lat: p2.lat, lon: p2.lon, radius: 400 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.place.id, school.id); assert.equal(r.json.place.tst, school.tst, 'the same region id'); assert.equal(r.json.place.radius, 400);
  assert.equal(app.store.state.geo.ava[school.id], undefined, 'moved: starts fresh, silently');
  assert.ok((await family()).feed.some(a => a.text === 'Ben changed the Place School'));
  const r2 = await call('POST', '/api/phone/place', { auth: 'ben:' + ben, body: { id: school.id, name: 'High school', lat: p2.lat, lon: p2.lon, radius: 400 } });
  assert.equal(r2.status, 200);
  assert.ok((await family()).feed.some(a => a.text === 'Ben renamed the Place School to High school'));
});

test('remove a Place: its rules go too, a feed line; the admin page still edits the same way', async () => {
  const park = (await asAva('/api/phone/place', { name: 'Park', lat: PARK.lat, lon: PARK.lon, radius: PARK.radius })).json.place;
  await call('POST', '/api/admin/rule', { cookie: admin, body: { type: 'arrive', person: 'ben', place: park.id } });
  assert.ok(app.store.config.rules.some(r => r.place === park.id));
  const d = await asAva('/api/phone/place/delete', { id: park.id });
  assert.equal(d.status, 200); assert.ok(!d.json.places.some(x => x.id === park.id));
  assert.ok(!app.store.config.rules.some(r => r.place === park.id), 'the rules about it are gone');
  assert.ok((await family()).feed.some(a => a.kind === 'place' && a.text === 'Ava removed the Place Park'));
  assert.ok(logs.some(l => l.includes('ava removed the Place Park in the app')));
  const ad = await call('POST', '/api/admin/place', { cookie: admin, body: { name: 'Shop', lat: 12.34, lon: -32.09, radius: 25 } });
  assert.equal(ad.status, 200);
  assert.equal((await call('POST', '/api/admin/place', { cookie: admin, body: { name: 'Shop', lat: 12.34, lon: -32.09, radius: 20 } })).json.error, 'radius: 25-5000 m');
  assert.equal((await call('POST', '/api/admin/place/delete', { cookie: admin, body: { id: ad.json.id } })).status, 200);
});

test('the admin turns it off: refused with a clear reason, editPlaces false; on again works', async () => {
  assert.equal((await call('POST', '/api/admin/settings', { cookie: admin, body: { familyEditPlaces: false } })).status, 200);
  assert.equal((await family()).features.editPlaces, false);
  const r = await asAva('/api/phone/place', { name: 'Gym', lat: 12.35, lon: -32.09, radius: 100 });
  assert.equal(r.status, 403); assert.equal(r.json.error, 'Your admin has turned off editing Places from the app');
  const home = (await family()).places.find(x => x.name === 'Home');
  assert.equal((await asAva('/api/phone/place/delete', { id: home.id })).status, 403);
  // other settings saved later keep it off
  await call('POST', '/api/admin/settings', { cookie: admin, body: { retentionDays: 31 } });
  assert.equal((await family()).features.editPlaces, false);
  await call('POST', '/api/admin/settings', { cookie: admin, body: { familyEditPlaces: true } });
  assert.equal((await asAva('/api/phone/place', { name: 'Gym', lat: 12.35, lon: -32.09, radius: 100 })).status, 200);
});

test('at most 20 changes per person in 10 minutes, then 429 until it frees up', async () => {
  now += 3600000;
  const gym = (await family('ben', ben)).places.find(x => x.name === 'Gym');
  let last;
  for (let i = 0; i < 21; i++) last = await call('POST', '/api/phone/place', { auth: 'ben:' + ben, body: { id: gym.id, name: 'Gym', lat: 12.35, lon: -32.09, radius: 100 + i } });
  assert.equal(last.status, 429);
  assert.equal((await asAva('/api/phone/place', { id: gym.id, name: 'Gym', lat: 12.35, lon: -32.09, radius: 120 })).status, 200, 'per person');
  now += 600001;
  assert.equal((await call('POST', '/api/phone/place', { auth: 'ben:' + ben, body: { id: gym.id, name: 'Gym', lat: 12.35, lon: -32.09, radius: 130 } })).status, 200);
});
