// Find my phone: ring it (1.4). A family member presses "Ring" on someone's card (web page or the Hallow Places app);
// the ring waits on the server and travels to that person's phone over the channel the app already uses to hear from
// the server - its feed / family checks (/api/phone/feed, /api/phone/family) and the replies to its positions (/pub) -
// no Google push, no Firebase. The phone plays a loud alarm-stream sound for up to 30 s with a full-screen "Ben is
// ringing this phone" and a Stop button, then says so (POST /api/phone/ring/ack). The sender hears "Rang" when the phone
// answered within a few seconds, otherwise "Will ring when the phone next checks in" until the ring expires.
// Rules: only people of this family (not the admin account, not demo viewers); the phone's own setting "Let family ring
// this phone" (on by default, reported by the app) must allow it; nobody rings someone who has paused sharing (except
// themselves); once a minute per sender. Every ring goes to the family's activity (the feed).
// The format is shared with Hallow Places for Android (test/contract/ring.json).
import crypto from 'node:crypto';

export const RING_FORMAT = 1;
export const RING_SECONDS = 30;        // how long the phone rings at most
export const RING_EXPIRES_MIN = 5;     // a ring nobody picked up by then is dropped
export const RING_RATE_S = 60;         // once a minute per sender

const APP_RE = /^Hallow Places for Android (\d+)\.(\d+)/;
/** a device that can ring: the Hallow Places app 1.4+ that said "ring: true" in its hello */
export const deviceCanRing = d => !!d && d.ring === true;
export const deviceKnowsRing = d => { const m = APP_RE.exec(d?.app || ''); return !!m && (Number(m[1]) > 1 || Number(m[2]) >= 4) && typeof d.ring === 'boolean'; };

// the ring message the phone gets (in feed / family as rings[], in /pub replies as {_type:'cmd', action:'hallowRing', ring})
export const ringMessage = r => ({ format: RING_FORMAT, id: r.id, from: r.from, fromName: r.fromName, to: r.to, ts: r.ts, expires: r.expires, seconds: RING_SECONDS });

export function createRinger({ state, now = () => Date.now(), onChange = () => {}, waitMs = 12000 }) {
  state.rings ||= [];
  const waiters = new Map();   // ring id -> resolve, while the sender's request waits for the phone

  const pendingFor = pid => state.rings.filter(r => r.to === pid && r.status === 'waiting' && r.expires > now()).map(ringMessage);

  // checks only (who may ring whom); returns { code, error } or null
  function refuse(sender, target) {
    if (!sender) return { code: 403, error: 'Only family members can ring a phone - sign in as yourself' };
    if (!target) return { code: 400, error: 'no such person' };
    const self = sender.id === target.id;
    if (target.paused && !self) return { code: 409, error: `${target.name} has paused sharing, so their phone can't be rung` };
    const devs = target.devices || [];
    if (devs.some(deviceCanRing)) return null;
    if (devs.some(deviceKnowsRing)) return { code: 403, error: `${self ? 'Your' : target.name + "'s"} phone doesn't let the family ring it (Settings > Let family ring this phone)` };
    return { code: 409, error: `${self ? 'Your' : target.name + "'s"} phone needs Hallow Places for Android 1.4 or newer to ring` };
  }

  function create(sender, target) {
    const t = now();
    const r = { id: 'rg-' + crypto.randomBytes(6).toString('hex'), from: sender.id, fromName: sender.name, to: target.id, toName: target.name, ts: t, expires: t + RING_EXPIRES_MIN * 60000, status: 'waiting', feedId: null };
    state.rings.push(r);
    onChange();
    return r;
  }

  // the sender's request waits a little for the phone to answer
  function waitFor(r, ms = waitMs) {
    if (r.status !== 'waiting') return Promise.resolve(r);
    return new Promise(resolve => {
      const timer = setTimeout(() => { waiters.delete(r.id); resolve(r); }, ms);
      timer.unref?.();
      waiters.set(r.id, () => { clearTimeout(timer); waiters.delete(r.id); resolve(r); });
    });
  }

  // the phone says what happened: rang | stopped | refused. Returns the ring or null
  function ack(pid, id, what) {
    const r = state.rings.find(x => x.id === id && x.to === pid);
    if (!r || !['rang', 'stopped', 'refused'].includes(what)) return null;
    if (r.status === 'waiting' || (r.status === 'rang' && what === 'stopped')) {
      if (what === 'rang' && r.expires <= now()) return r;   // too late
      r.status = what; r[what + 'At'] = now();
      onChange();
      waiters.get(r.id)?.();
    }
    return r;
  }

  // every minute: rings nobody picked up expire; old ones are forgotten after an hour. Returns the newly expired
  function tick() {
    const t = now(), out = [];
    for (const r of state.rings) if (r.status === 'waiting' && r.expires <= t) { r.status = 'expired'; out.push(r); waiters.get(r.id)?.(); }
    const before = state.rings.length;
    state.rings = state.rings.filter(r => t - r.ts < 3600000);
    if (out.length || state.rings.length !== before) onChange();
    return out;
  }

  function forget(pid) { state.rings = state.rings.filter(r => r.to !== pid && r.from !== pid); onChange(); }

  return { refuse, create, waitFor, ack, tick, forget, pendingFor, get rings() { return state.rings; } };
}
