import ActivityKit
import SwiftUI
import WidgetKit

@main
struct SkyDomeWidgetBundle: WidgetBundle {
    var body: some Widget {
        SkyDomeWidget()
        PassActivityWidget()
    }
}

// MARK: - the home and Lock Screen widget

struct DomeEntry: TimelineEntry {
    let date: Date
    let state: WidgetState
}

struct DomeProvider: TimelineProvider {
    func placeholder(in context: Context) -> DomeEntry { DomeEntry(date: Date(), state: .demo(.sample())) }

    func getSnapshot(in context: Context, completion: @escaping (DomeEntry) -> Void) {
        if context.isPreview { completion(placeholder(in: context)); return }
        Task { completion(DomeEntry(date: Date(), state: await WidgetFetch.load())) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<DomeEntry>) -> Void) {
        Task {
            let state = await WidgetFetch.load()
            let now = Date()
            // One entry now, then one as each pass ends, so "next" moves on without a fetch.
            var entries = [DomeEntry(date: now, state: state)]
            for p in (state.snap?.next ?? []).prefix(5) where p.endDate > now { entries.append(DomeEntry(date: p.endDate, state: state)) }
            let refresh: TimeInterval
            switch state { case .live(_, let stale): refresh = stale ? 15 * 60 : 20 * 60; case .offline: refresh = 15 * 60; default: refresh = 3600 }
            completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(refresh))))
        }
    }
}

struct SkyDomeWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "SkyDome", provider: DomeProvider()) { entry in
            DomeWidgetView(entry: entry)
                .environment(\.colorScheme, .dark)      // the card is always near-black: grey text must be the light kind in light mode too
                .containerBackground(Color.night, for: .widget)
        }
        .configurationDisplayName("Sky Dome")
        .description("Your dish, the satellites above it, and the next pass you can see.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular])
    }
}

struct DomeWidgetView: View {
    let entry: DomeEntry
    @Environment(\.widgetFamily) private var family

    private var upcoming: [Snap.Pass] { (entry.state.snap?.next ?? []).filter { $0.endDate > entry.date } }

    var body: some View {
        switch entry.state {
        case .unpaired: message("Open Sky Dome and pair it with your Mac, or try the demo.")
        case .offline: message("Can't reach your Mac. Is Tailscale on?")
        case .demo(let s), .live(let s, _):
            switch family {
            case .accessoryRectangular: rect(s)
            case .systemMedium: medium(s)
            default: small(s)
            }
        }
    }

    private var isDemo: Bool { if case .demo = entry.state { return true }; return false }
    private var isStale: Bool { if case .live(_, true) = entry.state { return true }; return false }

    private func header(_ s: Snap) -> some View {
        HStack(spacing: 5) {
            Circle().fill(isStale ? .gray : (s.dishOnline ? .live : .red)).frame(width: 7, height: 7)
            Text("Sky Dome").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            Spacer(minLength: 0)
            if isDemo { Text("DEMO").font(.system(size: 9, weight: .bold)).foregroundStyle(Color.copperLight) }
        }
    }

    private func overheadBlock(_ s: Snap) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("\(s.overhead)").font(.system(size: 34, weight: .semibold, design: .rounded)).foregroundStyle(.white)
                .minimumScaleFactor(0.6).lineLimit(1)
            Text("satellites above you").font(.caption2).foregroundStyle(.secondary)
        }
    }

    private func passLine(_ p: Snap.Pass, compact: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(p.startDate <= entry.date ? "Now: \(p.name)" : "Next: \(p.name)")
                .font(.caption.weight(.semibold)).foregroundStyle(p.kind == "train" ? .copperLight : .white).lineLimit(1)
            (Text(p.startDate, style: .time) + Text(" · \(Int(p.maxEl.rounded()))° \(p.from)→\(p.to)"))
                .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
        }
    }

    private func staleNote(_ s: Snap) -> some View {
        (Text("As of ") + Text(s.date, style: .time)).font(.system(size: 9)).foregroundStyle(.secondary)
    }

    private func small(_ s: Snap) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            header(s)
            overheadBlock(s)
            Spacer(minLength: 0)
            if let p = upcoming.first { passLine(p) } else { Text("No visible passes soon").font(.caption2).foregroundStyle(.secondary) }
            if isStale { staleNote(s) }
        }
    }

    private func medium(_ s: Snap) -> some View {
        HStack(alignment: .top, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                header(s)
                overheadBlock(s)
                Spacer(minLength: 0)
                if let l = s.lock {
                    Text("Beaming to \(l.name)").font(.caption2).foregroundStyle(Color.live).lineLimit(1)
                } else if s.dishOnline {
                    Text("Hopping between satellites").font(.caption2).foregroundStyle(Color.copper).lineLimit(1)
                }
                if let b = s.blockedPct { Text("\(Int(b.rounded()))% of its sky blocked").font(.caption2).foregroundStyle(.secondary) }
                if isStale { staleNote(s) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .leading, spacing: 6) {
                Text("LOOK UP FOR").font(.system(size: 9, weight: .bold)).foregroundStyle(.secondary)
                if upcoming.isEmpty { Text("Nothing bright soon").font(.caption2).foregroundStyle(.secondary) }
                ForEach(upcoming.prefix(s.launch == nil ? 3 : 2), id: \.self) { p in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(p.startDate, style: .time).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                        Text(p.name).font(.caption.weight(.semibold)).foregroundStyle(p.kind == "train" ? .copperLight : .white).lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
                if let l = s.launch {
                    VStack(alignment: .leading, spacing: 0) {
                        Text("🚀 \(l.name.replacingOccurrences(of: "Starlink ", with: ""))").font(.caption2.weight(.semibold)).lineLimit(1)
                        if l.exact, l.net > entry.date.timeIntervalSince1970 {
                            (Text("in ") + Text(Date(timeIntervalSince1970: l.net), style: .relative)).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        } else {
                            Text(Date(timeIntervalSince1970: l.net), style: .date).font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func rect(_ s: Snap) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text("Sky Dome · \(s.overhead) up").font(.headline).widgetAccentable()
            if let p = upcoming.first {
                Text(p.name).font(.caption).lineLimit(1)
                (Text(p.startDate, style: .time) + Text(", from the \(p.from)")).font(.caption).lineLimit(1)
            } else {
                Text("No visible passes soon").font(.caption)
            }
        }
    }

    private func message(_ text: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Sky Dome").font(.caption.weight(.semibold)).foregroundStyle(Color.copper)
            Text(text).font(.caption).foregroundStyle(.secondary)
            Spacer(minLength: 0)
        }
    }
}

// MARK: - the Live Activity

struct PassActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: PassAttributes.self) { context in
            PassLockView(a: context.attributes, stale: context.isStale)
                .environment(\.colorScheme, .dark)      // on the same near-black
                .activityBackgroundTint(.night)
                .activitySystemActionForegroundColor(.copper)
        } dynamicIsland: { context in
            let a = context.attributes
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { Image(systemName: icon(a.kind)).foregroundStyle(Color.copper).font(.title2) }
                DynamicIslandExpandedRegion(.trailing) { countdown(a).font(.title3.monospacedDigit()).foregroundStyle(Color.copperLight) }
                DynamicIslandExpandedRegion(.center) { Text(a.name).font(.headline).lineLimit(1) }
                DynamicIslandExpandedRegion(.bottom) {
                    (Text("Look \(a.from) at ") + Text(a.start, style: .time) + Text(" · up to \(a.maxEl)°"))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            } compactLeading: {
                Image(systemName: icon(a.kind)).foregroundStyle(Color.copper)
            } compactTrailing: {
                countdown(a).monospacedDigit().foregroundStyle(Color.copperLight).frame(maxWidth: 64)
            } minimal: {
                Image(systemName: icon(a.kind)).foregroundStyle(Color.copper)
            }
        }
    }
}

private func icon(_ kind: String) -> String { kind == "station" ? "sparkle" : kind == "train" ? "ellipsis" : "star.fill" }

/// Counts down to the start, then rests at 0:00 (Live Activities can't switch text on their own).
private func countdown(_ a: PassAttributes) -> Text {
    Text(timerInterval: min(a.created, a.start)...a.start, countsDown: true)
}

struct PassLockView: View {
    let a: PassAttributes
    let stale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: icon(a.kind)).foregroundStyle(Color.copper)
                Text(a.name).font(.headline).foregroundStyle(.white).lineLimit(1)
                Spacer(minLength: 8)
                if !stale {
                    countdown(a).font(.system(size: 26, weight: .semibold, design: .rounded).monospacedDigit())
                        .foregroundStyle(Color.copperLight).multilineTextAlignment(.trailing).frame(maxWidth: 130, alignment: .trailing)
                }
            }
            if stale {
                Text("That pass is over.").font(.subheadline).foregroundStyle(.secondary)
            } else {
                (Text("Look \(a.from) at ") + Text(a.start, style: .time) + Text(", up to \(a.maxEl)° high"))
                    .font(.subheadline).foregroundStyle(.white.opacity(0.85)).lineLimit(1).minimumScaleFactor(0.85)
                (Text("Gone toward the \(a.to) by ") + Text(a.end, style: .time))
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.85)
            }
        }
        .padding(16)
    }
}
