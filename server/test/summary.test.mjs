// 1.4: the weekly family summary (lib/summary.js) - time at Places, distance, alerts and low batteries from the history
// the server already keeps; paused times shown as paused, never guessed; the retention respected; the schedule; and the
// web and phone API. Made-up people and made-up positions in the open Atlantic only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { duration, personWeek, familyWeek, viewSummary, summaryDue, clipPauses, personLines } from '../lib/summary.js';
import { distance } from '../lib/geo.js';
import { createServer } from '../server.js';
import { HOME, SCHOOL, rng, stay, travel, offset } from './helpers.mjs';

const PLACES = [{ id: 'pl-home', ...HOME }, { id: 'pl-school', ...SCHOOL }];
const SUN = Date.UTC(2026, 10, 22, 18, 0);   // a Sunday, 18:00 UTC
const H = (day, h) => Math.round((SUN - (7 - day) * 86400000 - 18 * 3600000) / 1000 + h * 3600);   // day 1..7 of the week, hour h -> tst
const asFix = m => ({ tst: m.tst, lat: m.lat, lon: m.lon, acc: m.acc, batt: m.batt, bs: m.bs, vel: m.vel });
// a made-up weekday: Home 00:00-08:00, to School, School 08:20-14:20, back home 14:40-20:00
function weekday(day, seed, batt) {
  const r = rng(seed);
  return [
    ...stay(r, H(day, 0), H(day, 8), 600, HOME, { sd: 12, acc: [8, 30], batt }),
    ...travel(r, H(day, 8), H(day, 8 + 1 / 3), 60, HOME, SCHOOL, { batt }),
    ...stay(r, H(day, 8 + 1 / 3), H(day, 14 + 1 / 3), 600, SCHOOL, { sd: 15, acc: [8, 30], batt }),
    ...travel(r, H(day, 14 + 1 / 3), H(day, 14 + 2 / 3), 60, SCHOOL, HOME, { batt }),
    ...stay(r, H(day, 14 + 2 / 3), H(day, 20), 600, HOME, { sd: 12, acc: [8, 30], batt }),
  ].map(asFix);
}
const leg = distance(HOME.lat, HOME.lon, SCHOOL.lat, SCHOOL.lon);

test('durations read like people talk', () => {
  assert.deepEqual([0, 45, 60, 200, 1440, 1500, 3000].map(duration), ['0 min', '45 min', '1 h', '3 h 20 min', '1 d', '1 d 1 h', '2 d 2 h']);
});

test('one day: time at Home and School between fixes there, the drive both ways, GPS jitter adds no distance', () => {
  const w = personWeek({ fixes: weekday(3, 11), places: PLACES, from: SUN - 7 * 86400000, to: SUN });
  const home = w.places.find(p => p.id === 'pl-home'), school = w.places.find(p => p.id === 'pl-school');
  assert.ok(Math.abs(home.minutes - (8 * 60 + 5 * 60 + 20)) <= 25, `home ${home.minutes}`);
  assert.ok(Math.abs(school.minutes - 6 * 60) <= 25, `school ${school.minutes}`);
  assert.deepEqual([home.visits, school.visits], [2, 1]);
  assert.ok(Math.abs(w.distanceKm * 1000 - 2 * leg) < 0.15 * 2 * leg, `${w.distanceKm} km vs ${2 * leg / 1000}`);
  assert.equal(w.places[0].id, 'pl-home', 'the longest first');
});

test('paused times are not counted - not at a Place, not as distance - and a long silence counts for no Place', () => {
  const fixes = weekday(3, 12);
  // a pause from 10:00 to 12:00 (nothing was kept then: the server drops what a paused phone sends)
  const pa = { from: H(3, 10) * 1000, to: H(3, 12) * 1000 };
  const kept = fixes.filter(f => f.tst * 1000 < pa.from || f.tst * 1000 > pa.to);
  const w = personWeek({ fixes: kept, pauses: [pa], places: PLACES, from: SUN - 7 * 86400000, to: SUN });
  assert.ok(Math.abs(w.places.find(p => p.id === 'pl-school').minutes - 4 * 60) <= 25);
  // the pause spans from Home to School (07:00 - 09:00): neither the time nor the drive is guessed
  const pb = { from: H(3, 7) * 1000, to: H(3, 9) * 1000 };
  const w2 = personWeek({ fixes: fixes.filter(f => f.tst * 1000 < pb.from || f.tst * 1000 > pb.to), pauses: [pb], places: PLACES, from: SUN - 7 * 86400000, to: SUN });
  assert.ok(Math.abs(w2.distanceKm * 1000 - leg) < 0.15 * leg, 'only the drive home counts');
  // a phone that was off from 01:00 to 07:00 at home: those hours are unknown
  const w3 = personWeek({ fixes: fixes.filter(f => f.tst < H(3, 1) || f.tst > H(3, 7)), places: PLACES, from: SUN - 7 * 86400000, to: SUN });
  assert.ok(w3.places.find(p => p.id === 'pl-home').minutes < 8 * 60, 'no hours made up');
  // wide fixes (a cell tower 2.6 km off) don't move anyone
  const far = offset(HOME.lat, HOME.lon, 2600, 0);
  const w4 = personWeek({ fixes: [...weekday(4, 13), { tst: H(4, 3), lat: far.lat, lon: far.lon, acc: 1500 }], places: PLACES, from: SUN - 7 * 86400000, to: SUN });
  assert.ok(w4.distanceKm * 1000 < 2.3 * leg);
});

test('battery-low times: under the line while not charging, again only after charging or 5 points above', () => {
  const t = H(5, 0);
  const b = (i, batt, bs = 1) => ({ tst: t + i * 600, lat: HOME.lat, lon: HOME.lon, acc: 10, batt, bs });
  const w = personWeek({ fixes: [b(0, 30), b(1, 14), b(2, 12), b(3, 16), b(4, 13), b(5, 13, 2), b(6, 40), b(7, 9), b(8, 11, 3)], places: PLACES, from: SUN - 7 * 86400000, to: SUN, batteryLine: 15 });
  assert.equal(w.batteryLow, 2);
  assert.equal(personWeek({ fixes: [b(0, 19), b(1, 18)], places: PLACES, from: 0, to: SUN, batteryLine: 20 }).batteryLow, 1, "the family's own battery line");
});

test('alerts: the rule alerts sent in the week, not arrivals nobody asked for, check-ins or rings', () => {
  const ev = [{ ts: SUN - 3600000, person: 'ava', kind: 'battery' }, { ts: SUN - 2 * 86400000, person: 'ava', kind: 'arrive' }, { ts: SUN - 8 * 86400000, person: 'ava', kind: 'leave' }, { ts: SUN - 1000, person: 'ava', kind: 'checkin' }];
  assert.equal(personWeek({ fixes: [], events: ev, places: PLACES, from: SUN - 7 * 86400000, to: SUN }).alerts, 2);
});

test('the family: paused now = "paused" and nothing else; nothing shared = said so; lines for the page and the app', () => {
  const days = {};
  for (let d = 1; d <= 5; d++) for (const f of weekday(d, 20 + d, () => 70)) { const k = new Date(f.tst * 1000).toISOString().slice(0, 10); (days['ava:' + k] ||= []).push(f); (days['ben:' + k] ||= []).push({ ...f, tst: f.tst + 30 }); }
  const people = [{ id: 'ava', name: 'Ava', tid: 'AV', color: '#7A5CC0' }, { id: 'ben', name: 'Ben', tid: 'BE', color: '#2E9E6A', paused: true, pausedAt: SUN - 86400000 }, { id: 'cal', name: 'Cal', tid: 'CA', color: '#2F7FD8' }];
  const pauses = { ava: [{ from: H(2, 10), to: null }].map(x => ({ from: x.from * 1000, to: H(2, 12) * 1000 })) };
  const sum = familyWeek({ people, places: PLACES, settings: { timeZone: 'UTC', retentionDays: 30, maxAccuracy: 100 }, readDay: (id, d) => days[id + ':' + d] || [], pauses, rules: [{ type: 'battery', below: 15 }], events: [{ ts: SUN - 1000, person: 'ava', kind: 'battery' }], now: SUN });
  assert.equal(sum.format, 1); assert.equal(sum.id, 'wk-2026-11-22'); assert.equal(sum.to - sum.from, 7 * 86400000);
  const [a, b, c] = sum.people;
  assert.equal(a.status, 'shared');
  assert.ok(a.distanceKm > 20 && a.distanceKm < 30, `${a.distanceKm} km`);
  assert.deepEqual(a.paused, [{ from: H(2, 10) * 1000, to: H(2, 12) * 1000 }]); assert.equal(a.pausedMinutes, 120);
  assert.equal(a.lines.length, 4);
  assert.match(a.lines[0], /^Home \d d \d+ h, School \d d \d+ h$/);
  assert.equal(a.lines[2], '1 alert, 0 low-battery times');
  assert.equal(a.lines[3], 'Paused 2 h (Tue 10:00 - Tue 12:00)');
  assert.deepEqual([b.status, b.places, b.distanceKm, b.paused, b.lines], ['paused', [], 0, [], ['Sharing paused - nothing to show']], 'Ben paused now: not even when');
  assert.deepEqual([c.status, c.lines], ['none', ['Nothing shared this week']]);
  assert.match(sum.headline, /^Your family's week: 1 sharing, \d+(\.\d)? km travelled, 1 alert$/);
  // Ava pauses after it was made: viewers now get "paused" for her too
  const v = viewSummary(sum, [{ ...people[0], paused: true }, people[1], people[2]], 'UTC');
  assert.deepEqual([v.people[0].status, v.people[0].places, v.people[0].lines], ['paused', [], ['Sharing paused - nothing to show']]);
  assert.equal(viewSummary(sum, [people[0]], 'UTC').people.length, 1, 'someone removed is gone');
  assert.deepEqual(clipPauses([{ from: 5, to: 20 }, { from: 15, to: 30 }, { from: 40, to: null }], 10, 50), [{ from: 10, to: 30 }, { from: 40, to: 50 }]);
  assert.deepEqual(personLines({ status: 'shared', places: [], distanceKm: 0, alerts: 0, batteryLow: 1, paused: [] }), ['No time at saved Places', '0 km travelled', '0 alerts, 1 low-battery time']);
});

test('history kept 3 days: the summary covers only those and says so', () => {
  const sum = familyWeek({ people: [], places: [], settings: { timeZone: 'UTC', retentionDays: 3 }, readDay: () => [], now: SUN });
  assert.deepEqual([sum.days, sum.limited], [3, true]);
  assert.equal(familyWeek({ people: [], places: [], settings: { retentionDays: 30 }, readDay: () => [], now: SUN }).limited, false);
});

test('the schedule: Sunday 18:00 by default, once; another day and time; off', () => {
  const s = { timeZone: 'UTC' };
  assert.equal(summaryDue(s, null, SUN - 60000), null, '17:59');
  assert.equal(summaryDue(s, null, SUN), '2026-11-22');
  assert.equal(summaryDue(s, '2026-11-22', SUN + 3600000), null, 'once');
  assert.equal(summaryDue(s, '2026-11-15', SUN + 5 * 3600000), '2026-11-22', 'the server was off at 18:00: still that evening');
  assert.equal(summaryDue({ ...s, summaryDay: 1, summaryTime: '07:30' }, null, SUN + 13.5 * 3600000), '2026-11-23');
  assert.equal(summaryDue({ ...s, summaryDay: -1 }, null, SUN), null);
  assert.equal(summaryDue({ timeZone: 'America/New_York' }, null, SUN), null, 'it is 13:00 there');
});

test('over HTTP: made on time, the family sees it (web and phone), paused people protected, deleted history gone, retention', async () => {
  let now = SUN - 120000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-summary-'));
  const app = createServer({ dataDir: dir, adminPassword: 'admin-password-123', log: false, now: () => now, tickMs: 3600000 });
  const base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
  const call = async (method, p, { body, cookie, auth } = {}) => {
    const h = { 'X-Hallow': '1', 'Content-Type': 'application/json' };
    if (cookie) h.Cookie = cookie;
    if (auth) h.Authorization = 'Basic ' + Buffer.from(auth).toString('base64');
    const r = await fetch(base + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null), cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  try {
    const admin = (await call('POST', '/api/login', { body: { user: 'admin', password: 'admin-password-123' } })).cookie;
    for (const n of ['Ava', 'Ben']) await call('POST', '/api/admin/person', { cookie: admin, body: { name: n, password: 'made-up-pass-1' } });
    await call('POST', '/api/admin/place', { cookie: admin, body: { name: 'Home', lat: HOME.lat, lon: HOME.lon, radius: HOME.radius } });
    const tok = (await call('POST', '/api/admin/person/phone', { cookie: admin, body: { id: 'ben' } })).json.token;
    const ava = (await call('POST', '/api/login', { body: { user: 'ava', password: 'made-up-pass-1' } })).cookie;
    for (const f of weekday(4, 31)) app.store.appendFix('ava', new Date(f.tst * 1000).toISOString().slice(0, 10), f);
    assert.equal((await call('POST', '/api/admin/settings', { cookie: admin, body: { summaryDay: 9 } })).status, 400);
    assert.equal((await call('POST', '/api/admin/settings', { cookie: admin, body: { summaryTime: '6pm' } })).status, 400);
    app.tick();
    assert.equal((await call('GET', '/api/summary', { cookie: ava })).json.summary, null, 'not yet at 17:58');
    assert.deepEqual((await call('GET', '/api/summary', { cookie: ava })).json.schedule, { day: 0, time: '18:00' });
    now = SUN + 60000; app.tick();
    const web = (await call('GET', '/api/summary', { cookie: ava })).json.summary;
    assert.equal(web.id, 'wk-2026-11-22');
    assert.equal(web.people.find(p => p.id === 'ava').status, 'shared');
    assert.ok(web.people.find(p => p.id === 'ava').places[0].minutes > 600);
    assert.equal((await call('GET', '/api/map', { cookie: ava })).json.summary.id, web.id, 'the map knows there is one');
    // the phone: the family and feed checks name it (so the app can notify once); the summary itself on its own path
    const fam = (await call('GET', '/api/phone/family', { auth: 'ben:' + tok })).json;
    assert.deepEqual(Object.keys(fam.summary).sort(), ['generated', 'headline', 'id']);
    assert.equal((await call('GET', '/api/phone/feed?since=0', { auth: 'ben:' + tok })).json.summary.id, web.id);
    assert.deepEqual((await call('GET', '/api/phone/summary', { auth: 'ben:' + tok })).json.summary, web);
    assert.equal((await call('GET', '/api/phone/summary')).status, 401);
    // made once a week only
    now += 3600000; app.tick();
    assert.equal(app.store.state.summary.generated, SUN + 60000);
    // Ava pauses: her week is hidden at once, and the pause is noted for next week's summary
    await call('POST', '/api/me/pause', { cookie: ava, body: { paused: true } });
    assert.equal((await call('GET', '/api/phone/summary', { auth: 'ben:' + tok })).json.summary.people.find(p => p.id === 'ava').status, 'paused');
    assert.equal(app.store.state.pauses.ava.length, 1);
    now += 3600000;
    await call('POST', '/api/me/pause', { cookie: ava, body: { paused: false } });
    assert.deepEqual(app.store.state.pauses.ava, [{ from: SUN + 60000 + 3600000, to: SUN + 60000 + 2 * 3600000 }]);
    const again = (await call('POST', '/api/admin/summary', { cookie: admin })).json.summary;
    assert.equal(again.people.find(p => p.id === 'ava').pausedMinutes, 60);
    // the admin's "make it now" and a member can't
    assert.equal((await call('POST', '/api/admin/summary', { cookie: ava })).status, 403);
    // "delete my history": her part of the summary goes with it, and her pauses
    await call('POST', '/api/me/delete-history', { cookie: ava });
    assert.ok(!app.store.state.summary.people.some(p => p.id === 'ava'));
    assert.equal(app.store.state.pauses.ava, undefined);
    // retention: a summary older than the history kept is deleted with the hourly sweep
    await call('POST', '/api/admin/settings', { cookie: admin, body: { retentionDays: 2 } });
    now += 3 * 86400000; app.sweep();
    assert.equal(app.store.state.summary, null);
    assert.equal((await call('GET', '/api/summary', { cookie: ava })).json.summary, null);
    // off: never made
    await call('POST', '/api/admin/settings', { cookie: admin, body: { summaryDay: -1 } });
    now = SUN + 7 * 86400000 + 60000; app.tick();
    assert.equal(app.store.state.summary, null);
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
