# Sky Dome

A live 3D sky map for your Starlink dish. A small server on your Mac reads the dish's local status (no Starlink
account or subscription needed) and public satellite orbit data, then shows the satellite your dish is beaming to
right now, every satellite overhead, the trees and roof in the dish's way, tonight's visible passes and launch
trains, and rain fade over NEXRAD radar. Open it in a browser on the Mac, or on your iPhone with the free
**Sky Dome** app (App Store), which adds Sky Finder: the satellites drawn over your camera view.

Sky Dome is an independent project, not affiliated with or endorsed by SpaceX or Starlink. Starlink is a
trademark of SpaceX.

Made by [Hexxed](https://hexxed.us).

- [Privacy](https://gitmealez.github.io/sky-dome/privacy.html): no accounts, no analytics; everything stays
  on your Mac and your phone.
- Questions, bugs and ideas: in the app, tap the antenna button, then **Send feedback** (no account needed), or [open an issue](https://github.com/Gitmealez/sky-dome/issues/new/choose).

## Quick start

You need a Starlink dish whose local network your Mac can reach (the dish answers at `192.168.100.1`; with the
Starlink router that just works), Python 3.11 and [uv](https://docs.astral.sh/uv/).

```bash
git clone https://github.com/Gitmealez/sky-dome.git && cd sky-dome
uv venv -p python3.11 .venv && uv pip install -p .venv/bin/python -r requirements.txt
cp .env.example .env              # then set LAT, LON and ALT_M to where your dish is
.venv/bin/python scripts/make_token.py   # adds SKY_TOKEN to .env (the key the iPhone app uses)
./start.sh                        # open http://127.0.0.1:8000
```

Then, once, let it learn how your dish's map is turned (10 minutes, while the dish is online):

```bash
.venv/bin/python calibrate_frame.py --seconds 600
```

**iPhone:** install [Tailscale](https://tailscale.com) on the Mac and the iPhone (free; it gives the Mac a
private HTTPS address only your devices can reach), then on the Mac:

```bash
tailscale serve --bg --https=9443 http://127.0.0.1:8001
```

Put the address it prints in `.env` as `PUBLIC_URL` (for example `https://your-mac.your-tailnet.ts.net:9443`),
restart the server, open http://127.0.0.1:8000, tap ⚙ → *Show pairing code*, and scan it with the iPhone
Camera. No dish yet? The app has a demo: tap *Try the demo* on its first screen.

**Alerts:** the server keeps an alert log (dish offline, launch train overhead, more sky blocked) that the app
shows under Explore → Alerts. Phone notifications need an Apple push key that matches the app, so they only
work with an iPhone app you build yourself (see "Alerts setup" below).

## Run

`./start.sh` runs the server in the foreground. To keep it running, make it a login agent (a LaunchAgent plist
whose `ProgramArguments` is the full path to `start.sh`, with `KeepAlive` on). This copy's agent is
`com.otniel.starlink-sky`; it starts at login, restarts within seconds if it dies, and logs to
`logs/server.log` / `logs/server.err.log`.

```bash
launchctl kickstart -k gui/$(id -u)/com.otniel.starlink-sky   # restart (after code or .env changes)
launchctl bootout gui/$(id -u)/com.otniel.starlink-sky        # stop and unload until next login
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.otniel.starlink-sky.plist   # load again
```

One process (`serve.py`) listens on two loopback ports, so there is one dish poller:

| Port | Who | Auth |
|---|---|---|
| `127.0.0.1:8000` | this Mac's browser | none (loopback only) |
| `127.0.0.1:8001` | Tailscale Serve, for the iPhone app | `SKY_TOKEN`: `Authorization: Bearer` or the `sky_token` cookie, on every path including `/ws` and static files (`backend/auth.py`) |

Never bind beyond 127.0.0.1: the API returns the home coordinates and can reset the dish's map.

## The page

- **Story card** (top right; bottom on phones): what the dish is doing in plain words (tracking a named
  satellite, or hopping between them with a countdown to the next 15 s switch), plus Signal, satellites
  overhead, and Rain fade (beta). **Details** opens the engineer's readout (lock match, baseline, map,
  and DISPLAY: frame rate and p95 frame time, for checking smoothness on a device).
- **Views:** Satellites (the sky dome), Weather (rain fade over NEXRAD radar, with a timeline), Both.
  Cameras: 3D (turns slowly when idle; off in ⚙), Overhead, Horizon.
- `?` opens the "What you're looking at" guide (shown once on first visit). Tap or hover a satellite for its name,
  height, distance, direction, and the spot on Earth right below it ("over Andros, Bahamas", "over the Gulf of
  Mexico, about 240 km west of Fort Myers, Florida"); a dashed line drops from it to that spot on the floor map.
  The story card says the same for the satellite your dish is on.
- **Places on the ground** (`web/places.js`, toggle in ⚙): a small map on the dome floor with cities, islands and
  seas in their true directions from you. Distance is squeezed so each satellite sits right above the spot it's
  over (a ~550 km satellite's drop line is vertical), so nearby Florida, the Bahamas and Cuba get room and far
  places crowd the rim. Labels that would overlap a more important one hide as the view turns. The place list is
  built in (no map download) and covers everything a south-east US dish can see: satellites in your sky are
  always within ~1,600 km over the ground, so it never says France. Sky Finder shows the same places on the
  horizon with their distance. Hidden in the Weather view, whose radar map is true scale.
- Satellites move smoothly between the 2 s position updates (extrapolated, then eased), and the beam slides
  across a quick handoff. Rain readings are withheld while the clear-sky reference is still learning
  (~15 min after a restart), so a fresh start never shows false rain.
- Page files are served with `Cache-Control: no-cache` (revalidated by ETag), so the phone always gets the
  current script.

Keys: `1` Satellites, `2` Weather, `3` Both, `Space` play/pause the timeline, `L` back to live, `?` guide,
`E` Explore, `Esc` unpin / close.

## Explore (`web/explore.js`)

One button (✦ Explore) opens everything beyond the live dome:

- **Tonight:** satellites you might see with your eyes over the next 24 h: sunlit, at least 10° up, while
  your sky is dark (Sun below −6°). Fresh **launch trains** (launches in the last ~3 weeks, still flying in a
  tight string) are the naked-eye ones; *low flyers* and regular passes are faint (binoculars). Tap a pass to
  draw its path on the dome. Computed on the Mac every 30 min from the orbit data (`backend/passes.py`,
  1–2 s of numpy); the Sun position is an analytic formula, so nothing is downloaded and no location leaves
  the Mac. Fresh-launch orbits are the least certain: times can be minutes off.
- **Trees & roof:** how much of the sky your dish looks at is blocked, the worst directions, a 360°
  panorama, and the treeline drawn as walls on the dome (`backend/insights.py`). A daily summary goes to
  `data/sky_daily.jsonl`, so week-over-week growth shows after 7 days.
- **Dish's day:** switches and satellites seen, how often the beam showed, switches per hour, a fast replay of
  every beam position coloured by time of day, and a poster (PNG) to save or share. All counts are lower
  bounds: the dish only reveals its beam while it maps fresh sky. History now keeps ticks and handoffs for
  7 days (raw map writes for 1 day).
- **Alerts:** push notifications to the iPhone app, sent by this Mac straight to Apple (see below), with an
  on/off switch per kind and the log of what was sent (which also works without push).
- **Learn:** the whole fleet right now (in orbit, launched, came back down), space weather from NOAA SWPC
  (Kp now, the last week, a 3-day forecast, and why storms drag satellites down), the Starlinks coming down
  soonest with their next pass over you, eight short lessons each with a *Show me* that drives the dome or the
  globe, and **Guess the next satellite**: before each 15 s switch, tap the one you think the dish will pick
  (scores stay in the browser). `web/learn.js`, `web/game.js`.
- **Tonight** also shows the next Starlink launch with a countdown (The Space Devs' Launch Library 2, fetched
  at most every 3 h; free tier is 15 requests an hour) and the ISS, Tiangong and Hubble passes you could see.
- **Sky Finder** (iPhone app only): hold the phone up and the satellites, your dish's beam, the TV-satellite
  belt, blocked sky and the treeline are drawn over the camera, steered by the phone's motion sensors in a
  true-north frame. The Sun and Moon are marked so you can check the fit. The phone's location stays inside
  the page (true north, and a note when you're away from your dish).

## Earth view (🌍 Earth, key `4`)

Every Starlink on a globe (`web/globe.js`, `web/orbit.js`), moving in real time from circular orbits the Mac
fits to each satellite (`backend/fleet.py`). Colour by **shell** (found from the data: the densest ±10 km band
of at least 300 satellites per tilt), **life stage** (climbing, working, being lowered, coming down; from launch
age, height and a daily height log in `data/alt_history.json`) or **launch year**. Tap a satellite for its life
story: launch, age, orbits flown, distance travelled, where it is, and when it next passes over you; its orbital
plane and ground track are drawn. **+ Others** adds Amazon Kuiper, OneWeb, the space stations and Hubble
(`backend/others.py`; each CelesTrak group fetched at most every 12 h). The world map is Natural Earth via
world-atlas (`web/vendor/countries-110m.json`, ISC). The SATCAT (launch and decay dates) is fetched at most daily.

## Airplanes and helicopters (USB ADS-B receiver, or an online feed)

`backend/planes.py` reads the `aircraft.json` an ADS-B decoder writes and puts every plane with a position on
the dome (green: airliners and private planes, red: military, purple: unidentified, yellow: helicopters). With a receiver nothing is looked up online.

No receiver? Set `PLANES_ONLINE=1` in `.env` (off by default) and the Mac asks [adsb.fi](https://adsb.fi), a free feed for
personal, non-commercial use, what is flying around your area. It sends the area rounded to 0.1 degree (about 10 km),
never your exact spot, and only while a page is open or the "Something circling above you" alert is on. A connected
receiver always wins. **Explore → Above me** lists what is near you, with filters for helicopters, military and
unidentified aircraft. Aircraft with the transponder off, and most small drones, can't be seen either way.

1. Hardware: an RTL-SDR dongle for 1090 MHz (the FlightAware Pro Stick Plus has the 1090 MHz filter built in)
   and a 1090 MHz antenna, as high as you can put it (a window helps, outside is best).
2. Decoder: `brew install readsb`, then run it writing JSON into this project:
   `readsb --device-type rtlsdr --gain auto --write-json data/adsb --write-json-every 1 --quiet`
   (make it a login agent like `com.otniel.starlink-sky` once it works).
3. That's it: the server looks in `data/adsb/aircraft.json`, then `http://127.0.0.1:8080/data/aircraft.json`
   (dump1090's web server). Set `PLANES_SOURCE` in `.env` for anything else. Settings → Layers shows what it hears.

Kinds come from the transponder itself: military = readsb's flag or a US military ICAO address (AE0000-AFFFFF);
anonymous = no ICAO address of its own (`~` hex: TIS-B/ADS-R relays) or readsb's privacy flags (PIA, LADD).
Planes with the transponder off, and many ultralights and drones, send nothing: no receiver can see them.
Small private planes in the US often use 978 MHz (UAT) instead: a second dongle on 978 plus a UAT decoder
merged into readsb catches those.

## iPhone widget and Live Activity (app 1.1)

A Home Screen widget (small, medium) and a Lock Screen widget show satellites overhead, the dish's state,
blocked sky, the next passes you can see and the next launch, from `GET /api/widget` (no coordinates). When the
Mac can't be reached it shows the last answer with its time. In Tonight, tap a pass, then **Count down on my
Lock Screen** for a Live Activity (Lock Screen and Dynamic Island). The page shows that button only when the
app tells it it can (`window.__skyApp`), so 1.0 never sees it. The pairing moved to a keychain group the widget
shares (`ios/Shared/SharedPairing.swift`); 1.0's key item is copied there and deleted only once the copy reads back.

### Alerts setup (once)

Alerts go from this Mac to Apple's push service (APNs) and on to the phone; no other service is involved.
Apple only delivers a push signed with a key from the same developer team as the app, so this works with an
iPhone app you build yourself from `ios/` with your own team (the App Store app gets pushes only from its
developer's server; with yours, alerts stay in the Alerts list).

1. On developer.apple.com: *Certificates, IDs & Profiles → Keys → +*, tick **Apple Push Notifications
   service (APNs)**, continue, and download `AuthKey_<KEYID>.p8` (Apple lets you download it only once).
2. Move it into `secrets/` in this folder (gitignored, owner-only) and `chmod 600` it.
3. Restart the server. The key ID comes from the file name and the team ID from `SKY_TEAM` in
   `ios/local.env` (or set `APNS_KEY_ID` / `APNS_TEAM_ID` in `.env`). The key is never printed or committed.
4. In the iPhone app: *Explore → Alerts → Turn on alerts on this iPhone*. Registration only works through the
   paired tailnet port. *Send a test* checks the whole path.

Rules (`backend/alerts.py`): dish not answering for 5 min (not in the first 10 min after a server start; once
per outage, and once when it's back), a fresh launch train 20 min before it crosses your dark sky at 25°+,
blocked sky up 3+ points in a week (daytime only), and rain fade (beta, **off** until checked against real
rain). At most 8 pushes a day. Payloads carry no coordinates.

## iPhone app (`ios/`)

Sky Dome is a SwiftUI shell around this page (`WKWebView`) plus a native status screen from `/api/health`.
The phone reaches the Mac over Tailscale: `tailscale serve --bg --https=9443 http://127.0.0.1:8001`
(tailnet only, never Funnel; `tailscale serve --https=9443 off` removes it). The tailnet URL is
`PUBLIC_URL` in `.env`.

- **Pairing:** on the Mac, open http://127.0.0.1:8000, tap ⚙, then *Show pairing code*, and scan it with the
  iPhone Camera. The QR is a `skydome://pair?url=…&token=…` link; the app asks before pairing, keeps the
  key in the Keychain and sets it as a Secure, HttpOnly cookie for the page. `/api/pair` only answers on
  the loopback port. Rotate the key with `scripts/make_token.py --rotate`, restart, and pair again.
- **Build:** `ios/local.env` (gitignored; see `local.env.example`) holds the team ID and bundle prefix.
  `sh ios/build.sh --simulator <udid>` builds and launches in a Simulator, `sh ios/pair-simulator.sh <udid>`
  pairs it, `sh ios/build.sh --archive` makes a checked App Store archive of the last commit, and
  `--upload` also sends it to App Store Connect (needs the app's record there first).
- Away from home the phone needs the Tailscale app connected.
- **Demo mode** (App Review, screenshots, anyone without a dish): *Try the demo* on the first screen. The app
  bundles `web/` and serves it at `skydome-demo://app/` (`DemoSchemeHandler.swift`); `web/demo.js` then stands
  in for the server: the public Starlink orbits move live over a public park in Atlanta, and a made-up
  backyard and dish hop between satellites every 15 s. Tonight, Trees & roof and the dish's day come from
  `web/demo/data.json`, made by `.venv/bin/python tools/make_demo.py` with the server's own code (it refuses
  a spot within 300 km of the real dish; rerun it now and then to refresh the orbits). Nothing in the demo
  is captured from the live server. Try it in a browser at http://127.0.0.1:8000/?demo=1
  (`&madeup=1` keeps it on the made-up dish). The release
  checks in `build.sh` stop if the demo is missing or its spot is near the dish. No pushes in the demo.

- **On another website:** `web/` runs from any folder of a plain web host; every path in it is relative and
  three.js is included. `sh tools/make_embed.sh` checks it and copies it to `dist/sky-dome-embed/`. Point an
  iframe at `sky-dome/?embed=1`: the made-up dish only, no relay, no server requests, no first-run help or
  news banner. It pauses while scrolled out of view, and the wheel zooms only after a click.

## Setup facts

- Dish gRPC: `192.168.100.1:9200` (`DISH_ADDR`). With your own router in bypass mode, add a route to the dish,
  e.g. `sudo networksetup -setadditionalroutes "Ethernet" 192.168.100.1 255.255.255.255 <router IP>`.
- `.env` (gitignored; see `.env.example`): `LAT`, `LON`, `ALT_M`, `DISH_ADDR`, `SKY_TOKEN`, `PUBLIC_URL`.
- Python 3.11 venv via `uv` (`requirements.txt`). Three.js 0.170.0 is in `web/vendor/three` (MIT; no build step).

## Map calibration (`calibrate_frame.py`)

The obstruction map is a 123x123 polar plot around the dish boresight (`FRAME_UT`), theta linear to 80° at the edge.
`ned2dishQuaternion` maps dish->NED with dish +Z = boresight (verified against the reported boresight az/el).
The in-plane orientation is fitted against real satellites:

- Changed map cells with value >= 0.5 form beam tracks (low-value cells arrive in bursts at unrelated places).
- Each candidate orientation must explain each whole track with one Starlink satellite (SGP4 from CelesTrak,
  checked against Skyfield to 0.01°), with a single latency shared by all tracks.
- Pass check is a frozen test (no search): share of tracks uniquely matched vs 26 time-shifted null runs.

Result on 2026-12-12 (3 captures, 16 tracks): `rot180-linear-q`, latency 0 s, 69% of tracks matched at a median
0.97° (null mean 3%, max 19%). `scripts/fit_frame.py` runs a continuous rotation/scale/latency search that
independently landed on rot 180.0°, scale 1.00 in every capture.

```bash
.venv/bin/python calibrate_frame.py --seconds 600                     # capture + calibrate
.venv/bin/python calibrate_frame.py --replay data/calib_capture_*.json   # re-score saved captures
```

The dish's sky usage is shaped by local obstructions, so "where the dish looks" heuristics (centroid toward
`desiredBoresight`, GEO-belt avoidance) pointed the wrong way here and are printed as diagnostics only.

## Map resets

The dish only reports a beam position when it writes a sky cell it hasn't recorded yet, so beam tracks dry up
as the map fills. `POST /api/map/reset` snapshots the raw map plus our per-cell envelope to
`data/map_snapshots/` (newest 48 kept), then sends `dish_clear_obstruction_map`. The obstruction overlay
and the storm clear-cell gate use each cell's mean over every value the dish has written
(`data/sky_cells.npz`), so they survive resets and restarts. A single write is noisy: across the first reset,
24 of 32 cells that read obstructed came back fully clear, so a "best value ever" would drift to all-clear.
Auto reset is opt-in: set `AUTO_MAP_RESET=1` in `.env` (defaults: below 5 clear cells/min over 30 min,
at most once an hour; measured 2026-12-12: 3.8 → 36 cells/min and lock 6% → 44% of the time after one reset; tune with `AUTO_MAP_RESET_MIN_RATE` / `AUTO_MAP_RESET_MIN_HOURS`).
`scripts/track_stats.py <minutes>` reports clear cells/min, lock coverage and handoffs from history.

## Storm scanner

`signalQuality` dips in clear weather whenever the beam crosses trees or rooflines, so the clear-sky baseline is
kept per map cell (3x3 neighbourhood) and fade is only attributed to weather in cells the map knows are clear.
`POST /api/calibrate` (Tools → Calibrate Clear Sky) freezes the current per-cell baseline. Rain attribution is
unverified until the first real rain event.

## API

| | |
|---|---|
| `WS /ws` | live frames: dish telemetry, lock, beam, sparse cells, map events, overhead sats, storm sample, handoffs |
| `GET /api/health` | dish reachability, TLE age, overhead count, calibration, baseline |
| `GET /api/meta` | location, GEO arc, radar tile grid, transform |
| `GET /api/skymap` | every observed cell with az/el (obstruction overlay) |
| `GET /api/history?minutes=120` | ticks, map events, handoffs (SQLite; the timeline shows up to 6 h) |
| `GET /api/tonight` | visible passes and launch trains for the next 24 h, twilight times |
| `GET /api/constellation` | every Starlink's circular elements, shell, stage and launch (gzip, ~220 KB) |
| `GET /api/fleet` | fleet counts, shells, the coming-down watch list with next passes, recent reentries |
| `GET /api/sat/{norad}` | one satellite's life story and next passes over you |
| `GET /api/others` · `GET /api/others/elements` | ISS, Tiangong and Hubble passes; Kuiper, OneWeb, stations elements |
| `GET /api/spaceweather` | NOAA SWPC Kp now, last week, 3-day forecast, F10.7 |
| `GET /api/launches` | upcoming and recent Starlink launches (Launch Library 2) |
| `GET /api/widget` | the iPhone widget's summary |
| `GET /api/skyline` | blocked-sky share by direction, silhouette, panorama cells, daily history |
| `GET /api/fingerprint?hours=24` | beam positions, switches and satellites seen, per-hour counts |
| `GET /api/alerts` · `POST /api/alerts/prefs` · `POST /api/alerts/test` | alert switches, push status (yes/no), log |
| `POST /api/push/register` | the iPhone app's push token (tailnet port only) |
| `GET /api/radar/{z}/{x}/{y}.png?age=0..50` | IEM NEXRAD n0q tiles (5-min cache), RainViewer fallback |
| `POST /api/calibrate` | snapshot clear-sky baseline |
| `POST /api/frame` | manual ROT/FLIP override (`save: true` writes the calibration file) |
| `POST /api/map/reset` | snapshot, then clear the dish's obstruction map |
| `GET /api/pair` | iPhone pairing link + QR (loopback port only) |
