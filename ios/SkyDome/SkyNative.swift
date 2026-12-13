import ActivityKit
import AVFoundation
import CoreLocation
import CoreMotion
import SwiftUI
import UserNotifications
import WebKit

/// What the page can ask the app to do (window.webkit.messageHandlers.skydome.postMessage):
///   push-enable  ask iOS for notifications, then register this iPhone's push token with your Mac
///   share        hand the poster image to the share sheet (Save Image, AirDrop, Messages…)
///   ar-start     Sky Finder: camera behind a transparent page, phone attitude streamed into it
///   ar-stop
///   activity-start  count a pass down on the Lock Screen (a Live Activity; 1.1 and later)
///   haptic       a light tap: "switch" (the dish moved to a new satellite) or "pass" (a pass you picked is starting)
///   red          night vision: tint Sky Finder's camera red too (the page tints itself)
/// Your location, used for true north and the "you're away from your dish" note, goes only into the
/// page on this iPhone; the page never sends it anywhere.
@MainActor @Observable
final class SkyNative: NSObject {
    static let shared = SkyNative()

    @ObservationIgnored weak var web: WKWebView?
    @ObservationIgnored var store: DomeStore?
    private(set) var arActive = false
    private(set) var red = false
    @ObservationIgnored private let tap = UIImpactFeedbackGenerator(style: .light)
    @ObservationIgnored private let done = UINotificationFeedbackGenerator()
    @ObservationIgnored let camera = CameraFeed()
    @ObservationIgnored private let motion = CMMotionManager()
    @ObservationIgnored private let location = CLLocationManager()
    @ObservationIgnored private var convention = 0          // 0 unknown, 1 rows = device axes, 2 columns
    @ObservationIgnored private var trueNorth = false
    @ObservationIgnored private var lastSentLocation: CLLocation?
    @ObservationIgnored private var pushAsked = false
    @ObservationIgnored private var lastSample = Date.distantPast
    @ObservationIgnored private var forceMagnetic = false

    override init() {
        super.init()
        location.delegate = self
        location.desiredAccuracy = kCLLocationAccuracyKilometer
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { SkyNative.endFinishedActivities() }
        }
        Self.endFinishedActivities()
    }

    // MARK: page -> app
    func handle(_ body: Any, from host: String?) {
        let ours = store?.showsDemo == true ? DomeStore.demoURL.host : store?.serverURL?.host
        guard let host, host == ours,                                       // only our own dome page may ask
              let m = body as? [String: Any], let type = m["type"] as? String else { return }
        let demo = store?.showsDemo == true                                 // no server to send pushes in the demo
        switch type {
        case "push-enable": if !demo { Task { await enablePush() } }
        case "push-status": if !demo { Task { await pushStatus() } }
        case "share": share(m)
        case "ar-start": startFinder()
        case "ar-stop": stopFinder(notifyPage: false)
        case "activity-start": startActivity(m)
        case "haptic":
            guard UIApplication.shared.applicationState == .active else { return }
            if (m["style"] as? String) == "pass" { done.notificationOccurred(.success) } else { tap.impactOccurred(intensity: 0.7) }
        case "red": red = (m["on"] as? Bool) == true
        default: break
        }
    }

    private func call(_ fn: String, _ obj: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: obj), let json = String(data: data, encoding: .utf8) else { return }
        web?.evaluateJavaScript("window.\(fn) && window.\(fn)(\(json))", completionHandler: nil)
    }

    // MARK: Live Activity
    private func startActivity(_ m: [String: Any]) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { call("__skyNative", ["type": "activity", "state": "off"]); return }
        func num(_ k: String) -> Double? { (m[k] as? NSNumber)?.doubleValue }
        func str(_ k: String, _ max: Int) -> String { String(((m[k] as? String) ?? "").prefix(max)) }
        guard let s = num("start"), let e = num("end"), e > Date().timeIntervalSince1970, e >= s,
              e < Date().timeIntervalSince1970 + 8 * 3600 else {          // iOS ends a Live Activity after 8 hours
            call("__skyNative", ["type": "activity", "state": "error", "detail": "that pass is over or too far ahead"]); return
        }
        let attrs = PassAttributes(name: str("name", 40).isEmpty ? "Satellite pass" : str("name", 40), kind: str("kind", 12),
                                   start: Date(timeIntervalSince1970: s), end: Date(timeIntervalSince1970: e),
                                   maxEl: Int(num("max_el") ?? 0), from: str("from", 12), to: str("to", 12), created: Date())
        for a in Activity<PassAttributes>.activities { Task { await a.end(nil, dismissalPolicy: .immediate) } }   // one at a time
        do {
            _ = try Activity.request(attributes: attrs, content: .init(state: .init(), staleDate: attrs.end), pushType: nil)
            call("__skyNative", ["type": "activity", "state": "started"])
        } catch {
            call("__skyNative", ["type": "activity", "state": "error", "detail": error.localizedDescription])
        }
    }

    /// Nothing can end a Live Activity in the background without push, so tidy up whenever the app opens.
    static func endFinishedActivities() {
        for a in Activity<PassAttributes>.activities where a.attributes.end < Date() {
            Task { await a.end(nil, dismissalPolicy: .immediate) }
        }
    }

    // MARK: push
    private func enablePush() async {
        let center = UNUserNotificationCenter.current()
        do {
            guard try await center.requestAuthorization(options: [.alert, .sound, .badge]) else {
                call("__skyNative", ["type": "push", "state": "denied"]); return
            }
            pushAsked = true
            UIApplication.shared.registerForRemoteNotifications()
        } catch {
            call("__skyNative", ["type": "push", "state": "error", "detail": error.localizedDescription])
        }
    }

    /// Whether THIS iPhone is the one registered with the dome it's paired to (the page only knows a count).
    private func pushStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        let registered = UserDefaults.standard.string(forKey: "pushRegisteredHost") == store?.serverURL?.host
        let auth: String
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral: auth = "authorized"
        case .denied: auth = "denied"
        default: auth = "notDetermined"
        }
        call("__skyNative", ["type": "push-status", "registered": registered && store?.serverURL != nil, "auth": auth])
    }

    /// Tokens can change (restore, reinstall): refresh quietly on every launch once allowed.
    func refreshPushIfAllowed() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        if settings.authorizationStatus == .authorized { UIApplication.shared.registerForRemoteNotifications() }
    }

    func didRegister(token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        Task { await upload(hex) }
    }

    func didFailToRegister(_ error: Error) {
        if pushAsked { call("__skyNative", ["type": "push", "state": "error", "detail": error.localizedDescription]) }
    }

    private func upload(_ hex: String) async {
        guard let base = store?.serverURL, let key = store?.token, let topic = Bundle.main.bundleIdentifier else { return }
        #if DEBUG
        let env = "sandbox"          // Xcode builds talk to Apple's development push service
        #else
        let env = "production"       // TestFlight and App Store builds
        #endif
        var req = URLRequest(url: base.appendingPathComponent("api/push/register"), timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["token": hex, "topic": topic, "env": env])
        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if code == 200 {
                UserDefaults.standard.set(base.host, forKey: "pushRegisteredHost")
                call("__skyNative", ["type": "push", "state": "registered"])
            }
            else if pushAsked { call("__skyNative", ["type": "push", "state": "error", "detail": "the Mac answered \(code)"]) }
        } catch {
            if pushAsked { call("__skyNative", ["type": "push", "state": "error", "detail": error.localizedDescription]) }
        }
    }

    // MARK: share (the day poster)
    private func share(_ m: [String: Any]) {
        guard let s = m["dataURL"] as? String, s.hasPrefix("data:image/png;base64,"),
              let data = Data(base64Encoded: String(s.dropFirst("data:image/png;base64,".count))),
              let image = UIImage(data: data), let top = Self.topController() else { return }
        let vc = UIActivityViewController(activityItems: [image], applicationActivities: nil)
        vc.completionWithItemsHandler = { [weak self] _, done, _, _ in
            Task { @MainActor in self?.call("__skyNative", ["type": "share", "state": done ? "done" : "cancelled"]) }
        }
        vc.popoverPresentationController?.sourceView = top.view
        top.present(vc, animated: true)
    }

    private static func topController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
        var vc = scene?.keyWindow?.rootViewController
        while let next = vc?.presentedViewController { vc = next }
        return vc
    }

    // MARK: Sky Finder
    private func startFinder() {
        guard !arActive else { return }
        Task {
            guard await AVCaptureDevice.requestAccess(for: .video) else {
                alert("Camera is off for Sky Dome", "Turn it on in Settings → Sky Dome → Camera to use Sky Finder."); return
            }
            if location.authorizationStatus == .notDetermined { location.requestWhenInUseAuthorization() }
            location.startUpdatingLocation()
            let fov = await camera.start()
            convention = 0
            forceMagnetic = false
            arActive = true
            call("__skyAR", ["type": "start", "fov": fov])
            startMotion()
        }
    }

    func stopFinder(notifyPage: Bool) {
        guard arActive else { return }
        motion.stopDeviceMotionUpdates()
        location.stopUpdatingLocation()
        camera.stop()
        arActive = false
        lastSentLocation = nil
        if notifyPage { call("__skyAR", ["type": "stop"]) }
    }

    private func startMotion() {
        guard motion.isDeviceMotionAvailable else {
            call("__skyAR", ["type": "error", "detail": "This iPhone has no motion sensors."]); return
        }
        motion.stopDeviceMotionUpdates()
        let allowed = [.authorizedWhenInUse, .authorizedAlways].contains(location.authorizationStatus)
        let frames = CMMotionManager.availableAttitudeReferenceFrames()
        let frame: CMAttitudeReferenceFrame = allowed && !forceMagnetic && frames.contains(.xTrueNorthZVertical) ? .xTrueNorthZVertical : .xMagneticNorthZVertical
        trueNorth = frame == .xTrueNorthZVertical
        motion.deviceMotionUpdateInterval = 1.0 / 60.0
        motion.showsDeviceMovementDisplay = true                  // iOS asks for a figure-8 when the compass needs it
        let started = Date()
        motion.startDeviceMotionUpdates(using: frame, to: .main) { [weak self] dm, error in
            MainActor.assumeIsolated {
                guard let self else { return }
                if let dm { self.lastSample = Date(); self.pose(dm) }
                else if let error { self.call("__skyAR", ["type": "error", "detail": "Motion sensors: \(error.localizedDescription)"]) }
            }
        }
        // True north needs a location fix; if nothing arrives in 3 s, carry on with magnetic north.
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            guard let self, self.arActive, self.trueNorth, self.lastSample < started else { return }
            self.forceMagnetic = true
            self.startMotion()
        }
    }

    /// Streams the phone's three axes, written in the (north, west, up) frame, into the page.
    private func pose(_ dm: CMDeviceMotion) {
        let m = dm.attitude.rotationMatrix
        if convention == 0 {
            // Decide once which way the matrix runs, by checking it against gravity (given in the phone's own
            // frame), so the overlay can never come out mirrored. Needs the phone tilted a little.
            let g = dm.gravity
            let rows = pow(g.x + m.m13, 2) + pow(g.y + m.m23, 2) + pow(g.z + m.m33, 2)
            let cols = pow(g.x + m.m31, 2) + pow(g.y + m.m32, 2) + pow(g.z + m.m33, 2)
            if abs(rows - cols) > 0.15 { convention = rows < cols ? 1 : 2 }
        }
        let a: [Double] = convention == 2
            ? [m.m11, m.m21, m.m31, m.m12, m.m22, m.m32, m.m13, m.m23, m.m33]
            : [m.m11, m.m12, m.m13, m.m21, m.m22, m.m23, m.m31, m.m32, m.m33]
        let o: Int
        switch web?.window?.windowScene?.interfaceOrientation {
        case .landscapeRight: o = 1
        case .landscapeLeft: o = -1
        default: o = 0
        }
        let nums = a.map { String(format: "%.5f", $0) }.joined(separator: ",")
        web?.evaluateJavaScript("window.__skyAR&&__skyAR({type:'pose',a:[\(nums)],o:\(o),f:\(String(format: "%.2f", camera.fov)),t:\(trueNorth)})",
                                completionHandler: nil)
    }

    private func alert(_ title: String, _ message: String) {
        let a = UIAlertController(title: title, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default))
        Self.topController()?.present(a, animated: true)
    }
}

extension SkyNative: CLLocationManagerDelegate {
    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in if self.arActive { self.startMotion() } }       // switch to true north once allowed
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        Task { @MainActor in
            guard self.arActive else { return }
            if let last = self.lastSentLocation, loc.distance(from: last) < 500 { return }
            self.lastSentLocation = loc
            self.call("__skyAR", ["type": "location", "lat": loc.coordinate.latitude, "lon": loc.coordinate.longitude])
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}
}

/// Receives the page's messages; weak by design so the web view and the app don't keep each other alive.
final class BridgeProxy: NSObject, WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame else { return }
        let host = message.frameInfo.securityOrigin.host
        let body = message.body
        MainActor.assumeIsolated { SkyNative.shared.handle(body, from: host) }
    }
}

/// The back wide camera, shown full screen behind the transparent page.
final class CameraFeed: @unchecked Sendable {
    let session = AVCaptureSession()
    private(set) var device: AVCaptureDevice?
    private(set) var fov: Double = 65
    private let queue = DispatchQueue(label: "skydome.camera")

    /// Starts the camera; returns the horizontal field of view of the image's long side, in degrees.
    func start() async -> Double {
        await withCheckedContinuation { done in
            queue.async {
                if self.device == nil, let cam = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
                   let input = try? AVCaptureDeviceInput(device: cam) {
                    self.session.beginConfiguration()
                    self.session.sessionPreset = .high
                    if self.session.canAddInput(input) { self.session.addInput(input) }
                    self.session.commitConfiguration()
                    self.device = cam
                    self.fov = Double(cam.activeFormat.videoFieldOfView)
                }
                if !self.session.isRunning { self.session.startRunning() }
                done.resume(returning: self.fov)
            }
        }
    }

    func stop() { queue.async { if self.session.isRunning { self.session.stopRunning() } } }
}

struct CameraPreview: UIViewRepresentable {
    let feed: CameraFeed

    func makeUIView(context: Context) -> PreviewView {
        let v = PreviewView()
        v.preview.session = feed.session
        v.preview.videoGravity = .resizeAspectFill
        v.device = feed.device
        return v
    }

    func updateUIView(_ v: PreviewView, context: Context) {
        if v.device == nil { v.device = feed.device }
    }

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
        private var rotation: AVCaptureDevice.RotationCoordinator?
        private var watch: NSKeyValueObservation?
        var device: AVCaptureDevice? { didSet { if device !== oldValue { follow() } } }

        /// Keep the picture upright when the phone turns sideways.
        private func follow() {
            guard let device else { return }
            let r = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: preview)
            rotation = r
            preview.connection?.videoRotationAngle = r.videoRotationAngleForHorizonLevelPreview
            watch = r.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.new]) { [weak self] r, _ in
                DispatchQueue.main.async { self?.preview.connection?.videoRotationAngle = r.videoRotationAngleForHorizonLevelPreview }
            }
        }
    }
}
