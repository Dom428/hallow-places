// The weekly family summary (1.4): once a week (Sunday evening by default; the admin picks the day and time or turns it
// off) the server sums up the past seven days for each person from what it already keeps - the history files, the
// alerts it sent and the pauses - and the web page and the Hallow Places app show it (the app as a notification).
// Nothing is guessed: time while someone's sharing was paused is shown as "paused", a gap of more than 3 hours without a
// fix counts for no Place, and days older than the history retention are simply not there (the summary says so).
// The format is shared with Hallow Places for Android (test/contract/summary.json).
import { distance } from './geo.js';
import { localTime } from './alerts.js';

export const SUMMARY_FORMAT = 1;
export const WEEK_MS = 7 * 86400000;
const GAP_S = 3 * 3600;            // longer without a fix: unknown, not "at a Place"
const MAX_KMH = 300;               // a jump faster than this is a bad fix, not a trip
const RULE_KINDS = ['arrive', 'leave', 'notLeft', 'notArrived', 'battery', 'noUpdate', 'stationary'];
export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// "45 min", "3 h 20 min", "2 d 3 h"
export function duration(minutes) {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  if (m < 1440) { const h = Math.floor(m / 60), r = m % 60; return r ? `${h} h ${r} min` : `${h} h`; }
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}
export const km = meters => Math.round(meters / 100) / 10;

// pause intervals [{ from, to }] (ms) cut to the window; an open one (to = null) runs to the window's end
export function clipPauses(list, from, to) {
  const out = [];
  for (const p of list || []) {
    const a = Math.max(from, p.from), b = Math.min(to, p.to ?? to);
    if (b > a) out.push({ from: a, to: b });
  }
  out.sort((x, y) => x.from - y.from);
  const merged = [];
  for (const p of out) { const l = merged[merged.length - 1]; if (l && p.from <= l.to) l.to = Math.max(l.to, p.to); else merged.push({ ...p }); }
  return merged;
}
// milliseconds of [a, b] that are not paused
function unpausedMs(a, b, pauses) {
  let ms = b - a;
  for (const p of pauses) { const x = Math.max(a, p.from), y = Math.min(b, p.to); if (y > x) ms -= y - x; }
  return Math.max(0, ms);
}
const crossesPause = (a, b, pauses) => pauses.some(p => p.from < b && p.to > a);

function placeOf(f, places) {
  let best = null;
  for (const pl of places) if (distance(f.lat, f.lon, pl.lat, pl.lon) <= pl.radius && (!best || pl.radius < best.radius)) best = pl;
  return best;
}

// one person's week from their fixes (any order), the alerts sent about them, the pauses, the Places and the battery line
export function personWeek({ fixes, events = [], pauses = [], places = [], from, to, maxAccuracy = 100, batteryLine = 15 }) {
  const fx = fixes.filter(f => !f.transition && Number.isFinite(f.lat) && Number.isFinite(f.lon) && f.tst * 1000 >= from && f.tst * 1000 <= to)
    .sort((a, b) => a.tst - b.tst);
  const good = fx.filter(f => !(f.acc > maxAccuracy));
  // time at each Place: between two good fixes at the same Place, less any paused time; a long gap is unknown
  const at = new Map();
  let prevPlace = null;
  for (let i = 0; i < good.length; i++) {
    const a = good[i], pa = placeOf(a, places);
    if (pa && (!prevPlace || prevPlace.id !== pa.id)) { const e = at.get(pa.id) || { ms: 0, visits: 0 }; e.visits++; at.set(pa.id, e); }
    prevPlace = pa;
    const b = good[i + 1];
    if (!b || !pa) continue;
    const dt = b.tst - a.tst;
    if (dt <= 0 || dt > GAP_S) { prevPlace = dt > GAP_S ? null : prevPlace; continue; }
    const pb = placeOf(b, places);
    if (pb && pb.id === pa.id) at.get(pa.id).ms += unpausedMs(a.tst * 1000, b.tst * 1000, pauses);
  }
  // distance: from an anchor that moves only when a fix is clearly away from it (GPS jitter while standing still
  // adds nothing); never across a pause, never a jump faster than MAX_KMH
  let meters = 0, anchor = null;
  for (const f of good) {
    if (!anchor) { anchor = f; continue; }
    if (crossesPause(anchor.tst * 1000, f.tst * 1000, pauses)) { anchor = f; continue; }
    const d = distance(anchor.lat, anchor.lon, f.lat, f.lon);
    if (d <= Math.max(50, f.acc || 0, anchor.acc || 0)) continue;
    const dt = f.tst - anchor.tst;
    if (dt > 0 && d / dt * 3.6 > MAX_KMH) continue;
    meters += d; anchor = f;
  }
  // battery-low events: dropping under the line while not charging, again only after charging or 5 points above it
  let low = false, batteryLow = 0;
  for (const f of fx) {
    if (!Number.isFinite(f.batt)) continue;
    const charging = f.bs === 2 || f.bs === 3;
    if (!low && f.batt < batteryLine && !charging) { low = true; batteryLow++; }
    else if (low && (charging || f.batt >= batteryLine + 5)) low = false;
  }
  const alerts = events.filter(e => e.ts >= from && e.ts <= to && RULE_KINDS.includes(e.kind)).length;
  const placesOut = places.filter(pl => at.has(pl.id)).map(pl => ({ id: pl.id, name: pl.name, minutes: Math.round(at.get(pl.id).ms / 60000), visits: at.get(pl.id).visits }))
    .sort((a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name));
  return { places: placesOut, distanceKm: km(meters), alerts, batteryLow, fixes: fx.length };
}

// the lines both the web page and the app show for a person (the app may also draw the numbers itself)
export function personLines(p, timeZone = 'UTC') {
  if (p.status === 'paused') return ['Sharing paused - nothing to show'];
  if (p.status === 'none') return ['Nothing shared this week'];
  const lines = [];
  lines.push(p.places.length ? p.places.map(x => `${x.name} ${duration(x.minutes)}`).join(', ') : 'No time at saved Places');
  lines.push(`${p.distanceKm} km travelled`);
  lines.push(`${p.alerts} alert${p.alerts === 1 ? '' : 's'}, ${p.batteryLow} low-battery time${p.batteryLow === 1 ? '' : 's'}`);
  if (p.paused.length) {
    const fmt = ms => { const t = localTime(ms, timeZone); return `${DAY_NAMES[t.dow].slice(0, 3)} ${t.hm}`; };
    lines.push(`Paused ${duration(p.pausedMinutes)} (${p.paused.slice(0, 3).map(x => `${fmt(x.from)} - ${fmt(x.to)}`).join(', ')}${p.paused.length > 3 ? ', ...' : ''})`);
  }
  return lines;
}

// the whole family's week. people: config people; readDay(id, date) -> fixes; events: [{ ts, person, kind }];
// pauses: { id: [{ from, to }] }; rules: for each person's battery line
export function familyWeek({ people, places, settings, readDay, events = [], pauses = {}, rules = [], now, id }) {
  const tz = settings.timeZone || 'UTC';
  const retention = settings.retentionDays || 30;
  const to = now, from = now - WEEK_MS;
  // dates (in the server's zone) the window touches; older than the retention they're gone anyway
  const dates = [];
  for (let t = from; ; t += 86400000) { const d = localTime(Math.min(t, to), tz).date; if (!dates.includes(d)) dates.push(d); if (t >= to) break; }
  const keptFrom = Date.parse(localTime(now, tz).date + 'T00:00:00Z') - retention * 86400000;
  const out = [];
  for (const p of people) {
    const ps = clipPauses([...(pauses[p.id] || []), ...(p.paused && p.pausedAt && !(pauses[p.id] || []).some(x => x.to == null) ? [{ from: p.pausedAt, to: null }] : [])], from, to);
    const pausedMs = ps.reduce((s, x) => s + x.to - x.from, 0);
    // the battery line: the lowest battery rule for them (the default rule's 15% when there's none)
    const lines = rules.filter(r => r.type === 'battery' && r.enabled !== false && (r.person === '*' || r.person === p.id)).map(r => r.below);
    const batteryLine = lines.length ? Math.min(...lines) : 15;
    const fixes = dates.flatMap(d => readDay(p.id, d));
    const w = personWeek({ fixes, events: events.filter(e => e.person === p.id), pauses: ps, places, from, to, maxAccuracy: settings.maxAccuracy || 100, batteryLine });
    const whole = !!p.paused || pausedMs >= to - from - 60000;
    const status = whole ? 'paused' : w.fixes === 0 ? 'none' : 'shared';
    const e = { id: p.id, name: p.name, tid: p.tid, color: p.color, status,
      paused: ps, pausedMinutes: Math.round(pausedMs / 60000),
      places: status === 'shared' ? w.places : [], distanceKm: status === 'shared' ? w.distanceKm : 0,
      alerts: status === 'paused' ? 0 : w.alerts, batteryLow: status === 'shared' ? w.batteryLow : 0 };
    if (status === 'paused') { e.paused = []; e.pausedMinutes = 0; }   // paused now: not even when
    e.lines = personLines(e, tz);
    out.push(e);
  }
  const sharing = out.filter(x => x.status === 'shared');
  const totalKm = km(sharing.reduce((s, x) => s + x.distanceKm * 1000, 0));
  const alerts = out.reduce((s, x) => s + x.alerts, 0);
  const headline = sharing.length
    ? `Your family's week: ${sharing.length} sharing, ${totalKm} km travelled, ${alerts} alert${alerts === 1 ? '' : 's'}`
    : "Your family's week: nothing shared";
  const lt = localTime(now, tz);
  return {
    format: SUMMARY_FORMAT, id: id || `wk-${lt.date}`, generated: now, from, to, timeZone: tz,
    days: Math.min(7, retention), limited: retention < 7, keptFrom: Math.max(from, keptFrom),
    headline, people: out,
  };
}

// what a viewer gets now: people who are paused right now (or gone) show only "paused" - never their week
export function viewSummary(sum, people, timeZone) {
  if (!sum) return null;
  const list = [];
  for (const e of sum.people) {
    const p = people.find(x => x.id === e.id);
    if (!p) continue;
    if (p.paused && e.status !== 'paused') {
      const x = { id: e.id, name: p.name, tid: p.tid, color: p.color, status: 'paused', paused: [], pausedMinutes: 0, places: [], distanceKm: 0, alerts: 0, batteryLow: 0 };
      x.lines = personLines(x, timeZone); list.push(x);
    } else list.push({ ...e, name: p.name, tid: p.tid, color: p.color });
  }
  return { ...sum, people: list };
}

// is it time for this week's summary? settings: summaryDay (-1 = off, 0 = Sunday ... 6), summaryTime "HH:MM"
export function summaryDue(settings, lastDate, now) {
  const day = settings.summaryDay ?? 0;
  if (day < 0 || day > 6) return null;
  const lt = localTime(now, settings.timeZone || 'UTC');
  const m = /^(\d{2}):(\d{2})$/.exec(settings.summaryTime || '18:00');
  const at = m ? Number(m[1]) * 60 + Number(m[2]) : 18 * 60;
  if (lt.dow !== day || lt.minutes < at || lastDate === lt.date) return null;
  return lt.date;
}
