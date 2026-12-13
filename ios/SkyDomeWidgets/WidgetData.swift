import Foundation

/// What /api/widget sends (the Mac keeps it small and never includes your location).
struct Snap: Codable {
    struct Lock: Codable { let name: String; let el: Int; let dir: String }
    struct Pass: Codable, Hashable {
        let start: Double, end: Double
        let kind: String, fresh: Bool, name: String
        let maxEl: Double, from: String, to: String
        var startDate: Date { Date(timeIntervalSince1970: start) }
        var endDate: Date { Date(timeIntervalSince1970: end) }
    }
    struct Launch: Codable { let name: String; let net: Double; let exact: Bool; let satellites: Int? }

    let t: Double
    let dishOnline: Bool
    let lock: Lock?
    let overhead: Int
    let blockedPct: Double?
    let signal: Double?
    let next: [Pass]
    let launch: Launch?

    var date: Date { Date(timeIntervalSince1970: t) }

    /// Made-up numbers for the demo and the widget gallery, always relative to now.
    static func sample(_ now: Date = Date()) -> Snap {
        let n = now.timeIntervalSince1970
        return Snap(t: n, dishOnline: true, lock: Lock(name: "STARLINK-31025", el: 63, dir: "N"), overhead: 186, blockedPct: 15,
                    signal: 1, next: [
                        Pass(start: n + 47 * 60, end: n + 53 * 60, kind: "station", fresh: false, name: "ISS", maxEl: 64, from: "W", to: "NE"),
                        Pass(start: n + 130 * 60, end: n + 134 * 60, kind: "train", fresh: true, name: "Launch train", maxEl: 48, from: "SW", to: "NE"),
                        Pass(start: n + 190 * 60, end: n + 196 * 60, kind: "low", fresh: false, name: "STARLINK-6272", maxEl: 31, from: "S", to: "E"),
                    ], launch: Launch(name: "Starlink Group 15-21", net: n + 6.5 * 86400, exact: true, satellites: 27))
    }
}

enum WidgetState {
    case unpaired
    case offline                       // paired, but the Mac hasn't answered yet (Tailscale off?)
    case demo(Snap)
    case live(Snap, stale: Bool)       // stale: the last value we got, shown with its time (Tailscale off, Mac asleep…)

    var snap: Snap? {
        switch self { case .unpaired, .offline: return nil; case .demo(let s), .live(let s, _): return s }
    }
}

enum WidgetFetch {
    private static var cacheFile: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("widget.json")
    }
    private static let decoder: JSONDecoder = {
        let d = JSONDecoder(); d.keyDecodingStrategy = .convertFromSnakeCase; return d
    }()

    static func load() async -> WidgetState {
        if let url = SharedPairing.serverURL, let token = SharedPairing.token, !token.isEmpty {
            var req = URLRequest(url: url.appendingPathComponent("api/widget"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let (data, resp) = try? await URLSession.shared.data(for: req), (resp as? HTTPURLResponse)?.statusCode == 200,
               let snap = try? decoder.decode(Snap.self, from: data) {
                try? data.write(to: cacheFile, options: .atomic)
                return .live(snap, stale: false)
            }
            if let data = try? Data(contentsOf: cacheFile), let snap = try? decoder.decode(Snap.self, from: data) {
                return .live(snap, stale: true)
            }
            return .offline
        }
        return SharedPairing.mode == "demo" ? .demo(.sample()) : .unpaired
    }
}
