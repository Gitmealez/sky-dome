# App Review notes (draft)

Where: App Store Connect → Sky Dome: Satellite Sky Map → iOS App 1.0 → **App Review Information**.

- **Sign-in required:** No (leave unticked). The demo needs no account.
- **Contact information:** yours (name, phone, email). Apple only uses it to reach you about the review.
- **Notes:** paste the text below (limit 4,000 characters).
- **Attachment:** optional. A short screen recording of the live app on your dish would help if they ask for one.

## Notes (paste this)

```
Sky Dome is a companion app for Starlink dish owners who run the Sky Dome server on a Mac on the same network as their dish. The Mac reads the dish's local status and public satellite orbit data; the app shows it live: the satellite the dish is beaming to, the satellites overhead, the trees and roof that block the dish's view, and satellite passes worth looking up for.

The free, open-source server for the live mode, with setup steps: https://github.com/Gitmealez/sky-dome

HOW TO REVIEW (no account and no hardware needed)
1. Open the app. On the first screen, tap "Try the demo".
2. The demo runs on the device: a made-up backyard and dish at a park in Atlanta, with Starlink satellites moving overhead, computed from a snapshot of public orbit data bundled in the app.
3. Things to try:
- Drag to turn the dome, pinch to zoom, and tap any dot to see that satellite's name and the place on the ground right below it.
- 3D, Overhead and Horizon change the camera.
- Explore opens Tonight (passes), Trees & roof (blocked sky), Dish's day (a replay of the last 24 hours; "Save poster" opens the share sheet) and Alerts.
- Sky Finder (in Explore) draws the satellites and the dish's beam over the live camera view. It needs a real iPhone (camera and motion sensors).
- The antenna button at the top right opens the status panel; "Leave the demo" returns to the first screen.

LIVE MODE
The app pairs with the user's own server by scanning a QR code shown on the server's web page; the key is kept in the iPhone's Keychain. Apart from the 3D library (see OTHER), the app connects only to that server, over HTTPS. There is no Sky Dome account, no server run by us for user data, and no analytics or tracking.

PERMISSIONS
- Camera and motion: Sky Finder only. Nothing is recorded or sent.
- Location (while using the app): Sky Finder only, to find true north and to tell users when they are away from their dish. It never leaves the iPhone.
- Notifications: alerts about the user's own dish (dish offline and back, a launch train overhead, more sky blocked). Only asked for when the user's server is set up to send pushes through Apple's push service; never in the demo.
- Photos (add only): saving the day poster.

OTHER
- The 3D graphics library (three.js) loads from the jsDelivr CDN, so the demo needs an internet connection.
- Sky Dome is an independent project and is not affiliated with or endorsed by SpaceX or Starlink.
```

## Screenshots

`store/screenshots/`, 1206 × 2622 PNG (iPhone 18 Pro class, the "Dynamic Island, medium display" set Apple
requires), opaque RGB, demo only, status bar set to 9:41 with full battery. Suggested order:

1. `01-tracking.png`: the dome, beam to the tracked satellite, "Right now it's over Chattanooga, Tennessee"
2. `02-satellite-card.png`: a tapped satellite and the place right below it
3. `03-tonight.png`: Tonight's passes on the sky map
4. `04-trees-roof.png`: the skyline around the dish and the blocked-sky chart
5. `05-dish-day.png`: the dish's last 24 hours, replay and poster
6. `06-alerts.png`: alert choices and recent alerts
7. `07-overhead.png`: the whole sky from above

Retake them with `tools/make_demo.py` data from the same day if the app's look changes.
