import AppIntents
import Foundation

/// Siri and Shortcuts: ask without opening the app. Both read the same small /api/widget reply the widget uses
/// (no location in it), with the pairing the app keeps in the shared keychain group.

struct TrackingIntent: AppIntent {
    static let title: LocalizedStringResource = "What's my dish tracking?"
    static let description = IntentDescription("Says which Starlink satellite your dish is beaming to right now.")

    func perform() async throws -> some IntentResult & ProvidesDialog {
        .result(dialog: IntentDialog(stringLiteral: SkySpeech.tracking(await WidgetFetch.load())))
    }
}

struct NextPassIntent: AppIntent {
    static let title: LocalizedStringResource = "When's the next pass?"
    static let description = IntentDescription("Says when the next satellite pass you can look for starts over your dish.")

    func perform() async throws -> some IntentResult & ProvidesDialog {
        .result(dialog: IntentDialog(stringLiteral: SkySpeech.nextPass(await WidgetFetch.load())))
    }
}

struct SkyShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: TrackingIntent(), phrases: [
            "What's my \(.applicationName) tracking",
            "What is my dish tracking in \(.applicationName)",
            "Which satellite is \(.applicationName) on",
        ], shortTitle: "Dish tracking", systemImageName: "antenna.radiowaves.left.and.right")
        AppShortcut(intent: NextPassIntent(), phrases: [
            "When's the next pass in \(.applicationName)",
            "Next satellite pass in \(.applicationName)",
            "What can I see tonight in \(.applicationName)",
        ], shortTitle: "Next pass", systemImageName: "sparkles")
    }
}

/// The sentences, kept short enough to hear in one go.
enum SkySpeech {
    static let directions = ["N": "north", "NE": "north-east", "E": "east", "SE": "south-east",
                             "S": "south", "SW": "south-west", "W": "west", "NW": "north-west"]
    static func dir(_ c: String) -> String { directions[c] ?? c }

    static func notReady(_ state: WidgetState) -> String? {
        switch state {
        case .unpaired: return "Open Sky Dome and pair it with your Mac first."
        case .offline: return "I can't reach your Mac right now. Is Tailscale on?"
        default: return nil
        }
    }

    static func tracking(_ state: WidgetState) -> String {
        if let msg = notReady(state) { return msg }
        guard let s = state.snap else { return "I don't have anything from your dish yet." }
        let demo: String = { if case .demo = state { return "In the demo, " }; return "" }()
        if !s.dishOnline { return "Your dish isn't answering the Mac right now." }
        let ago = staleNote(state)
        guard let l = s.lock else {
            return "\(demo)your dish is hopping between satellites, \(s.overhead) of them above you.\(ago)".capitalizedFirst
        }
        return "\(demo)your dish is beaming to \(l.name), \(l.el) degrees up toward the \(dir(l.dir)).\(ago)".capitalizedFirst
    }

    static func nextPass(_ state: WidgetState) -> String {
        if let msg = notReady(state) { return msg }
        guard let s = state.snap else { return "I don't have tonight's passes yet." }
        let now = Date().timeIntervalSince1970
        guard let p = s.next.first(where: { $0.end > now }) else { return "Nothing worth looking up for in the next day." }
        let when = p.start <= now ? "is up right now" : "starts at \(p.startDate.formatted(date: .omitted, time: .shortened))"
        let what = p.kind == "station" ? p.name : p.kind == "train" ? (p.fresh ? "A fresh launch train" : "A satellite string") : p.name
        return "\(what) \(when), from the \(dir(p.from)), up to \(Int(p.maxEl)) degrees, toward the \(dir(p.to))."
    }

    private static func staleNote(_ state: WidgetState) -> String {
        if case .live(let s, true) = state { return " That was at \(s.date.formatted(date: .omitted, time: .shortened)); I couldn't reach the Mac just now." }
        return ""
    }
}

private extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
