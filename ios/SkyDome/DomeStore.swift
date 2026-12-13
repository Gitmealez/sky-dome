import Foundation
import Observation
import WidgetKit

/// Where the dome lives (server URL, in UserDefaults) and its key (token, in the Keychain).
@Observable
final class DomeStore {
    struct PairRequest: Identifiable {
        let id = UUID()
        let url: URL
        let token: String
    }

    enum HealthError: LocalizedError {
        case unauthorized, unreachable(String), badResponse(Int)
        var errorDescription: String? {
            switch self {
            case .unauthorized: return "The server rejected this iPhone's key. Pair again from the Mac."
            case .unreachable(let why): return "Can't reach your dome. Is Tailscale connected on this iPhone? (\(why))"
            case .badResponse(let code): return "The server answered \(code)."
            }
        }
    }

    private(set) var serverURL: URL?
    private(set) var token: String?
    /// The built-in demo (made-up dish, bundled page). A real pairing always wins over it.
    private(set) var demo = false
    static let demoURL = URL(string: "\(DemoSchemeHandler.scheme)://app/index.html")!
    var pendingPair: PairRequest?
    /// Bumped whenever the page must load again (new pairing, retry).
    private(set) var reloadID = UUID()

    init() {
        if let s = UserDefaults.standard.string(forKey: "serverURL") { serverURL = URL(string: s) }
        demo = UserDefaults.standard.bool(forKey: "demoMode")
        token = SharedPairing.token ?? Keychain.read()
        migrate()
    }

    /// Sky Dome 1.0 kept the key where only the app could read it. Copy it (and the address) to the shared
    /// group the widget reads; delete the old item only once the copy reads back the same, so a failed copy
    /// can never lose the pairing.
    private func migrate() {
        if let legacy = Keychain.read() {
            if SharedPairing.token == nil { SharedPairing.write(SharedPairing.tokenAccount, legacy) }
            if SharedPairing.token == legacy { Keychain.delete() }
        }
        if let url = serverURL, SharedPairing.serverURL != url { SharedPairing.write(SharedPairing.urlAccount, url.absoluteString) }
        shareMode()
    }

    /// What the widget should show: your dish, the demo, or "open Sky Dome to pair".
    private func shareMode() {
        let mode = isConfigured ? "live" : (demo ? "demo" : "none")
        if SharedPairing.mode != mode { SharedPairing.write(SharedPairing.modeAccount, mode) }
        WidgetCenter.shared.reloadAllTimelines()
    }

    var isConfigured: Bool { serverURL != nil && !(token ?? "").isEmpty }
    var showsDemo: Bool { demo && !isConfigured }
    /// What the web view shows: the paired dome, else the demo, else nothing (first-run screen).
    var pageURL: URL? { isConfigured ? serverURL : (demo ? Self.demoURL : nil) }

    func startDemo() {
        demo = true
        UserDefaults.standard.set(true, forKey: "demoMode")
        shareMode()
        reload()
    }

    func leaveDemo() {
        demo = false
        UserDefaults.standard.removeObject(forKey: "demoMode")
        shareMode()
        reload()
    }

    /// skydome://pair?url=https://host:port&token=... (the QR code on the Mac's page)
    func handle(_ link: URL) {
        guard link.scheme == "skydome", link.host == "pair",
              let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems,
              let raw = items.first(where: { $0.name == "url" })?.value,
              let url = Self.normalized(raw),
              let token = items.first(where: { $0.name == "token" })?.value, !token.isEmpty
        else { return }
        pendingPair = PairRequest(url: url, token: token)
    }

    /// HTTPS only: the token must never travel in the clear.
    static func normalized(_ raw: String) -> URL? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasSuffix("/") { s.removeLast() }
        guard let url = URL(string: s), url.scheme?.lowercased() == "https", url.host != nil else { return nil }
        return url
    }

    func save(url: URL, token: String) {
        serverURL = url
        self.token = token
        UserDefaults.standard.set(url.absoluteString, forKey: "serverURL")
        // The shared group first (the widget reads it); the app-only item only if that fails.
        if SharedPairing.write(SharedPairing.tokenAccount, token) { Keychain.delete() } else { Keychain.write(token) }
        SharedPairing.write(SharedPairing.urlAccount, url.absoluteString)
        demo = false
        UserDefaults.standard.removeObject(forKey: "demoMode")
        shareMode()
        reload()
    }

    func forget() {
        serverURL = nil
        token = nil
        UserDefaults.standard.removeObject(forKey: "serverURL")
        Keychain.delete()
        SharedPairing.delete(SharedPairing.tokenAccount)
        SharedPairing.delete(SharedPairing.urlAccount)
        shareMode()
        reload()
    }

    func reload() { reloadID = UUID() }

    func health(url: URL? = nil, token: String? = nil) async throws -> Health {
        guard let base = url ?? serverURL, let key = token ?? self.token else { throw HealthError.unauthorized }
        var req = URLRequest(url: base.appendingPathComponent("api/health"), cachePolicy: .reloadIgnoringLocalCacheData,
                             timeoutInterval: 10)
        req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        let data: Data, response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch {
            throw HealthError.unreachable(error.localizedDescription)
        }
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 { throw HealthError.unauthorized }
        guard code == 200 else { throw HealthError.badResponse(code) }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(Health.self, from: data)
    }
}

/// The parts of /api/health the status screen shows (the server also sends more).
struct Health: Decodable {
    struct Calibration: Decodable { let transform: String?; let medianErrDeg: Double?; let passed: Bool? }
    struct Lock: Decodable { let name: String?; let errDeg: Double? }
    struct Reset: Decodable { let t: Double; let reason: String? }
    struct AutoReset: Decodable { let enabled: Bool }
    struct Baseline: Decodable { let mode: String? }

    let dishReachable: Bool
    let lastFrameAgeS: Double?
    let lastError: String?
    let frames: Int
    let satellitesOverhead: Int
    let tleAgeH: Double?
    let frameCalibration: Calibration?
    let lock: Lock?
    let mapResets: [Reset]?
    let autoMapReset: AutoReset?
    let clearCellsPerMin30m: Double?
    let baseline: Baseline?
}
