#!/bin/sh
# Build Sky Dome for iPhone.
#
#   sh ios/build.sh --simulator <device-udid>   build, install and launch in that iOS Simulator
#   sh ios/build.sh --archive                   signed App Store archive of the last commit, checked
#   sh ios/build.sh --upload                    the same, then upload to App Store Connect (TestFlight)
#
# Team ID and bundle prefix come from ios/local.env (gitignored). The server address and key are
# never built in: the phone gets them by pairing (QR on the Mac page) and keeps the key in its Keychain.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/.." && pwd)"
. "$here/local.env"
: "${SKY_TEAM:?set SKY_TEAM in ios/local.env}"
: "${SKY_BUNDLE_PREFIX:?set SKY_BUNDLE_PREFIX in ios/local.env}"
mode="${1:-}"
bundle="$SKY_BUNDLE_PREFIX.skydome"
mkdir -p "$here/build"

case "$mode" in
--simulator)
    dev="${2:?device udid (xcrun simctl list devices booted)}"
    cd "$here" && xcodegen --quiet
    xcodebuild -project SkyDome.xcodeproj -scheme SkyDome -configuration Debug \
        -destination "platform=iOS Simulator,id=$dev" -derivedDataPath build/sim \
        SKY_BUNDLE_PREFIX="$SKY_BUNDLE_PREFIX" build > build/sim.log 2>&1 \
        || { grep -E "error:" build/sim.log | head -20; echo "simulator build failed — see ios/build/sim.log"; exit 1; }
    app="build/sim/Build/Products/Debug-iphonesimulator/SkyDome.app"
    xcrun simctl install "$dev" "$app"
    xcrun simctl launch "$dev" "$bundle" >/dev/null
    echo "installed and launched Sky Dome on $dev"
    ;;
--archive|--upload)
    commit="$(git -C "$repo" rev-parse --short HEAD)"
    git -C "$repo" diff --quiet HEAD -- ios web || echo "note: uncommitted changes aren't in this build; it's $commit as committed"
    out="$here/build/release"; work="$out/checkout"
    mkdir -p "$out"
    git -C "$repo" worktree remove --force "$work" 2>/dev/null || rm -rf "$work"
    git -C "$repo" worktree add --detach --quiet "$work" HEAD
    trap 'git -C "$repo" worktree remove --force "$work" 2>/dev/null || true' EXIT
    cp "$here/local.env" "$work/ios/local.env"
    cd "$work/ios" && xcodegen --quiet
    build="$(date -u +%Y%m%d%H%M)"
    archive="$out/SkyDome-$commit-$build.xcarchive"
    xcodebuild archive -project SkyDome.xcodeproj -scheme SkyDome -configuration Release \
        -destination 'generic/platform=iOS' -archivePath "$archive" -allowProvisioningUpdates \
        DEVELOPMENT_TEAM="$SKY_TEAM" SKY_BUNDLE_PREFIX="$SKY_BUNDLE_PREFIX" CURRENT_PROJECT_VERSION="$build" \
        > "$out/archive.log" 2>&1 || { grep -E "error:" "$out/archive.log" | head -20; echo "archive failed — see ios/build/release/archive.log"; exit 1; }
    app="$archive/Products/Applications/SkyDome.app"
    # What ships is what's inside: check it, not the source.
    [ -f "$app/PrivacyInfo.xcprivacy" ] || { echo "STOP: no privacy manifest in the app"; exit 1; }
    [ -f "$app/Assets.car" ] || { echo "STOP: no asset catalog (icon) in the app"; exit 1; }
    # The real server host, key and home coordinates must never be built in (read from .env, never printed).
    if ! "$repo/.venv/bin/python" - "$repo/.env" "$app" <<'PY'
import pathlib, re, sys
from urllib.parse import urlparse
env = pathlib.Path(sys.argv[1]).read_text()
val = lambda k: (re.search(rf"^{k}=(\S+)", env, re.M) or [None, ""])[1]
needles = [urlparse(val("PUBLIC_URL")).hostname or "", val("SKY_TOKEN"), val("LAT")[:7], val("LON")[:7], "192.168.100.1"]
for f in pathlib.Path(sys.argv[2]).rglob("*"):
    if f.is_file() and any(n and n.encode() in f.read_bytes() for n in needles):
        sys.exit(3)
sys.exit(0)   # clean; any other exit (found, or the check itself crashing) stops the release
PY
    then echo "STOP: the app bundle contains the server host, key, coordinates or dish address (or the check failed)"; exit 1; fi
    [ "$(/usr/libexec/PlistBuddy -c 'Print ITSAppUsesNonExemptEncryption' "$app/Info.plist")" = "false" ] || { echo "STOP: encryption flag missing"; exit 1; }
    # The demo (App Review needs it) must be inside, and its made-up spot far from the real dish (.env, never printed).
    { [ -f "$app/web/demo/data.json" ] && [ -f "$app/web/demo.js" ]; } || { echo "STOP: the demo page is missing from the app"; exit 1; }
    "$repo/.venv/bin/python" - "$repo/.env" "$app/web/demo/data.json" <<'PY' || { echo "STOP: the demo spot is near the real dish (or the check failed)"; exit 1; }
import json, math, pathlib, re, sys
env = pathlib.Path(sys.argv[1]).read_text()
lat, lon = (float(re.search(rf"^{k}=(\S+)", env, re.M)[1]) for k in ("LAT", "LON"))
m = json.loads(pathlib.Path(sys.argv[2]).read_text())["meta"]
p1, p2, dl = map(math.radians, (lat, m["lat"], m["lon"] - lon))
km = 6371 * math.acos(min(1.0, math.sin(p1) * math.sin(p2) + math.cos(p1) * math.cos(p2) * math.cos(dl)))
sys.exit(0 if km >= 300 else 3)
PY
    # Alerts and Sky Finder: the push entitlement and every permission prompt's wording must be inside.
    codesign -d --entitlements :- "$app" 2>/dev/null | grep -q "aps-environment" || { echo "STOP: no push entitlement in the app"; exit 1; }
    # 1.1: the widget and Live Activity ride inside the app, and both read the pairing from one shared keychain group.
    appex="$app/PlugIns/SkyDomeWidgets.appex"
    [ -d "$appex" ] || { echo "STOP: the widget extension is missing from the app"; exit 1; }
    [ -f "$appex/PrivacyInfo.xcprivacy" ] || { echo "STOP: no privacy manifest in the widget"; exit 1; }
    [ "$(/usr/libexec/PlistBuddy -c 'Print NSSupportsLiveActivities' "$app/Info.plist" 2>/dev/null)" = "true" ] || { echo "STOP: Live Activities key missing"; exit 1; }
    [ "$(/usr/libexec/PlistBuddy -c 'Print CFBundleVersion' "$appex/Info.plist")" = "$build" ] || { echo "STOP: the widget's build number doesn't match the app's"; exit 1; }
    for b in "$app" "$appex"; do
        codesign -d --entitlements :- "$b" 2>/dev/null | grep -q "skydome.shared" || { echo "STOP: shared keychain group missing from $(basename "$b")"; exit 1; }
        /usr/libexec/PlistBuddy -c 'Print SkyKeychainGroup' "$b/Info.plist" 2>/dev/null | grep -q '^[A-Z0-9]\{10\}\..*skydome\.shared$' || { echo "STOP: SkyKeychainGroup not filled in for $(basename "$b")"; exit 1; }
    done
    # iPhone only: an iPad build needs all four orientations, and App Store Connect refuses it otherwise.
    [ "$(/usr/libexec/PlistBuddy -c 'Print UIDeviceFamily' "$app/Info.plist" | grep -c '^ *[0-9]')" = "1" ] || { echo "STOP: the app is built for more than iPhone"; exit 1; }
    for key in NSCameraUsageDescription NSMotionUsageDescription NSLocationWhenInUseUsageDescription NSPhotoLibraryAddUsageDescription; do
        /usr/libexec/PlistBuddy -c "Print $key" "$app/Info.plist" >/dev/null 2>&1 || { echo "STOP: $key missing from Info.plist"; exit 1; }
    done
    version="$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Info.plist")"
    echo "archived Sky Dome $version ($build) from $commit: $archive"
    [ "$mode" = "--upload" ] || exit 0
    cat > "$out/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>method</key><string>app-store-connect</string>
    <key>destination</key><string>upload</string>
    <key>teamID</key><string>$SKY_TEAM</string>
    <key>signingStyle</key><string>automatic</string>
    <key>manageAppVersionAndBuildNumber</key><false/>
    <key>uploadSymbols</key><true/>
</dict>
</plist>
PLIST
    xcodebuild -exportArchive -archivePath "$archive" -exportOptionsPlist "$out/ExportOptions.plist" \
        -exportPath "$out/export" -allowProvisioningUpdates > "$out/upload.log" 2>&1 \
        || { echo "upload failed — see ios/build/release/upload.log"; exit 1; }
    rm -f "$out/ExportOptions.plist"
    echo "uploaded Sky Dome $version ($build); it shows in TestFlight after Apple's processing (usually 5–30 minutes)"
    ;;
*)
    sed -n '2,8p' "$0"; exit 1 ;;
esac
