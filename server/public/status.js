// The family status card (1.3): one calm line about the family, from what the server already knows - never guessed.
// Shared by the web page (app.js) and its tests; Hallow Places for Android has the same rules in core/FamilyStatus.kt.
//   1. your own sharing is paused            -> "Sharing paused"
//   2. a phone's battery is low now (<= 15%, not charging, updated in the last 6 h) -> "Ava's phone battery is at 9%"
//   3. the newest important alert of the last hour (hasn't left / hasn't arrived / no update / stays somewhere unknown),
//      unless it's over (a no-update alert with a newer update)                      -> its own text
//   4. a phone hasn't sent anything for 6 h  -> "No update from Leo for 7 h"
//   5. otherwise: "Everyone's where they should be" when everyone who shares is at a Place, else "All calm - no alerts"
// The avatars pulse softly for people whose phone sent an update in the last 5 minutes.
export const LOW_BATTERY = 15;
export const FRESH_MS = 5 * 60000;
export const STALE_MS = 6 * 3600000;
const IMPORTANT = ['notLeft', 'notArrived', 'noUpdate', 'stationary'];

export function familyStatus({ people = [], feed = [], now = Date.now(), me = null, mePaused = false, mePausedUntil = null }) {
  const sharing = people.filter(p => !p.paused && p.last);
  const ms = p => p.last.tst * 1000;
  const avatars = people.map(p => ({ id: p.id, name: p.name, tid: p.tid || p.name.slice(0, 2).toUpperCase(), color: p.color, paused: !!p.paused, waiting: !p.paused && !p.last, fresh: !p.paused && !!p.last && now - ms(p) <= FRESH_MS }));
  const parts = [];
  if (sharing.length) parts.push(`${sharing.length} sharing`);
  const at = new Map();
  for (const p of sharing) if (p.at) at.set(p.at, (at.get(p.at) || 0) + 1);
  for (const [name, n] of [...at].sort((a, b) => b[1] - a[1]).slice(0, 2)) parts.push(`${n} at ${name}`);
  const paused = people.filter(p => p.paused && p.id !== me).length;
  if (paused) parts.push(`${paused} paused`);
  const newest = sharing.length ? Math.max(...sharing.map(ms)) : null;
  const detail = parts.join(' · ');
  const out = (tone, headline, extra) => ({ tone, headline, detail: extra ?? detail, updated: newest, avatars });

  if (mePaused) return out('paused', 'Sharing paused', mePausedUntil ? `Nobody sees you until ${clock(mePausedUntil)}` : 'Nobody sees you until you resume');
  const low = sharing.filter(p => p.last.batt != null && p.last.batt <= LOW_BATTERY && p.last.bs !== 2 && p.last.bs !== 3 && now - ms(p) <= STALE_MS).sort((a, b) => a.last.batt - b.last.batt)[0];
  if (low) return out('warn', `${low.name}'s phone battery is at ${low.last.batt}%`);
  const alert = feed.filter(a => IMPORTANT.includes(a.kind) && now - a.ts <= 3600000).filter(a => {
    if (a.kind !== 'noUpdate') return true;
    const p = people.find(x => x.id === a.person);
    return !(p?.last && ms(p) > a.ts);
  }).sort((a, b) => b.ts - a.ts)[0];
  if (alert) return out('warn', alert.text);
  const stale = sharing.filter(p => now - ms(p) > STALE_MS).sort((a, b) => a.last.tst - b.last.tst)[0];
  if (stale) return out('warn', `No update from ${stale.name} for ${hours(now - ms(stale))}`);
  if (!people.length) return out('idle', 'Nobody is sharing yet', 'Add people on the Admin page, then set up their phones');
  if (!sharing.length) return out('idle', people.every(p => p.paused) ? 'Everyone has paused sharing' : "Waiting for the family's phones");
  if (sharing.every(p => p.at)) return out('ok', at.size === 1 && sharing.length > 1 ? `Everyone's at ${sharing[0].at}` : sharing.length === 1 ? `${sharing[0].name} is at ${sharing[0].at}` : "Everyone's where they should be");
  return out('ok', 'All calm - no alerts');
}

function hours(ms) {
  const h = Math.floor(ms / 3600000);
  return h >= 48 ? `${Math.floor(h / 24)} days` : `${h} h`;
}
function clock(ms) { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
