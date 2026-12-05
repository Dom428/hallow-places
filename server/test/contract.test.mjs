// 1.4: the contract with Hallow Places for Android - test/contract/ring.json and summary.json. Hallow Places for Android
// keeps the same two files (its tests parse them and, in its cross test, compare them byte for byte with these). Here the
// live server's answers must have exactly the fixtures' shape (keys and types), and the fixtures must be what this
// server's own code writes for that made-up data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server.js';
import { personLines, duration } from '../lib/summary.js';
import { ringMessage, RING_FORMAT } from '../lib/ring.js';
import { HOME } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RING = JSON.parse(fs.readFileSync(path.join(HERE, 'contract/ring.json'), 'utf8'));
const SUM = JSON.parse(fs.readFileSync(path.join(HERE, 'contract/summary.json'), 'utf8'));

// the shape of a JSON value: keys (sorted) and types, arrays by their first item
function shape(v) {
  if (Array.isArray(v)) return v.length ? [shape(v[0])] : [];
  if (v === null) return 'null';
  if (typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, shape(v[k])]));
  return typeof v;
}

test('the fixtures are what this server writes', () => {
  assert.deepEqual(RING.ring, ringMessage({ ...RING.ring }), 'ring message');
  assert.equal(RING.ring.format, RING_FORMAT);
  assert.deepEqual(RING.pubCmd, { _type: 'cmd', action: 'hallowRing', ring: RING.ring });
  for (const p of SUM.summary.people) assert.deepEqual(p.lines, personLines(p, SUM.summary.timeZone), p.name);
  assert.deepEqual(SUM.meta, { id: SUM.summary.id, generated: SUM.summary.generated, headline: SUM.summary.headline });
  assert.deepEqual(SUM.summary.people.map(p => p.status), ['shared', 'paused', 'none'], 'every status once');
  assert.equal(duration(SUM.summary.people[0].places[0].minutes), '13 h 30 min');
});

test('the live server answers in exactly the fixtures\' shape', async () => {
  let now = SUM.summary.generated;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-contract-'));
  const app = createServer({ dataDir: dir, adminPassword: 'admin-password-123', log: false, now: () => now, tickMs: 3600000, ringWaitMs: 300 });
  const base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
  const tok = {};
  const call = async (method, p, { body, cookie, auth } = {}) => {
    const h = { 'X-Hallow': '1', 'Content-Type': 'application/json' };
    if (cookie) h.Cookie = cookie;
    if (auth) h.Authorization = 'Basic ' + Buffer.from(`${auth}:${tok[auth]}`).toString('base64');
    const r = await fetch(base + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null), cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  try {
    const admin = (await call('POST', '/api/login', { body: { user: 'admin', password: 'admin-password-123' } })).cookie;
    for (const n of ['Ava', 'Ben']) await call('POST', '/api/admin/person', { cookie: admin, body: { name: n, encrypt: false } });
    await call('POST', '/api/admin/place', { cookie: admin, body: { name: 'Home', lat: HOME.lat, lon: HOME.lon, radius: HOME.radius } });
    for (const id of ['ava', 'ben']) { tok[id] = (await call('POST', '/api/admin/person/phone', { cookie: admin, body: { id } })).json.token; assert.equal((await call('POST', '/api/phone/hello', { auth: id, body: RING.hello })).status, 200); }
    // ring: Ben rings Ava; nobody answers in this test, so "waiting"
    const sent = await call('POST', '/api/phone/ring', { auth: 'ben', body: RING.send });
    assert.deepEqual(shape(sent.json), shape(RING.sent[1]));
    assert.equal(sent.json.ring.status, 'waiting');
    const ring = (await call('GET', '/api/phone/feed?since=0', { auth: 'ava' })).json.rings[0];
    assert.deepEqual(shape(ring), shape(RING.ring));
    const pub = await (await fetch(base + '/pub', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from('ava:' + tok.ava).toString('base64') }, body: JSON.stringify({ _type: 'location', lat: HOME.lat, lon: HOME.lon, tst: Math.floor(now / 1000), acc: 10 }) })).json();
    assert.deepEqual(shape(pub.find(x => x.action === 'hallowRing')), shape(RING.pubCmd));
    for (const a of RING.ack) { const r = await call('POST', '/api/phone/ring/ack', { auth: 'ava', body: { ...a, id: ring.id } }); assert.equal(r.status, 200, a.state); }
    // summary: made now; the shared person's entry and the whole has the fixture's shape
    for (let h = 0; h < 6; h++) app.store.appendFix('ava', new Date(now - 86400000).toISOString().slice(0, 10), { tst: Math.floor((now - 86400000) / 1000) + h * 1800, lat: HOME.lat, lon: HOME.lon, acc: 10, batt: 50, bs: 1 });
    await call('POST', '/api/phone/pause', { auth: 'ava', body: { paused: true } }); now += 3600000;
    await call('POST', '/api/phone/pause', { auth: 'ava', body: { paused: false } }); now += 60000;
    const s = (await call('POST', '/api/admin/summary', { cookie: admin })).json.summary;
    const ava = s.people.find(p => p.id === 'ava');
    assert.equal(ava.status, 'shared');
    assert.deepEqual(shape({ ...s, people: [ava] }), shape({ ...SUM.summary, people: [SUM.summary.people[0]] }));
    assert.deepEqual(shape((await call('GET', '/api/phone/family', { auth: 'ben' })).json.summary), shape(SUM.meta));
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
