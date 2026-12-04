// The family status card (1.3, public/status.js): one calm line from what the server already knows - never guessed.
// Made-up people and times only. Hallow Places for Android has the same rules (core/FamilyStatus.kt) and the same cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { familyStatus } from '../public/status.js';

const NOW = Date.UTC(2026, 10, 16, 11, 0);
const last = (minAgo, batt = 80, bs = 1) => ({ lat: 12.3, lon: -32.1, acc: 15, batt, bs, vel: 0, tst: Math.round((NOW - minAgo * 60000) / 1000) });
const P = (id, name, l, at = null, paused = false) => ({ id, name, tid: name.slice(0, 2).toUpperCase(), color: '#7A5CC0', paused, ...(l ? { last: l } : {}), ...(at ? { at } : {}) });

test('calm: everyone at a Place, or all at the same one, or simply no alerts', () => {
  const s = familyStatus({ now: NOW, people: [P('ava', 'Ava', last(2), 'Home'), P('ben', 'Ben', last(30), 'School')] });
  assert.deepEqual([s.tone, s.headline], ['ok', "Everyone's where they should be"]);
  assert.equal(s.detail, '2 sharing · 1 at Home · 1 at School');
  assert.equal(s.updated, last(2).tst * 1000);
  assert.equal(familyStatus({ now: NOW, people: [P('ava', 'Ava', last(2), 'Home'), P('ben', 'Ben', last(9), 'Home')] }).headline, "Everyone's at Home");
  assert.equal(familyStatus({ now: NOW, people: [P('ava', 'Ava', last(2), 'Home')] }).headline, 'Ava is at Home');
  assert.deepEqual(Object.values((({ tone, headline }) => ({ tone, headline }))(familyStatus({ now: NOW, people: [P('ava', 'Ava', last(2), 'Home'), P('mia', 'Mia', last(1))] }))), ['ok', 'All calm - no alerts']);
});

test('low battery now beats everything but your own pause; charging or old fixes don\'t count', () => {
  const people = [P('ava', 'Ava', last(2, 9), 'Home'), P('ben', 'Ben', last(3, 14))];
  const s = familyStatus({ now: NOW, people });
  assert.deepEqual([s.tone, s.headline], ['warn', "Ava's phone battery is at 9%"], 'the lowest first');
  assert.equal(familyStatus({ now: NOW, people: [P('ava', 'Ava', last(2, 9, 2), 'Home')] }).tone, 'ok', 'charging');
  assert.equal(familyStatus({ now: NOW, people: [P('ava', 'Ava', last(2, 16), 'Home')] }).tone, 'ok', 'above 15%');
  assert.equal(familyStatus({ now: NOW, people: [P('ava', 'Ava', last(8 * 60, 9))] }).headline, 'No update from Ava for 8 h', 'a flat phone that went quiet: the silence is the fact');
  const paused = familyStatus({ now: NOW, people, me: 'ava', mePaused: true });
  assert.deepEqual([paused.tone, paused.headline, paused.detail], ['paused', 'Sharing paused', 'Nobody sees you until you resume']);
});

test('the newest important alert of the last hour, unless it is over', () => {
  const people = [P('mia', 'Mia', last(1), 'Home'), P('leo', 'Leo', last(20))];
  const feed = [
    { ts: NOW - 5 * 60000, person: 'leo', kind: 'arrive', text: 'Leo arrived at Park' },
    { ts: NOW - 10 * 60000, person: 'mia', kind: 'notLeft', text: "Mia hasn't left Home by 07:30" },
    { ts: NOW - 50 * 60000, person: 'leo', kind: 'noUpdate', text: 'No update from Leo for 6 hours' },
    { ts: NOW - 3 * 3600000, person: 'mia', kind: 'notArrived', text: 'old' },
  ];
  assert.equal(familyStatus({ now: NOW, people, feed }).headline, "Mia hasn't left Home by 07:30", 'arrivals are not alerts; the newest important one');
  assert.equal(familyStatus({ now: NOW, people, feed: feed.slice(2) }).tone, 'ok', 'Leo sent an update after the no-update alert; older than an hour is history');
});

test('nobody yet, waiting, paused people; fresh updates pulse; avatars never invent a position', () => {
  assert.equal(familyStatus({ now: NOW, people: [] }).headline, 'Nobody is sharing yet');
  assert.equal(familyStatus({ now: NOW, people: [P('ava', 'Ava', null)] }).headline, "Waiting for the family's phones");
  assert.equal(familyStatus({ now: NOW, people: [P('ava', 'Ava', null, null, true)] }).headline, 'Everyone has paused sharing');
  const s = familyStatus({ now: NOW, people: [P('ava', 'Ava', last(4), 'Home'), P('ben', 'Ben', last(6), 'Home'), P('sam', 'Sam', null, null, true), P('kim', 'Kim', null)] });
  assert.deepEqual(s.avatars.map(a => [a.id, a.fresh, a.paused, a.waiting]), [['ava', true, false, false], ['ben', false, false, false], ['sam', false, true, false], ['kim', false, false, true]]);
  assert.equal(s.detail, '2 sharing · 2 at Home · 1 paused');
  assert.equal(s.headline, "Everyone's at Home", 'the people who share; Kim has no phone yet');
});
