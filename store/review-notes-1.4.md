# App Review notes, 1.4

Paste into App Store Connect → iOS App 1.4 → App Review Information → Notes (limit 4,000).

```
Sky Dome is a companion app for Starlink dish owners who run the free Sky Dome server on a Mac on the same network as their dish. The Mac reads the dish's local status and public satellite orbit data; the app shows it live. Server, open source, with setup steps: https://github.com/Gitmealez/sky-dome

HOW TO REVIEW (no account, no hardware)
1. Open the app and tap "Try the demo". When the developer's own Starlink dish is online, the demo follows it live: the app reads a small public feed (the dish's area rounded to about 10 km, online, signal, the satellite it's on) from a relay and computes the sky itself. Otherwise it shows a made-up backyard and dish at a park in Atlanta. Satellites are real either way.
2. Explore (top bar) opens on "All": every feature as a tile. Things to try:
- Drag/pinch the dome; tap any dot for its name. Tap the card or the dome again to close it.
- Find (magnifier): search a Starlink number, ISS, Hubble, or an airplane callsign.
- Above me: aircraft near the dish, with filters. Made-up demo flights, or a short note while the demo follows the live dish. In live mode they come from the user's own Mac: a USB ADS-B receiver, or (off by default) the free adsb.fi feed, asked by the Mac for an area rounded to 10 km. The app itself never contacts adsb.fi.
- Sky later (in Tonight): a slider showing the predicted sky up to 12 hours ahead.
- Earth view (globe button): the whole constellation; tap a satellite for its story.
- Learn, Tonight, Trees & roof, Dish's day, Alerts, the guess game, Night vision (red screen).
- Sky Finder draws satellites and the dish's beam over the camera. Needs a real iPhone.
3. Widgets: add the Sky Dome widget (Home Screen or Lock Screen); in the demo it shows DEMO data. Tonight > a pass > "Live Activity" starts a countdown on the Lock Screen.
4. Siri / Shortcuts: "What's my Sky Dome tracking?" and "When's the next pass in Sky Dome?" (also in the Shortcuts app). They read the app's own last snapshot.
5. The antenna button (top right) opens the status panel; "Leave the demo" returns to the first screen.
6. Help and feedback (in that panel, and "Stuck? Send feedback" on the first screen): Bug / Idea / Other, the message, an optional email for a reply, and a list of exactly what is sent with it (app version, iOS version, iPhone model, demo or own dish). Sent only when the user taps Send, to the same Sky Dome relay, which deletes it once the developer collects it. "Rate Sky Dome" opens the App Store review page. The standard rating prompt may appear after about 3 minutes of use on 2 different days, once per version.
7. NEW IN 1.4: new colors throughout (app, widgets, Live Activity, icon), Reduce Motion support, larger tap areas, and a "Made by Hexxed" link to https://hexxed.us in the status panel. No new features, permissions or data collection.

LIVE MODE
Pairs with the user's own server by scanning a QR code on the server's web page; the key stays in the iPhone's Keychain (shared with the widget through an app group). Apart from the demo's public feed, the app connects only to that server over HTTPS. The demo feed is read-only; the app sends nothing about the user to it. The only thing the app ever sends the developer is feedback the user writes and chooses to send. No Sky Dome account, no server run by us for user data, no analytics or tracking.

PERMISSIONS
- Camera and motion: Sky Finder only. Nothing recorded or sent.
- Location (while using): Sky Finder only, for true north; never leaves the iPhone.
- Notifications: alerts about the user's own dish and passes, only when their server can send pushes; never in the demo.
- Photos (add only): saving the day poster.

OTHER
- The 3D library (three.js) is inside the app; nothing is loaded from a CDN. Without internet the demo shows the made-up dish.
- Not affiliated with or endorsed by SpaceX or Starlink.
```
