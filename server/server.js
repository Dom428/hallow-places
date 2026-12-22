// Hallow Places: private family location sharing on your own server. Phones run the free OwnTracks app in HTTP mode
// and post here; the family sees each other on a map, and smarter alerts (with hysteresis, quiet hours and no repeat
// spam) go to the in-app feed, a Discord webhook and/or ntfy. No npm packages: just Node's standard library.
// Since 1.2 the Hallow Places app for Android talks to the same /pub endpoint (it speaks OwnTracks' protocol) and, with the
// same phone token, to a small API under /api/phone/ (the family, the alerts feed, tracks, pause for a while, check-in);
// updates for the app are served from <data>/app (/app/latest.json, signed with the app's own update key).
// 1.4: "Ring" a family member's phone (lib/ring.js) and the weekly family summary (lib/summary.js).
// Locations, tokens, passwords, the webhook and keys are never logged.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createStore } from './lib/store.js';
import { createEngine, localTime, RULE_TYPES } from './lib/alerts.js';
import { createNotifier, validUrl } from './lib/notify.js';
import { hashPassword, verifyPassword, newToken, tokenHash, tokenMatches, parseBasic, createSessions, createLimiter } from './lib/auth.js';
import { parseMessage, toFix, placeForTransition, reply, friendItems, setWaypointsCmd, phoneConfig, inlineLink } from './lib/owntracks.js';
import { encode as qrEncode, toSvg } from './lib/qr.js';
import { PROVIDERS, SATELLITES, STYLES, KEY_HELP, resolveStyles, directOrigins, createTileCache } from './lib/tiles.js';
import { createDemo } from './lib/demo.js';
import { createRinger, ringMessage, deviceCanRing } from './lib/ring.js';
import { familyWeek, viewSummary, summaryDue } from './lib/summary.js';

export const VERSION = '1.5';
const PHONE_PLACES_MAX = 100;     // 1.5: Places the family may have when adding from the app
const PHONE_PLACE_EDITS = 20;     // ...and changes per person in 10 minutes
const HERE = path.dirname(fileURLToPath(import.meta.url));
const COLORS = ['#F07820', '#7A5CC0', '#2E9E6A', '#2F7FD8', '#D8436A', '#B8901E', '#1E9EA8', '#8C6A4A'];
const FROM_TUNNEL = ip => /^(127\.|::1$|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const USER_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function config(env = process.env) {
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  return {
    port: num(env.PORT, 8080),
    host: env.HOST || '0.0.0.0',
    dataDir: env.DATA_DIR || path.join(HERE, 'data'),
    publicUrl: String(env.PUBLIC_URL || '').replace(/\/+$/, ''),
    trustProxy: String(env.TRUST_PROXY || 'none').toLowerCase(),
    adminPassword: env.ADMIN_PASSWORD || '',
    timeZone: env.TZ || '',
    log: env.LOG !== 'off',
    demo: /^(1|true|on|yes)$/i.test(String(env.DEMO || '')),   // made-up family on the map (lib/demo.js); off by default
    appDir: env.APP_DIR || '',   // Hallow Places for Android updates (latest.json + APK); default <data>/app
    ringWaitMs: num(env.RING_WAIT_MS, 12000),   // 1.4: how long "Ring" waits for the phone to answer before "Will ring when..."
  };
}

export function createServer(opts = {}) {
  const cfg = { ...config({}), ...opts };
  const now = opts.now || (() => Date.now());
  const log = (...a) => { if (cfg.log) console.log(new Date(now()).toISOString(), ...a); };
  const store = createStore(cfg.dataDir);
  const C = store.config;
  const S = () => C.settings;

  // ---- first start
  if (C.rules === null) {
    C.rules = [
      { id: 'r-arrive', type: 'arrive', person: '*', place: '*', enabled: true },
      { id: 'r-leave', type: 'leave', person: '*', place: '*', enabled: true },
      { id: 'r-battery', type: 'battery', person: '*', below: 15, enabled: true },
      { id: 'r-noupdate', type: 'noUpdate', person: '*', hours: 12, enabled: true },
    ];
  }
  if (!C.settings.publicUrl && cfg.publicUrl) C.settings.publicUrl = cfg.publicUrl;
  if (!C.settingsInit) { C.settingsInit = true; if (cfg.timeZone && validTz(cfg.timeZone)) C.settings.timeZone = cfg.timeZone; }
  if (!C.admin.hash && cfg.adminPassword) C.admin.hash = hashPassword(cfg.adminPassword);
  store.saveConfig();
  // without an admin password the first visitor needs this code from the container log
  const setupCode = C.admin.hash ? null : String(crypto.randomInt(10000000, 100000000));
  if (setupCode) console.log(`Hallow Places: open the web page and set the admin password with this one-time setup code: ${setupCode}`);

  const notifier = createNotifier({ settings: S, log: m => log('push:', m) });
  const engine = createEngine({ state: store.state, cfg: () => C, now, onChange: store.saveState, deliver: a => notifier.send(a).catch(() => {}) });
  const ringer = createRinger({ state: store.state, now, onChange: store.saveState, waitMs: cfg.ringWaitMs });
  const providers = { ...PROVIDERS, ...(opts.providers || {}) };   // tests point the providers at local stand-ins
  const tileCache = createTileCache({ dir: cfg.dataDir, providers, fetchImpl: opts.tileFetch || globalThis.fetch, now, log: m => log(m) });

  // ---- demo mode: a made-up family in its own engine (lib/demo.js); never mixed with real data, never pushed
  let demo = null;
  const demoOn = () => !!(cfg.demo || S().demo);
  function demoWorld() {
    if (demoOn()) { if (!demo) { demo = createDemo({ timeZone: S().timeZone || 'UTC', now, liveMs: opts.demoLiveMs ?? 10000 }); log('demo mode on: the map shows a made-up family'); } return demo; }
    if (demo) { demo.stop(); demo = null; log('demo mode off'); }
    return null;
  }
  const sessions = createSessions({ now });
  const loginFails = createLimiter({ max: 10, now });
  const pubFails = createLimiter({ max: 30, now });
  const downloads = new Map();   // one-time .otrc links: id -> { text, name, expires }

  const tz = () => S().timeZone || 'UTC';
  const person = id => C.people.find(p => p.id === id);
  const place = id => C.places.find(p => p.id === id);

  // ---- requests
  const clientIp = req => {
    const sock = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (cfg.trustProxy === 'cloudflare' && FROM_TUNNEL(sock) && req.headers['cf-connecting-ip']) return String(req.headers['cf-connecting-ip']).trim().slice(0, 64);
    return sock;
  };
  // https as the browser sees it: TLS ends at the tunnel / proxy, which says so in X-Forwarded-Proto (trusted only from there)
  const isHttps = req => !!req.socket.encrypted || (FROM_TUNNEL(String(req.socket.remoteAddress || '').replace(/^::ffff:/, '')) && req.headers['x-forwarded-proto'] === 'https');
  const baseUrl = req => S().publicUrl || `${isHttps(req) ? 'https' : 'http'}://${String(req.headers.host || 'localhost').replace(/[^a-zA-Z0-9.:\-\[\]]/g, '')}`;

  // tiles the browser loads straight from a provider (custom street tiles, keyed satellite sources); the built-in
  // no-key sources come through this server's cache (/tiles/...), which is 'self'
  const tileOrigin = () => directOrigins(resolveStyles(S(), { providers })).join(' ');
  function headers(type, extra = {}) {
    return {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',   // the tile server gets our origin, as OSM's policy asks
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self'; img-src ${['\'self\'', 'data:', tileOrigin()].filter(Boolean).join(' ')}; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
      ...extra,
    };
  }
  const json = (res, code, obj, extra) => { res.writeHead(code, headers('application/json; charset=utf-8', extra)); res.end(JSON.stringify(obj)); };
  const fail = (res, code, error) => json(res, code, { error });

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const parts = []; let n = 0;
      req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('too big'), { code: 413 })); req.destroy(); } else parts.push(c); });
      req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      req.on('error', reject);
    });
  }
  const cookie = (req, name) => { const m = new RegExp('(?:^|;\\s*)' + name + '=([^;]+)').exec(String(req.headers.cookie || '')); return m ? m[1] : null; };
  const sessionCookie = (req, id, maxAge) => `hp_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;

  // ---- what a viewer may see: nobody's position while they've paused sharing (not even the admin's)
  const visible = p => !p.paused;
  // 1.4: every pause and resume is noted (state.pauses), so the weekly summary shows "paused" for those times
  function setPause(p, paused, until = null, at = now()) {
    const list = (store.state.pauses[p.id] ||= []);
    const open = list.find(x => x.to == null);
    if (paused && !open) list.push({ from: at, to: null });
    if (!paused && open) open.to = at;
    if (!paused && !open && p.paused && p.pausedAt) list.push({ from: p.pausedAt, to: at });   // a pause from before 1.4
    p.paused = !!paused; p.pausedAt = paused ? (p.pausedAt && open ? p.pausedAt : at) : null; p.pausedUntil = paused ? until : null;
    store.saveState();
  }
  // "hide my location for an hour" (the app, 1.2): a pause with an end the person chose; it ends by itself
  function resumeExpired() {
    let changed = false;
    for (const p of C.people) if (p.paused && p.pausedUntil && p.pausedUntil <= now()) { setPause(p, false, null, p.pausedUntil); changed = true; log(`${p.user}'s pause ended`); }
    if (changed) store.saveConfig();
  }
  function publicPerson(p) {
    const out = { id: p.id, name: p.name, tid: p.tid, color: p.color, paused: !!p.paused };
    if (!visible(p)) return out;
    out.ring = (p.devices || []).some(deviceCanRing);   // 1.4: their phone can be rung
    const last = store.state.last[p.id];
    if (last) out.last = { lat: last.lat, lon: last.lon, acc: last.acc, batt: last.batt, bs: last.bs, vel: last.vel, tst: last.tst, conn: last.conn };
    const at = store.state.at[p.id];
    if (at && place(at)) out.at = place(at).name;
    return out;
  }
  const visibleFeed = (n = 60) => store.state.feed.filter(a => { const p = person(a.person); return p && visible(p); }).slice(0, n);
  const publicPlace = p => ({ id: p.id, name: p.name, lat: p.lat, lon: p.lon, radius: p.radius });
  const placesForPhone = () => C.places.map(x => ({ ...publicPlace(x), tst: x.tst }));

  function viewersOf() {
    return C.people.filter(p => p.passwordHash).map(p => p.name);
  }
  function sharingFor(p) {
    const s = S();
    return {
      paused: !!p.paused,
      pausedUntil: p.paused && p.pausedUntil ? p.pausedUntil : null,
      shared: ['Your position and how accurate it is', 'Battery level and whether it is charging', 'Speed', 'When your phone last sent an update', "Today's track (and earlier days kept for " + s.retentionDays + ' days)', 'Arrivals at and departures from Places'],
      viewers: viewersOf().filter(n => n !== p.name),
      admin: true,
      pushes: [validUrl(s.discordWebhook) ? 'a Discord channel (webhook)' : null, s.ntfyTopic ? 'an ntfy topic' : null].filter(Boolean),
      retentionDays: s.retentionDays,
      encrypted: !!p.encrypt,
      devices: (p.devices || []).map(d => ({ id: d.id, name: d.name, lastSeen: d.lastSeen || null, plaintextRefused: !!d.plaintextRefused, app: d.app || null, ring: typeof d.ring === 'boolean' ? d.ring : null })),
      quiet: p.quiet || null,
      days: store.days(p.id).length,
    };
  }

  // a new phone token -> everything the phone needs, shown once
  function phoneSetup(req, p, deviceId, deviceName) {
    p.devices ||= [];
    let d = p.devices.find(x => x.id === deviceId);
    if (!d) { d = { id: deviceId, name: deviceName || 'Phone', created: now() }; p.devices.push(d); }
    const token = newToken(32);
    d.tokenHash = tokenHash(token); d.plaintextRefused = false;
    if (p.encrypt && !p.encryptionKey) p.encryptionKey = newToken(24);
    store.saveConfig();
    const conf = phoneConfig({ person: p, device: d, token, url: baseUrl(req) + '/pub' });
    const text = JSON.stringify(conf, null, 2);
    const id = newToken(18);
    downloads.set(id, { text, name: `${p.user}-${d.id}.otrc`, expires: now() + 30 * 60000 });
    const link = inlineLink(conf);
    log(`phone set up for ${p.user} (${d.id})`);
    return { user: p.user, device: d.id, url: conf.url, token, encrypted: !!conf.encryptionKey, inline: link, otrc: `${baseUrl(req)}/otrc/${id}`, qr: toSvg(qrEncode(link)), androidApp: !!appRelease() };
  }

  // a phone's HTTP Basic sign-in (user name + its token): { p, dev } or null; failures are limited per visitor
  function phoneAuth(req) {
    const cred = parseBasic(req.headers.authorization);
    const p = cred && C.people.find(x => x.user === String(cred.user).toLowerCase());
    const dev = p && (p.devices || []).find(d => tokenMatches(cred.pass, d.tokenHash));
    return dev ? { p, dev } : null;
  }
  const refuse = (req, res) => { pubFails.fail(clientIp(req)); log('phone sign-in refused'); res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Hallow Places"' }); return res.end(); };

  // ---- OwnTracks HTTP mode
  async function handlePub(req, res) {
    const ip = clientIp(req);
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); return res.end(); }
    if (pubFails.blocked(ip)) return fail(res, 429, 'too many failed sign-ins');
    const a = phoneAuth(req);
    if (!a) return refuse(req, res);
    const { p, dev } = a;
    resumeExpired();
    let text;
    try { text = await readBody(req, 64 * 1024); } catch (e) { return fail(res, e.code || 400, 'body'); }
    const r = parseMessage(text, p.encryptionKey);
    if (r.error) { log(`message from ${p.user} ignored: ${r.error}`); return json(res, 200, []); }   // a 4xx makes the phone resend forever
    dev.lastSeen = now();
    if (p.encrypt && !r.encrypted) {
      // this person's phone should be sealing its messages: drop it, and tell the admin page to show a new QR
      if (!dev.plaintextRefused) { dev.plaintextRefused = true; store.saveConfig(); log(`unencrypted message from ${p.user} dropped (encryption is on)`); }
      return json(res, 200, []);
    }
    if (dev.plaintextRefused) { dev.plaintextRefused = false; store.saveConfig(); }
    const m = r.msg;
    if ((m._type === 'location' || m._type === 'transition') && !p.paused) {
      const fix = toFix(m, Math.floor(now() / 1000));
      if (fix) {
        if (fix.transition) { const pl = placeForTransition(fix, C.places); if (pl) fix.place = pl.id; }
        store.appendFix(p.id, localTime(fix.tst * 1000, tz()).date, fix);
        const prev = store.state.last[p.id];
        if (!prev || fix.tst >= prev.tst - 1 || fix.transition) {
          if (!fix.transition || fix.place) engine.onFix(p, fix);
        }
      }
    }
    // reply: the rest of the family (not paused) and the Places as regions when they changed
    const items = [];
    if (S().familyInOwnTracks) for (const o of C.people) { const last = store.state.last[o.id]; if (o.id !== p.id && visible(o) && last) items.push(...friendItems(o, last)); }
    if (C.places.length) {
      const ver = crypto.createHash('sha256').update(JSON.stringify(C.places.map(x => [x.tst, x.name, x.lat, x.lon, x.radius]))).digest('hex').slice(0, 16);
      const pushed = (store.state.pushedPlaces[p.id] ||= {});
      if (pushed[dev.id] !== ver) { items.push(setWaypointsCmd(C.places)); pushed[dev.id] = ver; store.saveState(); }
    }
    // 1.4: a ring waiting for this person goes with the reply too (only to the Hallow Places app that allows ringing)
    if (deviceCanRing(dev)) for (const rg of ringer.pendingFor(p.id)) items.push({ _type: 'cmd', action: 'hallowRing', ring: rg });
    return json(res, 200, reply(items, r.encrypted ? p.encryptionKey : null));
  }

  // ---- the Hallow Places app (1.2): the same phone token as /pub, for what OwnTracks has no message for. Real people only
  // (demo mode is for the web page); a paused person still sees the family, but nobody sees them.
  async function handlePhone(req, res, u) {
    if (pubFails.blocked(clientIp(req))) return fail(res, 429, 'too many failed sign-ins');
    const a = phoneAuth(req);
    if (!a) return refuse(req, res);
    const { p, dev } = a;
    let body = {};
    if (req.method === 'POST') {
      if (req.headers['x-hallow'] !== '1') return fail(res, 403, 'missing header');   // like the web API: no cross-site posts
      try { const t = await readBody(req, 16 * 1024); body = t ? JSON.parse(t) : {}; } catch (e) { return fail(res, e.code === 413 ? 413 : 400, 'bad request'); }
      if (!body || typeof body !== 'object') body = {};
    } else if (req.method !== 'GET') return fail(res, 405, 'method');
    resumeExpired();
    dev.lastSeen = now();
    const s = S(), route = req.method + ' ' + u.pathname;
    const meInfo = () => {
      const at = store.state.at[p.id] && place(store.state.at[p.id]);
      return { id: p.id, name: p.name, tid: p.tid, color: p.color, paused: !!p.paused, pausedUntil: p.paused && p.pausedUntil ? p.pausedUntil : null, at: at ? at.name : null };
    };
    if (route === 'GET /api/phone/family') {
      const st = resolveStyles(s, { providers });
      return json(res, 200, {
        version: VERSION, me: meInfo(), timeZone: tz(), retentionDays: s.retentionDays, now: now(),
        people: C.people.map(publicPerson), places: placesForPhone(), feed: visibleFeed(60),
        map: { styles: st.styles, defaultStyle: st.default, maxZoom: s.maxZoom },
        sharing: sharingFor(p),
        // what this server can do for the app; there is no SOS: alerts go to the feed, Discord and ntfy, not to an emergency service
        features: { pauseFor: true, checkin: true, track: true, tiles: s.tileCache !== false, sos: false, ring: true, summary: true, editPlaces: s.familyEditPlaces !== false },
        rings: deviceCanRing(dev) ? ringer.pendingFor(p.id) : [], summary: summaryMeta(),
      });
    }
    if (route === 'GET /api/phone/feed') {
      // alerts polling: what's new since the last item the phone saw (ms)
      const since = Number(u.searchParams.get('since')) || 0;
      return json(res, 200, { now: now(), feed: visibleFeed(300).filter(x => x.ts > since).slice(0, 100), rings: deviceCanRing(dev) ? ringer.pendingFor(p.id) : [], summary: summaryMeta() });
    }
    if (route === 'GET /api/phone/track') {
      const o = person(u.searchParams.get('person'));
      if (!o || !visible(o)) return json(res, 200, { points: [] });
      const d = u.searchParams.get('date') || '';
      const date = /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : localTime(now(), tz()).date;
      const pts = store.readDay(o.id, date).filter(f => !(f.acc > s.maxAccuracy * 2)).map(f => [f.lat, f.lon, f.tst, f.acc ?? null]);
      return json(res, 200, { person: o.id, date, points: pts, days: store.days(o.id) });
    }
    if (route === 'POST /api/phone/pause') {
      // { paused: true, minutes: 60 } = hide me for an hour (it ends by itself); { paused: true } = until I resume; { paused: false } = resume
      const hasMin = body.minutes !== undefined && body.minutes !== null;
      const minutes = hasMin ? fin(body.minutes, 1, 1440) : null;
      if (hasMin && minutes == null) return fail(res, 400, 'minutes: 1-1440');
      setPause(p, !!body.paused, body.paused && minutes ? now() + Math.round(minutes) * 60000 : null);
      store.saveConfig();
      log(`${p.user} ${p.paused ? 'paused' : 'resumed'} sharing in the app`);
      return json(res, 200, { ok: true, me: meInfo() });
    }
    if (route === 'POST /api/phone/checkin') {
      // "I'm here / I'm OK": a feed item (and a push, outside the person's quiet hours) naming the Place they're at
      if (p.paused) return fail(res, 409, 'sharing is paused - resume to check in');
      const at = store.state.at[p.id] && place(store.state.at[p.id]);
      const note = str(body.text, 80).replace(/[\u0000-\u001f]/g, ' ').trim();
      const text = `${p.name} checked in${at ? ' at ' + at.name : ''}${note ? ': ' + note : ''}`;
      const alert = engine.emit('checkin', p, { place: at ? at.id : null, text, key: `checkin:${p.id}`, push: true, ttlMin: 1 });
      if (!alert) return fail(res, 429, 'you checked in a moment ago');
      return json(res, 200, { ok: true, alert });
    }
    if (route === 'POST /api/phone/hello') {
      // the app says what it is (shown on the Admin page by the phone) and the device name chosen on the phone
      const name = str(body.name, 40).replace(/[\u0000-\u001f]/g, ' ').trim(); if (name) dev.name = name;
      const app = str(body.app, 60).replace(/[^\w .()-]/g, ''); if (app) dev.app = app;
      if (typeof body.ring === 'boolean') dev.ring = body.ring;   // 1.4: "Let family ring this phone"
      store.saveConfig();
      return json(res, 200, { ok: true, version: VERSION, device: dev.id });
    }
    // 1.4: ring someone's phone from the app, the phone saying what happened, and the weekly summary
    if (route === 'POST /api/phone/ring') { const r = await ringFrom(p, str(body.to, 40)); return json(res, r.code, r.body); }
    if (route === 'POST /api/phone/ring/ack') {
      const rg = ringer.ack(p.id, str(body.id, 40), str(body.state, 10));
      if (!rg) return fail(res, 404, 'no such ring');
      noteRing(rg);
      return json(res, 200, { ok: true, status: rg.status });
    }
    // 1.5: add, change or remove a shared Place from the app - when the admin lets the family (Admin > Settings, on by default)
    if (route === 'POST /api/phone/place' || route === 'POST /api/phone/place/delete') {
      if (s.familyEditPlaces === false) return fail(res, 403, 'Your admin has turned off editing Places from the app');
      if (!placeEditAllowed(p.id)) return fail(res, 429, 'Too many changes to Places - try again in a few minutes');
      try {
        if (route.endsWith('/delete')) {
          const pl = deletePlace(str(body.id, 40));
          engine.emit('place', p, { text: `${p.name} removed the Place ${pl.name}`, push: false });
          log(`${p.user} removed the Place ${pl.name} in the app`);
          return json(res, 200, { ok: true, places: placesForPhone() });
        }
        const before = body.id ? place(str(body.id, 40)) : null, oldName = before ? before.name : null;
        const r = savePlace({ ...body, id: body.id ? str(body.id, 40) : null }, { unique: true });
        const what = r.created ? `added the Place ${r.place.name}` : r.renamed ? `renamed the Place ${oldName} to ${r.place.name}` : `changed the Place ${r.place.name}`;
        engine.emit('place', p, { place: r.place.id, text: `${p.name} ${what}`, push: false });
        log(`${p.user} ${what} in the app`);
        return json(res, 200, { ok: true, place: { ...publicPlace(r.place), tst: r.place.tst }, places: placesForPhone() });
      } catch (e) { return fail(res, e.message === 'no such Place' ? 404 : 400, e.message); }
    }
    if (route === 'GET /api/phone/summary') return json(res, 200, { summary: viewSummary(store.state.summary, C.people, tz()) });
    return fail(res, 404, 'not found');
  }

  // ---- Places: written by the admin (web) and, from 1.5, by the family from the Hallow Places app (`familyEditPlaces`, on by
  // default, Admin > Settings). The same checks for both; a moved Place starts fresh, silently; the phones get the new list through
  // setWaypoints (its version hash changes) and the family check.
  function savePlace(body, { unique = false } = {}) {
    const name = str(body.name, 40).replace(/[\u0000-\u001f]/g, ' ').trim(); if (!name) throw new Error('a name, please');
    const lat = fin(body.lat, -90, 90), lon = fin(body.lon, -180, 180), radius = fin(body.radius, 25, 5000);
    if (lat == null || lon == null) throw new Error('latitude / longitude');
    if (radius == null) throw new Error('radius: 25-5000 m');
    let pl = body.id ? place(body.id) : null;
    if (body.id && !pl) throw new Error('no such Place');
    if (unique && C.places.some(x => x !== pl && x.name.toLowerCase() === name.toLowerCase())) throw new Error(`there is already a Place called ${name}`);
    if (!pl && unique && C.places.length >= PHONE_PLACES_MAX) throw new Error(`at most ${PHONE_PLACES_MAX} Places`);
    const created = !pl;
    if (!pl) {
      let tst = Math.floor(now() / 1000); while (C.places.some(x => x.tst === tst)) tst++;
      pl = { id: 'pl-' + newToken(6).toLowerCase().replace(/[^a-z0-9]/g, 'x'), tst };
      C.places.push(pl);
    }
    const r6 = v => Math.round(v * 1e6) / 1e6;
    const moved = pl.lat !== r6(lat) || pl.lon !== r6(lon) || pl.radius !== Math.round(radius);
    const renamed = pl.name !== name;
    Object.assign(pl, { name, lat: r6(lat), lon: r6(lon), radius: Math.round(radius) });
    if (moved) for (const g of Object.values(store.state.geo)) delete g[pl.id];   // start fresh, silently
    store.saveConfig();
    return { place: pl, created, moved, renamed };
  }
  function deletePlace(id) {
    const pl = place(id); if (!pl) throw new Error('no such Place');
    C.places = C.places.filter(x => x.id !== id);
    C.rules = C.rules.filter(r => r.place !== id);
    for (const g of Object.values(store.state.geo)) delete g[id];
    store.saveConfig();
    return pl;
  }
  // 1.5: at most this many Place changes per person in 10 minutes from the app
  const placeEdits = new Map();
  function placeEditAllowed(pid) {
    const t = now(), list = (placeEdits.get(pid) || []).filter(x => t - x < 600000);
    if (list.length >= PHONE_PLACE_EDITS) { placeEdits.set(pid, list); return false; }
    list.push(t); placeEdits.set(pid, list); return true;
  }

  // ---- 1.4: ring a phone (the web page and the app). Waits a few seconds for the phone to answer.
  async function ringFrom(sender, toId) {
    const target = person(toId);
    const no = ringer.refuse(sender, target);
    if (no) return { code: no.code, body: { error: no.error } };
    const self = sender.id === target.id;
    const text = self ? `${sender.name} rang their own phone` : `${sender.name} rang ${target.name}'s phone`;
    const item = engine.emit('ring', sender, { text, key: 'ring:' + sender.id, push: false, ttlMin: 1 });
    if (!item) {
      const wait = Math.max(1, Math.ceil((store.state.sent['ring:' + sender.id] + 60000 - now()) / 1000));
      return { code: 429, body: { error: `You rang a moment ago - try again in ${wait} s`, retryAfter: wait } };
    }
    const rg = ringer.create(sender, target);
    rg.feedId = item.id; item.ring = rg.id; item.to = target.id;
    log(`${sender.user} rang ${target.user}'s phone`);
    await ringer.waitFor(rg);
    return { code: 200, body: { ok: true, ring: ringStatus(rg) } };
  }
  function ringStatus(rg) {
    const until = localTime(rg.expires, tz()).hm;
    const text = rg.status === 'rang' || rg.status === 'stopped' ? 'Rang' : rg.status === 'refused' ? "The phone doesn't let the family ring it" : rg.status === 'expired' ? "The phone didn't check in in time" : `Will ring when the phone next checks in (until ${until})`;
    return { id: rg.id, to: rg.to, toName: rg.toName, status: rg.status === 'stopped' ? 'rang' : rg.status, expires: rg.expires, text };
  }
  // the ring's line in the family's activity says how it went
  function noteRing(rg) {
    const item = store.state.feed.find(a => a.id === rg.feedId);
    if (!item) return;
    const base = item.text.replace(/ - .*$/, '');
    const at = t => localTime(t, tz()).hm;
    item.text = base + (rg.status === 'rang' ? ` - it rang at ${at(rg.rangAt)}` : rg.status === 'stopped' ? ` - stopped on the phone at ${at(rg.stoppedAt)}` : rg.status === 'refused' ? ' - the phone doesn\'t allow ringing' : rg.status === 'expired' ? " - the phone didn't check in in time, so it didn't ring" : '');
    store.saveState();
  }
  // 1.4: the weekly summary - what the app needs to know it's there
  const summaryMeta = () => { const x = store.state.summary; return x ? { id: x.id, generated: x.generated, headline: x.headline } : null; };
  function makeSummary(date) {
    const sum = familyWeek({ people: C.people, places: C.places, settings: S(), readDay: store.readDay, events: store.state.events, pauses: store.state.pauses, rules: C.rules, now: now() });
    store.state.summary = sum; store.state.summaryDate = date || localTime(now(), tz()).date; store.saveState();
    log('weekly summary made');
    return sum;
  }

  // ---- Hallow Places for Android updates: latest.json and the APK it names, from <data>/app (or APP_DIR). Public on
  // purpose (a new phone can download the app from /app/); the app installs only a release signed with its own update key.
  const appDir = () => cfg.appDir || path.join(cfg.dataDir, 'app');
  function appRelease() {
    try { const j = JSON.parse(fs.readFileSync(path.join(appDir(), 'latest.json'), 'utf8')); return j && /^[A-Za-z0-9_.-]{1,80}\.apk$/.test(j.file) ? j : null; } catch { return null; }
  }
  async function handleApp(req, res, u) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    const notFound = text => { res.writeHead(404, headers('text/plain; charset=utf-8')); return res.end(text); };
    const rel = appRelease();
    if (!rel) return notFound('There is no Hallow Places app release on this server.');
    const name = u.pathname.replace(/^\/app\/?/, '');
    if (name === '') { res.writeHead(302, { Location: '/app/' + rel.file, 'Cache-Control': 'no-store' }); return res.end(); }
    if (name === 'latest.json') {
      const t = await fs.promises.readFile(path.join(appDir(), 'latest.json')).catch(() => null);
      if (!t) return notFound('Not found');
      res.writeHead(200, headers('application/json; charset=utf-8'));
      return res.end(req.method === 'HEAD' ? undefined : t);
    }
    if (name !== rel.file) return notFound('Not found');
    const f = path.join(appDir(), rel.file);
    const st = await fs.promises.stat(f).catch(() => null);
    if (!st || !st.isFile()) return notFound('Not found');
    res.writeHead(200, headers('application/vnd.android.package-archive', { 'Content-Length': st.size, 'Content-Disposition': `attachment; filename="${rel.file}"` }));
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(f).on('error', () => res.destroy()).pipe(res);
  }

  // ---- validation helpers for the admin
  const str = (v, max) => String(v ?? '').trim().slice(0, max);
  const fin = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
  const daysFrom = d => Array.isArray(d) ? [...new Set(d.map(Number).filter(x => Number.isInteger(x) && x >= 0 && x <= 6))].sort() : [];
  function quietFrom(q) {
    if (!q || (!q.from && !q.to)) return null;
    if (!HM_RE.test(q.from) || !HM_RE.test(q.to)) throw new Error('quiet hours look like 22:00 - 07:00');
    const out = { from: q.from, to: q.to };
    const days = daysFrom(q.days); if (days.length && days.length < 7) out.days = days;
    return out;
  }
  function cleanRule(b) {
    if (!RULE_TYPES.includes(b.type)) throw new Error('unknown rule type');
    const r = { id: b.id && C.rules.some(x => x.id === b.id) ? b.id : 'r-' + newToken(6).toLowerCase().replace(/[^a-z0-9]/g, 'x'), type: b.type, enabled: b.enabled !== false };
    r.person = b.person === '*' || person(b.person) ? b.person : (() => { throw new Error('pick a person'); })();
    if (['arrive', 'leave', 'notLeft', 'notArrived'].includes(b.type)) r.place = b.place === '*' || place(b.place) ? b.place : (() => { throw new Error('pick a Place'); })();
    if (b.type === 'notLeft' || b.type === 'notArrived') {
      if (!HM_RE.test(b.time)) throw new Error('time looks like 08:15');
      r.time = b.time;
      r.days = daysFrom(b.days);
      if (b.type === 'notArrived' && b.after) { if (!HM_RE.test(b.after)) throw new Error('"since" looks like 07:00'); r.after = b.after; }
    }
    // per-place schedules for arrive / leave: weekdays and an optional time window ("only on school days, 07:00-09:00")
    if (b.type === 'arrive' || b.type === 'leave') {
      const days = daysFrom(b.days); if (days.length && days.length < 7) r.days = days;
      if (b.from || b.to) {
        if ((b.from && !HM_RE.test(b.from)) || (b.to && !HM_RE.test(b.to))) throw new Error('times look like 07:00');
        if (b.from) r.from = b.from; if (b.to) r.to = b.to;
      }
    }
    if (['arrive', 'leave', 'notLeft', 'notArrived'].includes(b.type) && b.skipHolidays) r.skipHolidays = true;
    if (b.urgent) r.urgent = true;   // pushed even in the person's quiet hours
    if (b.type === 'battery') {
      r.below = fin(b.below, 1, 99); if (r.below == null) throw new Error('battery: 1-99%');
      if (b.critical !== undefined && b.critical !== '' && b.critical !== null) { r.critical = fin(b.critical, 1, 98); if (r.critical == null || r.critical >= r.below) throw new Error('critical battery: under the first line'); }
    }
    if (b.type === 'noUpdate' || b.type === 'stationary') { r.hours = fin(b.hours, 0.25, 168); if (r.hours == null) throw new Error('hours: 0.25-168'); }
    return r;
  }

  // ---- web API
  async function handleApi(req, res, u) {
    const ip = clientIp(req);
    resumeExpired();
    const sid = cookie(req, 'hp_session');
    const sess = sessions.get(sid);
    let who = sess ? sess.who : null;
    if (who === 'demo' && !demoOn()) { sessions.drop(sid); who = null; }   // a demo look ends with demo mode
    const me = who && who !== 'admin' && who !== 'demo' ? person(who) : null;
    if (who && who !== 'admin' && who !== 'demo' && !me) { sessions.drop(sid); }
    const signedIn = who === 'admin' || who === 'demo' || !!me;
    let body = {};
    if (req.method === 'POST') {
      if (req.headers['x-hallow'] !== '1') return fail(res, 403, 'missing header');   // no cross-site form posts
      try { const t = await readBody(req, 256 * 1024); body = t ? JSON.parse(t) : {}; } catch (e) { return fail(res, e.code === 413 ? 413 : 400, 'bad request'); }
      if (!body || typeof body !== 'object') body = {};
    } else if (req.method !== 'GET') return fail(res, 405, 'method');
    const route = req.method + ' ' + u.pathname;

    if (route === 'GET /api/session') return json(res, 200, { signedIn, admin: who === 'admin', demoViewer: who === 'demo', demo: demoOn(), id: me?.id || null, name: who === 'admin' ? 'Admin' : who === 'demo' ? 'Demo' : me?.name || null, needsSetup: !C.admin.hash, version: VERSION });
    // demo mode: anyone may look at the MADE-UP family without a password (real data is never shown to a demo session)
    if (route === 'POST /api/demo') {
      if (!demoOn()) return fail(res, 404, 'demo mode is off');
      return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, sessions.create('demo'), 86400) });
    }
    if (route === 'POST /api/setup') {
      if (C.admin.hash) return fail(res, 409, 'already set up');
      if (loginFails.blocked(ip)) return fail(res, 429, 'Too many tries - wait 10 minutes');
      if (!setupCode || str(body.code, 20) !== setupCode) { loginFails.fail(ip); return fail(res, 403, 'Wrong setup code (it is in the container log)'); }
      if (String(body.password || '').length < 10) return fail(res, 400, 'Use at least 10 characters');
      C.admin.hash = hashPassword(body.password); store.saveConfig();
      log('admin password set');
      return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, sessions.create('admin'), 30 * 86400) });
    }
    if (route === 'POST /api/login') {
      if (loginFails.blocked(ip)) return fail(res, 429, 'Too many tries - wait 10 minutes');
      const user = str(body.user, 40).toLowerCase(), pw = String(body.password || '');
      let id = null;
      if (user === 'admin') { if (verifyPassword(pw, C.admin.hash)) id = 'admin'; }
      else { const p = C.people.find(x => x.user === user); if (verifyPassword(pw, p?.passwordHash)) id = p.id; }
      if (!id) { loginFails.fail(ip); log('web sign-in refused'); return fail(res, 401, 'Wrong name or password'); }
      loginFails.clear(ip);
      return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, sessions.create(id), 30 * 86400) });
    }
    if (route === 'POST /api/logout') { sessions.drop(sid); return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, 'x', 0) }); }
    if (!signedIn) return fail(res, 401, 'sign in');

    const s = S();
    const dw = demoWorld();
    if (who === 'demo' && !['GET /api/map', 'GET /api/track', 'GET /api/feed'].includes(route)) return fail(res, 403, 'demo: look only');
    if (route === 'GET /api/map') {
      const st = resolveStyles(s, { providers });
      const map = { styles: st.styles, defaultStyle: st.default, satellite: st.satellite, satelliteNote: st.note, maxZoom: s.maxZoom };
      if (dw) return json(res, 200, { me: who === 'admin' ? 'admin' : who === 'demo' ? 'demo' : me.id, demo: true, map, timeZone: tz(), retentionDays: s.retentionDays, ...dw.map(), now: now() });
      return json(res, 200, {
        me: who === 'admin' ? 'admin' : me.id,
        map, timeZone: tz(), retentionDays: s.retentionDays,
        people: C.people.map(publicPerson), places: C.places.map(publicPlace), feed: visibleFeed(), now: now(), summary: summaryMeta(),
      });
    }
    if (dw && route === 'GET /api/track') {
      const t = dw.track(u.searchParams.get('person'), u.searchParams.get('date'));
      return json(res, 200, t ? { person: u.searchParams.get('person'), ...t } : { points: [] });
    }
    if (dw && route === 'GET /api/feed') return json(res, 200, { feed: dw.feed(300), demo: true });
    if (route === 'GET /api/track') {
      const p = person(u.searchParams.get('person'));
      if (!p || !visible(p)) return json(res, 200, { points: [] });
      const date = u.searchParams.get('date') || localTime(now(), tz()).date;
      const pts = store.readDay(p.id, date).filter(f => !(f.acc > s.maxAccuracy * 2)).map(f => [f.lat, f.lon, f.tst, f.acc ?? null]);
      return json(res, 200, { person: p.id, date, points: pts, days: store.days(p.id) });
    }
    if (route === 'GET /api/feed') return json(res, 200, { feed: visibleFeed(300) });
    // 1.4: ring a family member's phone (people of the family only - not the admin account), and the weekly summary
    if (route === 'POST /api/ring') { const r = await ringFrom(me, str(body.to, 40)); return json(res, r.code, r.body); }
    if (route === 'GET /api/summary') { const s2 = S(); return json(res, 200, { summary: viewSummary(store.state.summary, C.people, tz()), schedule: { day: s2.summaryDay ?? 0, time: s2.summaryTime || '18:00' } }); }

    // ---- the signed-in person's own page
    if (u.pathname.startsWith('/api/me')) {
      if (!me) return fail(res, 400, 'the admin has no sharing of their own');
      if (route === 'GET /api/me') return json(res, 200, { id: me.id, name: me.name, user: me.user, ...sharingFor(me) });
      if (route === 'POST /api/me/pause') {
        setPause(me, !!body.paused); store.saveConfig();
        log(`${me.user} ${me.paused ? 'paused' : 'resumed'} sharing`);
        return json(res, 200, { ok: true, paused: me.paused });
      }
      if (route === 'POST /api/me/delete-history') { const n = store.deleteHistory(me.id); engine.forget(me.id); store.flush(); log(`${me.user} deleted their history`); return json(res, 200, { ok: true, days: n }); }
      if (route === 'POST /api/me/quiet') { try { me.quiet = quietFrom(body.quiet); } catch (e) { return fail(res, 400, e.message); } store.saveConfig(); return json(res, 200, { ok: true, quiet: me.quiet }); }
      if (route === 'POST /api/me/password') {
        if (!verifyPassword(String(body.old || ''), me.passwordHash)) return fail(res, 403, 'Your current password is wrong');
        if (String(body.password || '').length < 8) return fail(res, 400, 'Use at least 8 characters');
        me.passwordHash = hashPassword(body.password); store.saveConfig(); sessions.dropWho(me.id);
        return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, sessions.create(me.id), 30 * 86400) });
      }
      if (route === 'POST /api/me/phone') return json(res, 200, phoneSetup(req, me, str(body.device, 20).toLowerCase().replace(/[^a-z0-9-]/g, '') || 'phone', str(body.name, 40)));
      return fail(res, 404, 'not found');
    }

    // ---- admin
    if (!u.pathname.startsWith('/api/admin')) return fail(res, 404, 'not found');
    if (who !== 'admin') return fail(res, 403, 'admin only');
    try {
      if (route === 'GET /api/admin') {
        return json(res, 200, {
          people: C.people.map(p => ({ id: p.id, user: p.user, name: p.name, tid: p.tid, color: p.color, hasPassword: !!p.passwordHash, encrypt: !!p.encrypt, paused: !!p.paused, quiet: p.quiet || null, days: store.days(p.id).length, devices: (p.devices || []).map(d => ({ id: d.id, name: d.name, lastSeen: d.lastSeen || null, plaintextRefused: !!d.plaintextRefused, app: d.app || null })) })),
          places: C.places.map(publicPlace), rules: C.rules, ruleTypes: RULE_TYPES,
          settings: { ...s, discordWebhook: undefined, ntfyToken: undefined, esriKey: undefined, maptilerKey: undefined, discordWebhookSet: validUrl(s.discordWebhook), ntfyTokenSet: !!s.ntfyToken, esriKeySet: !!s.esriKey, maptilerKeySet: !!s.maptilerKey },
          satellites: SATELLITES.map(id => ({ id, name: PROVIDERS[id].name, key: PROVIDERS[id].key || null, help: KEY_HELP[id] || null, attribution: PROVIDERS[id].attribution })),
          demo: { on: demoOn(), fromEnv: !!cfg.demo },
          tiles: { ...tileCache.stats },
        });
      }
      if (route === 'POST /api/admin/person') {
        const name = str(body.name, 40); if (!name) throw new Error('a name, please');
        let p = body.id ? person(body.id) : null;
        if (body.id && !p) throw new Error('no such person');
        if (!p) {
          const user = (str(body.user, 24) || name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'person';
          if (!USER_RE.test(user) || user === 'admin') throw new Error('user name: letters, digits and -');
          if (C.people.some(x => x.user === user)) throw new Error('that user name is taken');
          p = { id: user, user, created: now(), devices: [], encrypt: true, encryptionKey: newToken(24), paused: false };
          p.color = COLORS[C.people.length % COLORS.length];
          C.people.push(p);
        }
        p.name = name;
        p.tid = (str(body.tid, 2) || name.slice(0, 2)).toUpperCase();
        if (/^#[0-9a-fA-F]{6}$/.test(body.color || '')) p.color = body.color;
        if (body.encrypt !== undefined) { p.encrypt = !!body.encrypt; if (p.encrypt && !p.encryptionKey) p.encryptionKey = newToken(24); }
        if (body.quiet !== undefined) p.quiet = quietFrom(body.quiet);
        if (body.password) { if (String(body.password).length < 8) throw new Error('password: at least 8 characters'); p.passwordHash = hashPassword(body.password); sessions.dropWho(p.id); }
        if (body.noLogin) { p.passwordHash = null; sessions.dropWho(p.id); }
        store.saveConfig();
        return json(res, 200, { ok: true, id: p.id });
      }
      if (route === 'POST /api/admin/person/delete') {
        const p = person(body.id); if (!p) throw new Error('no such person');
        store.deleteHistory(p.id); engine.forget(p.id); ringer.forget(p.id); sessions.dropWho(p.id);
        C.people = C.people.filter(x => x !== p);
        C.rules = C.rules.filter(r => r.person !== p.id);
        store.saveConfig(); store.flush();
        return json(res, 200, { ok: true });
      }
      if (route === 'POST /api/admin/person/phone') {
        const p = person(body.id); if (!p) throw new Error('no such person');
        return json(res, 200, phoneSetup(req, p, str(body.device, 20).toLowerCase().replace(/[^a-z0-9-]/g, '') || 'phone', str(body.name, 40)));
      }
      if (route === 'POST /api/admin/person/device-delete') {
        const p = person(body.id); if (!p) throw new Error('no such person');
        p.devices = (p.devices || []).filter(d => d.id !== body.device); store.saveConfig();
        return json(res, 200, { ok: true });
      }
      if (route === 'POST /api/admin/person/history-delete') {
        const p = person(body.id); if (!p) throw new Error('no such person');
        const n = store.deleteHistory(p.id); engine.forget(p.id); store.flush();
        return json(res, 200, { ok: true, days: n });
      }
      if (route === 'POST /api/admin/person/pause') {
        // the admin may pause someone (more privacy), but only the person can resume their own sharing
        const p = person(body.id); if (!p) throw new Error('no such person');
        setPause(p, true); store.saveConfig();
        return json(res, 200, { ok: true });
      }
      if (route === 'POST /api/admin/place') { const r = savePlace(body); log(`admin ${r.created ? 'added' : 'changed'} the Place ${r.place.name}`); return json(res, 200, { ok: true, id: r.place.id }); }
      if (route === 'POST /api/admin/place/delete') { const pl = deletePlace(body.id); log(`admin removed the Place ${pl.name}`); return json(res, 200, { ok: true }); }
      if (route === 'POST /api/admin/rule') {
        const r = cleanRule(body);
        const i = C.rules.findIndex(x => x.id === r.id);
        if (i >= 0) C.rules[i] = r; else C.rules.push(r);
        store.saveConfig();
        return json(res, 200, { ok: true, id: r.id });
      }
      if (route === 'POST /api/admin/rule/delete') { C.rules = C.rules.filter(r => r.id !== body.id); store.saveConfig(); return json(res, 200, { ok: true }); }
      if (route === 'POST /api/admin/settings') {
        const n = { ...s };
        if (body.retentionDays !== undefined) { n.retentionDays = fin(body.retentionDays, 1, 3650); if (n.retentionDays == null) throw new Error('keep history: 1-3650 days'); }
        if (body.tileUrl !== undefined) { const t = str(body.tileUrl, 300); if (!/^https?:\/\/[^\s"'<>]+$/.test(t) || !t.includes('{z}') || !t.includes('{x}') || !t.includes('{y}')) throw new Error('tile URL needs {z}, {x} and {y}'); n.tileUrl = t; }
        if (body.tileAttribution !== undefined) n.tileAttribution = str(body.tileAttribution, 200);
        if (body.tileAttributionUrl !== undefined) { const t = str(body.tileAttributionUrl, 300); if (t && !validUrl(t)) throw new Error('attribution link'); n.tileAttributionUrl = t; }
        if (body.maxZoom !== undefined) { n.maxZoom = fin(body.maxZoom, 1, 22); if (n.maxZoom == null) throw new Error('max zoom 1-22'); }
        if (body.publicUrl !== undefined) { const t = str(body.publicUrl, 200).replace(/\/+$/, ''); if (t && !/^https?:\/\/[a-z0-9.\-]+(:\d+)?$/i.test(t)) throw new Error('public address looks like https://places.example.com'); n.publicUrl = t; }
        if (body.timeZone !== undefined) { if (!validTz(body.timeZone)) throw new Error('unknown time zone'); n.timeZone = body.timeZone; }
        for (const [k, lo, hi] of [['maxAccuracy', 10, 2000], ['leaveMinutes', 1, 60], ['leaveMeters', 50, 5000], ['cooldownMinutes', 0, 1440], ['arriveMinutes', 0, 30], ['exitFactor', 1, 4], ['exitExtra', 0, 1000], ['tileCacheMB', 20, 20000]]) if (body[k] !== undefined) { n[k] = fin(body[k], lo, hi); if (n[k] == null) throw new Error(`${k}: ${lo}-${hi}`); }
        if (body.holidays !== undefined) {
          const list = (Array.isArray(body.holidays) ? body.holidays : String(body.holidays).split(/[\s,;]+/)).map(x => String(x).trim()).filter(Boolean);
          if (list.length > 200 || list.some(x => !/^\d{4}-\d{2}-\d{2}$/.test(x) || Number.isNaN(Date.parse(x + 'T00:00:00Z')))) throw new Error('holidays: dates like 2026-12-24, separated by spaces or commas');
          n.holidays = [...new Set(list)].sort();
        }
        if (body.mapStyle !== undefined) { if (!STYLES.includes(body.mapStyle)) throw new Error('map style: street, MapTiler Streets, satellite or hybrid'); n.mapStyle = body.mapStyle; }
        if (body.esriKey !== undefined) n.esriKey = str(body.esriKey, 400).replace(/[^A-Za-z0-9._\-~]/g, '');
        if (body.maptilerKey !== undefined) n.maptilerKey = str(body.maptilerKey, 200).replace(/[^A-Za-z0-9._\-~]/g, '');
        if (body.satellite !== undefined) {
          if (!SATELLITES.includes(body.satellite)) throw new Error('unknown satellite source');
          const k = PROVIDERS[body.satellite].key;
          if (k && !n[k]) throw new Error(`${PROVIDERS[body.satellite].name}: paste its key first`);
          n.satellite = body.satellite;
        }
        // MapTiler Streets (1.3) needs the MapTiler key: asked for without one it's refused; removing the key goes back to Street
        if (n.mapStyle === 'streets' && !n.maptilerKey) { if (body.mapStyle === 'streets') throw new Error('MapTiler Streets: paste the MapTiler key first'); n.mapStyle = 'street'; }
        if (body.tileCache !== undefined) n.tileCache = !!body.tileCache;
        if (body.demo !== undefined) n.demo = !!body.demo;
        if (body.discordWebhook !== undefined) { const t = str(body.discordWebhook, 500); if (t && !validUrl(t)) throw new Error('Discord webhook URL'); n.discordWebhook = t; }
        if (body.ntfyServer !== undefined) { const t = str(body.ntfyServer, 200).replace(/\/+$/, '') || 'https://ntfy.sh'; if (!validUrl(t)) throw new Error('ntfy server'); n.ntfyServer = t; }
        if (body.ntfyTopic !== undefined) { const t = str(body.ntfyTopic, 64); if (t && !/^[A-Za-z0-9_-]+$/.test(t)) throw new Error('ntfy topic: letters, digits, - and _'); n.ntfyTopic = t; }
        if (body.ntfyToken !== undefined) n.ntfyToken = str(body.ntfyToken, 200);
        if (body.familyInOwnTracks !== undefined) n.familyInOwnTracks = !!body.familyInOwnTracks;
        if (body.familyEditPlaces !== undefined) n.familyEditPlaces = !!body.familyEditPlaces;   // 1.5
        // 1.4: the weekly summary's day (-1 = off) and time
        if (body.summaryDay !== undefined) { const d = Number(body.summaryDay); if (!Number.isInteger(d) || d < -1 || d > 6) throw new Error('summary day: off or Sunday - Saturday'); n.summaryDay = d; }
        if (body.summaryTime !== undefined) { if (!HM_RE.test(body.summaryTime)) throw new Error('summary time looks like 18:00'); n.summaryTime = body.summaryTime; }
        C.settings = n; store.saveConfig();
        demoWorld();   // starts or stops the made-up family right away
        return json(res, 200, { ok: true });
      }
      if (route === 'POST /api/admin/summary') return json(res, 200, { ok: true, summary: viewSummary(makeSummary(), C.people, tz()) });   // 1.4: make it now
      if (route === 'POST /api/admin/test-push') {
        const r = await notifier.send({ kind: 'test', text: 'Hallow Places test: alerts reach this channel.' });
        return json(res, 200, r);
      }
      if (route === 'POST /api/admin/password') {
        if (!verifyPassword(String(body.old || ''), C.admin.hash)) throw new Error('current password is wrong');
        if (String(body.password || '').length < 10) throw new Error('use at least 10 characters');
        C.admin.hash = hashPassword(body.password); store.saveConfig(); sessions.dropWho('admin');
        return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, sessions.create('admin'), 30 * 86400) });
      }
    } catch (e) { return fail(res, 400, e.message); }
    return fail(res, 404, 'not found');
  }

  // ---- static files
  const PUB = path.join(HERE, 'public');
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
  const FILES = new Set(['index.html', 'app.js', 'map.js', 'status.js', 'app.css', 'icon.svg', 'icon-192.png', 'icon-512.png', 'manifest.webmanifest']);

  const server = http.createServer(async (req, res) => {
    let u;
    try { u = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
    try {
      if (u.pathname === '/pub' || u.pathname === '/pub/') return await handlePub(req, res);
      if (u.pathname.startsWith('/api/phone/')) return await handlePhone(req, res, u);
      if (u.pathname.startsWith('/api/')) return await handleApi(req, res, u);
      if (u.pathname === '/app' || u.pathname.startsWith('/app/')) return await handleApp(req, res, u);
      if (u.pathname === '/healthz') return json(res, 200, { ok: true, app: 'Hallow Places', version: VERSION, uptime: Math.round(process.uptime()) });
      if (u.pathname.startsWith('/tiles/')) {
        // the tile cache, for signed-in browsers only (also demo viewers) and the Hallow Places app with its phone token
        // (1.2) - never an open proxy
        const sess = sessions.get(cookie(req, 'hp_session'));
        if (!sess && req.headers.authorization) {
          if (pubFails.blocked(clientIp(req))) { res.writeHead(429, headers('text/plain; charset=utf-8')); return res.end(); }
          if (!phoneAuth(req)) return refuse(req, res);
        } else if (!sess || (sess.who === 'demo' && !demoOn())) { res.writeHead(401, headers('text/plain; charset=utf-8')); return res.end(); }
        const m = /^\/tiles\/([a-zA-Z]+)\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})$/.exec(u.pathname);
        if (!m || req.method !== 'GET' || S().tileCache === false) { res.writeHead(404, headers('text/plain; charset=utf-8')); return res.end(); }
        const r = await tileCache.get(m[1], Number(m[2]), Number(m[3]), Number(m[4]));
        if (r.status !== 200) { res.writeHead(r.status, headers('text/plain; charset=utf-8')); return res.end(); }
        res.writeHead(200, headers(r.type, { 'Cache-Control': 'private, max-age=86400' }));
        return res.end(r.body);
      }
      if (u.pathname.startsWith('/otrc/')) {
        const id = u.pathname.slice(6), d = downloads.get(id);
        if (!d || d.expires < now()) { downloads.delete(id); res.writeHead(410, headers('text/plain; charset=utf-8')); return res.end('This setup link has expired. Make a new one on the Hallow Places page.'); }
        downloads.delete(id);   // one use
        res.writeHead(200, headers('application/octet-stream', { 'Content-Disposition': `attachment; filename="${d.name}"` }));
        return res.end(d.text);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      const name = u.pathname === '/' || u.pathname === '/admin' || u.pathname === '/me' ? 'index.html' : u.pathname.slice(1);
      if (!FILES.has(name)) { res.writeHead(404, headers('text/plain; charset=utf-8')); return res.end('Not found'); }
      const body = await fs.promises.readFile(path.join(PUB, name)).catch(() => null);
      if (!body) { res.writeHead(404, headers('text/plain; charset=utf-8')); return res.end('Not found'); }
      res.writeHead(200, headers(TYPES[path.extname(name)] || 'application/octet-stream', { 'Cache-Control': 'no-cache' }));
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (e) {
      log('request error:', e.message);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    }
  });

  // ---- every minute: alerts that depend on time; every hour: retention and expired links
  const tick = () => {
    try { resumeExpired(); engine.tick(); } catch (e) { log('tick error:', e.message); }
    // 1.4: rings nobody picked up in time, and the weekly summary when it's due
    try { for (const rg of ringer.tick()) noteRing(rg); } catch (e) { log('ring error:', e.message); }
    try { const due = summaryDue(S(), store.state.summaryDate, now()); if (due) makeSummary(due); } catch (e) { log('summary error:', e.message); }
  };
  const sweep = () => {
    try { const n = store.sweep(S().retentionDays, localTime(now(), tz()).date); if (n) log(`retention: removed ${n} old day file(s)`); } catch (e) { log('retention error:', e.message); }
    for (const [k, d] of downloads) if (d.expires < now()) downloads.delete(k);
    // 1.4: what the weekly summary needs is kept no longer than the history (and at most 8 days); the last summary
    // itself goes once it's older than the retention
    try {
      const st = store.state, keep = now() - Math.min(8, S().retentionDays) * 86400000;
      st.events = (st.events || []).filter(e => e.ts >= keep);
      for (const [id, list] of Object.entries(st.pauses || {})) { st.pauses[id] = list.filter(x => x.to == null || x.to >= keep); if (!st.pauses[id].length) delete st.pauses[id]; }
      if (st.summary && st.summary.generated < now() - S().retentionDays * 86400000) st.summary = null;
      store.saveState();
    } catch (e) { log('summary retention error:', e.message); }
    try { const t = tileCache.trim(S().tileCacheMB || 500); if (t.removed) log(`tiles: trimmed ${t.removed} old tile(s) from the cache`); } catch (e) { log('tile cache error:', e.message); }
  };
  const t1 = setInterval(tick, opts.tickMs || 60000); t1.unref?.();
  const t2 = setInterval(sweep, opts.sweepMs || 3600000); t2.unref?.();
  sweep();
  server.on('close', () => { clearInterval(t1); clearInterval(t2); demo?.stop(); store.flush(); });
  demoWorld();

  return {
    server, store, engine, ringer, cfg, setupCode, tick, sweep, makeSummary,
    listen: (port = cfg.port, host = cfg.host) => new Promise(r => server.listen(port, host, () => r(server.address().port))),
    close: () => new Promise(r => { server.close(() => r()); server.closeAllConnections?.(); }),
  };
}

function validTz(z) { try { new Intl.DateTimeFormat('en', { timeZone: String(z) }); return true; } catch { return false; } }

// node server.js
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = config();
  const app = createServer(cfg);
  app.listen().then(p => console.log(`Hallow Places ${VERSION} on ${cfg.host}:${p}, data in ${cfg.dataDir}` + (app.store.config.settings.publicUrl ? ` (public address ${app.store.config.settings.publicUrl})` : '') + (cfg.demo || app.store.config.settings.demo ? ' - DEMO MODE: the map shows a made-up family (open the page and choose "Look at the demo")' : '')));
  const stop = () => app.close().then(() => process.exit(0));
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
