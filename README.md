# Hallow Places

**Private family location sharing on your own server - like Life360, but self-hosted, with smarter alerts.**

Part of the Hallow family. The phones run **Hallow Places for Android** (since 1.2) or the free, open-source
**[OwnTracks](https://owntracks.org)** app (iOS and Android); Hallow Places is the server, the map and the alerts. It runs in Docker on your NAS behind a Cloudflare Tunnel
(see [NAS-DEPLOY.md](NAS-DEPLOY.md)) and needs no npm packages - just Node's standard library.

![The family map: everyone's last position, a selected day's track, Places and the alerts list (made-up data)](docs/map-desktop-light.png)

## For families who know and agree - never covert

Hallow Places is for people who **know they are sharing and agreed to it**: parents and teenagers who talked it over,
partners, grandparents who want help. It is not for tracking anyone secretly, and it is built so it can't be used that
way quietly:

- Sharing needs the Hallow Places or OwnTracks app installed **on the person's phone**, set up with their own QR code,
  and the app shows that it is running. Nothing is hidden.
- Everyone with a sign-in has a **Me** page that says **exactly what is shared and with whom**: which details (position,
  accuracy, battery, speed, last update, the day's track, arrivals and departures), every name that can see them, the
  admin, where alerts about them go (Discord / ntfy), and how long history is kept.
- **Pause sharing** is one button. While paused, **nobody sees the person - not even the admin** - and nothing their
  phone sends is kept. **Only the person can resume.** (They can also pause in the Hallow Places app - also "hide for an hour", which ends by itself - or in
  OwnTracks.)
- **Delete my history** removes every saved position and every alert about them, at once. History older than the
  retention (30 days by default) is deleted automatically.

Tracking someone without their knowledge is wrong and in many places illegal. Don't use Hallow Places for it.

## What it does

- **The map** (any browser, phone-friendly, light and dark): everyone's last position with an accuracy circle, battery,
  speed and "last seen"; tap a person for their **track** of the day (or an earlier day within the retention); **Places**
  drawn as circles. The map renderer is written for Hallow Places (pan, pinch, wheel, double-click zoom).
- **Street, Satellite or Hybrid** - a switch on the map; the admin picks what new viewers see first. Street is
  OpenStreetMap (or any tile server you set), or **MapTiler Streets** with a free MapTiler key (1.3); the map follows
  light / dark (a dark street map at night) and the **status card** sums up the family in one line. Satellite needs **no key**: EOxCloudless 2024 (Sentinel-2, worldwide,
  about 10 m per pixel - streets and parks, not single houses; free for personal, non-commercial use with the credit
  shown) or USGS imagery (about 1 m, US only, public domain). For sharp imagery everywhere, paste a **free** Esri
  (ArcGIS Location Platform) or MapTiler key on the Admin page - the sign-up steps are right there. Hybrid adds place
  names and roads. Every map shows its sources' credits; the no-key tiles are **cached on the server** within each
  provider's terms (details and terms in [NAS-DEPLOY.md](NAS-DEPLOY.md#map-tiles-street-satellite-hybrid)).
- **Find my phone** (1.4) - **Ring** on a family member's card (the web map or Hallow Places for Android 1.4) makes
  their phone play a loud alarm sound for up to 30 s - on Android's alarm stream, so it sounds even on silent - with a
  full-screen notice saying who rang and a Stop button. Only members of the family can ring (not the admin account),
  once a minute per person, never someone who has paused sharing. The ring goes over the channel the phone already
  uses for updates (its feed / family checks and the replies to its positions) - no Firebase, no Google push. If the
  phone answers within a few seconds you see "Rang"; otherwise "Will ring when the phone next checks in (until 18:05)",
  and the ring expires after 5 minutes. Each phone has **Let family ring this phone** (on by default). Every ring and
  how it went is in the family's activity.
- **Weekly family summary** (1.4) - every Sunday at 18:00 (the admin can pick another day and time, or turn it off) the
  server sums up the past seven days from the history it already keeps: time at each saved Place, distance travelled,
  alerts and low-battery times for everyone. Times when someone paused sharing show as **paused** - never guessed - and
  someone paused right now shows nothing. Shown on the web page ("This week") and as a notification on the phones.
  It never reaches back further than the history retention.
- **Places from the phone** (1.5) - with **Family can edit shared places** on (Admin > Settings, on by default), the
  family adds, moves, resizes, renames and removes shared Places in Hallow Places for Android 1.9 - the same checks as
  the Admin page (a name, where, 25 m - 5 km). Every change is a line in the family's activity ("Ava added the Place
  School") and in the server log, and the phones get the new Places with their next update. Turn it off and only the
  Admin page can change Places.
- **Demo mode** - a made-up family moving along made-up routes, with made-up Places and alerts, clearly labelled
  DEMO, so you can see everything before any phone is set up. It runs in memory, is never saved or pushed, never mixes
  with real people, and is off unless you turn it on (`DEMO=1` or Admin > Demo mode). See [Try it](#try-it-now-demo-mode).
- **Smarter alerts** - the main reason to use it over Life360:
  - **Arrive / leave with GPS-jitter protection.** Fixes worse than 100 m are ignored (and don't move the pin while a
    good fix is recent); "arrived" needs 2 fixes inside or one fix whose accuracy is well inside, **and a dwell time**
    (1 minute by default) with nothing outside in between - so driving past a Place isn't an arrival; "left" needs fixes
    outside a larger **exit radius** (the hysteresis radius: 1.5 x the radius, at least +50 m - both adjustable) for 3
    minutes, or one fix clearly far away. A phone resting at the edge of home with GPS jitter never sends "left home /
    arrived home / left home". OwnTracks' own region events are used too, but **cross-checked** against the fix they
    come with.
  - **Rules**: "*hasn't left Home by 07:30*" and "*hasn't arrived at School by 08:45*" (on chosen weekdays), **battery
    under X%** per person (with an optional second, critical line), **no update for N hours** (phone off, flat or the
    app closed - the alert says what the battery was), **stays at an unknown place for N hours**, and arrive / leave
    for chosen people and Places.
  - **Schedules for arrive / leave**: weekdays, a time window and "not on holidays" (a list of dates under Settings) -
    "*tell me when Mia arrives at School, only on school days, 07:00-09:30*". The feed still shows every arrival.
  - **No spam**: each alert once (battery again only after charging or 5 points up; no-update again only after a new
    update, which the feed notes), and the same arrive / leave not again within the cool-down (15 minutes).
  - **Quiet hours per person**, on chosen days ("school nights"), over midnight: alerts about them still show in the
    app, but aren't pushed - unless the rule is marked **urgent**.
  - **Delivery**: the in-app **Alerts** list, a **Discord webhook** and/or **ntfy** (ntfy.sh or your own). The webhook
    URL and ntfy token are write-only on the Admin page and never logged.
- **Phone setup by QR code**: the Admin page (or the person's own Me page) shows a QR code with the OwnTracks
  configuration, plus *Open in OwnTracks* and a one-time `.otrc` download - the Hallow Places app for Android scans
  the same code. Places are sent to the phones as OwnTracks
  regions, and the family shows up in the OwnTracks app's own map too (optional).
- **Admin page**: people (sign-in, initials, colour, quiet hours, phones and tokens), Places (click the map), rules
  and their schedules, alert channels, history retention, the map (style, satellite source and keys, tile cache), demo
  mode, time zone, holidays and the arrive / leave tuning (accuracy limit, dwell, exit circle, leave time).

| | |
|---|---|
| ![Phone, dark](docs/map-phone-dark.png) | ![Me page: what is shared and with whom, pause, delete my history](docs/me-phone-dark.png) |

## Security and privacy

- **OwnTracks HTTP mode** with HTTP Basic: each phone has its own **long random token** (256 bits); the server keeps only
  its SHA-256, so it can't be read back. A new phone setup signs out the old phone. Failed phone sign-ins are limited per
  visitor. The Hallow Places app's own API (`/api/phone/`, 1.2) and the tile cache take the same phone token and the
  same limit; it never accepts a web cookie, and every POST needs the `X-Hallow` header.
- **Payload encryption** (on by default): the phone seals every message with OwnTracks' `encryptionKey` (libsodium
  **secretbox**, XSalsa20-Poly1305) on top of HTTPS. Node has no Salsa20, so Hallow Places has a small pure-JavaScript
  secretbox (`server/lib/secretbox.js`), tested against the NaCl reference vector, the RFC 8439 Poly1305 vector and
  Node's own ChaCha20-Poly1305. When encryption is on, unencrypted messages from that phone are dropped and the Admin
  page says so. Replies to the phone are sealed too.
- **Web sign-in**: per-person passwords and the admin password are **scrypt** hashes; sessions are random, HttpOnly,
  SameSite=Strict cookies; changing a password signs out other sessions; failed sign-ins are limited per visitor.
  The first admin password needs a one-time code from the server log.
- Strict Content-Security-Policy (no inline scripts), no framing, every POST needs a custom header (no cross-site forms).
- **Nothing leaves your server** except your alert pushes and map-tile requests (the server's own tile cache asks
  OpenStreetMap / EOX / USGS for tiles - just tile numbers, never who is where; keyed satellite sources are loaded by
  the browsers). Locations, tokens, passwords, the webhook and map keys are never written to the log.
- **Storage**: one append-only JSONL file per person per day in the Docker volume, deleted after the retention you
  choose; "delete my history" per person.
- Limits worth knowing: the admin runs the server and could read its files; the pause and consent features protect
  people from the app, not from someone with root on your NAS. Viewers see everyone who shares (no per-viewer
  circles in 1.0).

## Hallow Places for Android

**[Hallow Places for Android](https://github.com/Dom428/hallow-places-android)** (1.0) is the phone half, instead of
OwnTracks: scan the same setup QR code (or open the *Open in OwnTracks* link on the phone), and it shares in OwnTracks'
own protocol at `/pub` (sealed with the same encryption key), so Places arrive / leave, alerts and the web map work
exactly as with OwnTracks. With **1.2** on the server it also shows the **family map** (through this server's tile
cache), **alerts as notifications** (it checks the feed - no Google push), people's **day tracks**, **check-in**
("Ava checked in at Home"), **pause** and **hide for an hour**, and what is shared and with whom; with **1.5** the family can add and change shared Places from the app (1.9). No Google Play
services, no Google Maps. Updates for it come from this server: put the signed `latest.json` and APK into the data
volume's `app` folder (its `tools/publish-update.ps1` does that; see [NAS-DEPLOY.md](NAS-DEPLOY.md#the-android-apps-updates))
and new phones can download it from `/app/` (the setup dialog links to it).

## Hallow apps on the PC

- **Hallow Browser**: add the map as a **sidebar panel** - the **+** at the bottom of the sidebar rail (or Settings > Sidebar), then
  `https://places.hallowservices.com` (your address). It signs in like any site and stays signed in (up to 30 days
  without use; restarting the server signs everyone out).
- **Hallow Remote** can link to the map later (see the roadmap). There is no PC app to install: Hallow Places is a
  server plus a web page.

## Running it

See **[NAS-DEPLOY.md](NAS-DEPLOY.md)**: `docker compose up -d --build` on the NAS, a Cloudflare Tunnel route for
`places.<your domain>`, then set the admin password with the one-time code from `docker logs hallow-places`.

To try it on a PC: `cd server`, `ADMIN_PASSWORD=choose-a-password node server.js`, open `http://localhost:8080`.

### Try it now: demo mode

No NAS or phone needed - any PC with Node 20+ and the `server` folder (nothing to install):

```
cd server
DEMO=1 node server.js                 # PowerShell: $env:DEMO='1'; node server.js
```

Open `http://localhost:8080` and choose **Look at the demo**: four made-up people walk between four made-up Places
(in a public park, so no real home is shown), one phone's battery runs low every 40 minutes, one phone went quiet five
hours ago, one person has quiet hours - and the alerts list shows what each rule would have sent. Switch Street /
Satellite / Hybrid at the top left. Stop it with Ctrl+C; nothing of the demo is written to disk. On the NAS, demo mode
is `DEMO=1` in `.env` or Admin > Demo mode, and stays off unless you turn it on.

![Demo mode, Hybrid view: a made-up family, Places and alerts (test tiles stand in for the imagery)](docs/demo-desktop-hybrid.png)

Tests: `cd server && npm test` (129 unit tests: OwnTracks parsing, geofences and hysteresis with synthetic and replayed
GPS traces, the dwell time, exit circle and low-accuracy fixes, every alert rule, battery and critical battery, no
update, schedules and holidays, quiet hours on chosen days and urgent rules, de-duplication, auth, retention and
deletion, secretbox vectors, the QR encoder read back by an independent decoder, demo generation, the map styles,
attribution and the tile cache against a fake provider, the HTTP API, the Android app's phone API, pause with an end,
check-in, tiles with the phone token and app updates; 1.3: MapTiler Streets and dark maps, and the status card's
rules; 1.4: ringing - who may ring, the rate limit, delivery over the feed and /pub, the acks, expiry - and the weekly
summary - time at Places, distance, alerts, low batteries, paused times, retention, the schedule - plus the contract
files `test/contract/ring.json` and `summary.json` that Hallow Places for Android's tests check too; 1.5: Places from the app - the checks, the admin's switch, the feed line and log, rules removed with a Place, setWaypoints to the phones, the rate limit). `node test/integration.mjs` runs the server
with a fake OwnTracks phone replaying a made-up day, local stand-ins for Discord, ntfy and the street and satellite
tiles, and muted headless Edge at phone and desktop sizes in light and dark (the style switch and its credits, demo
mode; 1.4: a ring from one family member to another's phone and the weekly summary card); Edge is always killed afterwards and the run stops itself after 5 minutes. All places and positions in the tests
and pictures are made up (in the open Atlantic Ocean; the demo's in a public park).

## What's new

- **1.5** - **The family can edit shared Places from the phone.** Hallow Places for Android 1.9 adds, changes and
  removes Places (`POST /api/phone/place`, `/api/phone/place/delete`, with the phone's own token) when **Family can edit
  shared places** is on - Admin > Settings, on by default. The same checks as the Admin page (name up to 40 characters,
  a real position, a radius of 25 m - 5 km), no two Places with the same name, at most 100 Places and 20 changes per
  person in 10 minutes; a moved Place starts fresh (no false arrive / leave), removing one removes its rules. Each
  change is in the activity ("Ben renamed the Place School to High school") and the log; the phones get the new list
  with their next family check or position. Older apps and OwnTracks phones are unchanged.
- **1.4** - **Find my phone and a weekly family summary.** **Ring** on a family member's card (web map or Hallow Places
  for Android 1.4) plays a loud alarm-stream sound on their phone for up to 30 s, even on silent, with a full-screen
  notice saying who rang and a Stop button. It travels over the channel the phone already uses (no Firebase, no Google
  push): "Rang" when the phone answers, otherwise "Will ring when the phone next checks in" for 5 minutes. Family
  members only, once a minute, never someone who paused sharing; each phone can turn it off ("Let family ring this
  phone"); every ring is in the activity. The **weekly family summary** (Sunday 18:00 by default; Admin > Settings
  changes the day or turns it off): Places and time there, distance travelled, alerts and low-battery times per person,
  from the existing history and within its retention - paused times show as paused, never guessed. On the web page and
  as a phone notification.

  ![The weekly family summary on the web page (made-up family)](docs/summary-desktop-light.png)
- **1.3** - **A nicer map.** A **family status card** at the top of the family panel: everyone's avatar (a soft pulse
  for a phone that updated in the last few minutes) and one calm line from what the server knows - "Everyone's where
  they should be", "Ava's phone battery is at 9%", the newest important alert, or "Sharing paused". **Dark maps**: the
  map follows the page's light / dark look (or pick Light / Dark in the new map menu next to Street / Satellite /
  Hybrid); OpenStreetMap is tinted to a calm night map with no extra tiles. **MapTiler Streets** (light and its own dark
  tiles) joins the map menu when the admin has a free MapTiler key - not cached, like MapTiler Satellite. Markers, Place
  circles and track lines got their own colours and an outline for dark maps. CARTO's basemaps were checked and are
  not offered: they now need a key and may not be cached on a server (NAS-DEPLOY.md). Hallow Places for Android 1.3
  shows the same card and dark map.
- **1.2** - For **Hallow Places for Android**: a small API with the phone's own token (`/api/phone/family`, `feed`,
  `track`, `pause`, `checkin`, `hello`), **hide for an hour** (a pause that ends by itself; the Me page shows
  until when), **check-in** as a feed item and push ("Ava checked in at Home"), the **tile cache** for the app with the
  phone token, the phone's name and app version on the Admin page, and **app updates** from the data folder's `app`
  folder (`/app/latest.json`, the APK, and `/app/` for a new phone). The setup dialog mentions the app. OwnTracks
  phones work exactly as before.

- **1.1** - **Satellite and Hybrid maps** with a Street / Satellite / Hybrid switch: EOxCloudless and USGS with no key,
  Esri and MapTiler with a free key (sign-up steps on the Admin page, keys write-only), each source's credit shown, and a
  polite server-side tile cache. **Demo mode** (`DEMO=1` or Admin): a made-up family, Places and alerts, never saved or
  pushed. **Smarter alerts**: a dwell time before "arrived", an adjustable exit circle, inaccurate fixes don't move the
  pin; schedules for arrive / leave (weekdays, a time window, "not on holidays" - only on school days); quiet hours on
  chosen days and urgent rules; a critical battery line; "no update" says what the battery was, and the feed notes when
  the phone is back. Headless-Edge tests run muted and always clean up.
- **1.0.1** - Percentages read 45% instead of 45 %.
- **1.0** - First release: the OwnTracks HTTP endpoint (location, transition; other types accepted and ignored) with
  per-phone tokens and payload encryption (pure-JS secretbox); the map web app with its own tile renderer, tracks,
  Places, light / dark and a phone layout; arrive / leave with hysteresis and cross-checked phone region events; rules
  (hasn't left / hasn't arrived by, battery, no update, stationary at an unknown place); quiet hours and de-duplication;
  Discord webhook, ntfy and the in-app feed; phone setup QR codes and one-time `.otrc` links; the Me page with what's
  shared and with whom, pause / resume and delete my history; the Admin page; JSONL history with retention; Docker,
  NAS-DEPLOY.md and deploy-nas.mjs.

## Credits

OwnTracks is a separate open-source project (owntracks.org). Map data in the default tiles: (c) OpenStreetMap
contributors. MapTiler Streets (with your key): (c) MapTiler (c) OpenStreetMap contributors. Satellite imagery: EOxCloudless 2024 by EOX IT Services GmbH (contains modified Copernicus Sentinel data
2024, CC BY-NC-SA 4.0); USGS The National Map orthoimagery (public domain); Esri World Imagery and MapTiler only with
your own keys, under their terms.
