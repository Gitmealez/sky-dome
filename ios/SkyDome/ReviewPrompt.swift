import Foundation

/// When to show Apple's "Enjoying Sky Dome?" rating prompt (iOS itself shows it at most 3 times a year).
/// Only after real use: the sky on screen for 3 minutes in total, on at least 2 different days; at most once
/// per app version; never within 2 days of a bug report. Counters stay in this app's UserDefaults.
enum ReviewPrompt {
    private static let d = UserDefaults.standard
    static let minSeconds: Double = 180
    static let minDays = 2

    private static var version: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"
    }
    private static var today: String {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: Date())
    }

    /// Called while the sky is on screen.
    static func addUse(seconds: Double) {
        d.set(d.double(forKey: "review.seconds") + seconds, forKey: "review.seconds")
        var days = d.stringArray(forKey: "review.days") ?? []
        if days.last != today { days = Array((days + [today]).suffix(10)) }
        d.set(days, forKey: "review.days")
    }

    static var due: Bool {
        guard d.string(forKey: "review.askedVersion") != version else { return false }
        let lastBug = d.double(forKey: "review.lastBug")
        if lastBug > 0 && Date().timeIntervalSince1970 - lastBug < 2 * 86400 { return false }
        return d.double(forKey: "review.seconds") >= minSeconds && (d.stringArray(forKey: "review.days") ?? []).count >= minDays
    }

    static func markAsked() { d.set(version, forKey: "review.askedVersion") }
    static func noteBugReport() { d.set(Date().timeIntervalSince1970, forKey: "review.lastBug") }
}
