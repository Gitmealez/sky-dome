import SwiftUI

/// Native status (from /api/health) and connection settings.
struct PanelView: View {
    @Environment(DomeStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var health: Health?
    @State private var error: String?
    @State private var showManual = false
    @State private var confirmForget = false
    @State private var showFeedback = false
    @Environment(\.openURL) private var openURL
    static let writeReview = URL(string: "https://apps.apple.com/app/id6846588507?action=write-review")!
    static let hexxed = URL(string: "https://hexxed.us")!

    var body: some View {
        NavigationStack {
            List {
                if store.showsDemo {
                    Section {
                        Text("You're looking at the demo. When the developer's Starlink dish is online, it shows that dish live (its area rounded to about 10 km); otherwise a made-up backyard and dish at a park in Atlanta. The satellites overhead are real either way.")
                        Button("Leave the demo") { store.leaveDemo(); dismiss() }
                    } header: {
                        Text("Demo")
                    } footer: {
                        Text("With your own Starlink dish and the Sky Dome server running on a Mac, pair from the Mac's Sky Dome page to see your dish live.")
                    }
                } else {
                Section("Dish") {
                    if let h = health {
                        row("Dish", h.dishReachable ? "Connected" : "Not answering", ok: h.dishReachable)
                        row("Live frames", h.lastFrameAgeS.map { $0 < 5 ? "Streaming" : "Stale, \(Int($0)) s" } ?? "—",
                            ok: (h.lastFrameAgeS ?? 99) < 5)
                        row("Locked satellite", h.lock?.name.map { n in "\(n)  \(String(format: "%.1f°", h.lock?.errDeg ?? 0))" } ?? "Searching")
                        row("Satellites overhead", "\(h.satellitesOverhead)")
                        if let c = h.frameCalibration, let t = c.transform {
                            row("Sky map orientation", "\(t.replacingOccurrences(of: "-linear-q", with: "")) · \(String(format: "%.2f°", c.medianErrDeg ?? 0))",
                                ok: c.passed ?? false)
                        }
                        if let e = h.lastError { row("Last error", e, ok: false) }
                    } else if let error {
                        Text(error).font(.footnote).foregroundStyle(Color.caution)
                    } else {
                        HStack { ProgressView(); Text("Checking…").foregroundStyle(.secondary) }
                    }
                }
                if let h = health {
                    Section("Sky map") {
                        row("Automatic resets", (h.autoMapReset?.enabled ?? false) ? "On" : "Off")
                        if let r = h.mapResets?.last {
                            row("Last reset", Date(timeIntervalSince1970: r.t).formatted(.relative(presentation: .named)))
                        }
                        if let rate = h.clearCellsPerMin30m { row("New beam cells", String(format: "%.1f / min", rate)) }
                        row("Orbit data age", h.tleAgeH.map { String(format: "%.1f h", $0) } ?? "—")
                        row("Rain baseline", h.baseline?.mode ?? "—")
                    }
                }
                Section {
                    row("Server", store.serverURL?.host ?? "—")
                    Button("Enter server and key manually") { showManual = true }
                    Button("Forget this dome", role: .destructive) { confirmForget = true }
                } header: {
                    Text("Connection")
                } footer: {
                    Text("To pair again: on the Mac running Sky Dome, open its page, tap ⚙, then Show pairing code, and scan it with the Camera app. Away from home, keep Tailscale connected on this iPhone.")
                }
                }
                Section {
                    Button { showFeedback = true } label: { Label("Send feedback", systemImage: "envelope") }
                    Button { openURL(Self.writeReview) } label: { Label("Rate Sky Dome", systemImage: "star") }
                    Button { openURL(FeedbackView.githubIssues) } label: {
                        Label("Report on GitHub", systemImage: "arrow.up.right.square")
                    }
                    Button { openURL(Self.hexxed) } label: { Label("Made by Hexxed", systemImage: "hexagon") }
                } header: {
                    Text("Help and feedback")
                } footer: {
                    Text("Found a bug or have an idea? Send it straight to the developer, no account needed.")
                }
            }
            .navigationTitle("Sky Dome")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .refreshable { await refresh() }
            .task {
                while !Task.isCancelled && !store.showsDemo {
                    await refresh()
                    try? await Task.sleep(for: .seconds(5))
                }
            }
            .sheet(isPresented: $showManual) { ManualEntryView() }
            .sheet(isPresented: $showFeedback) { FeedbackView() }
            .confirmationDialog("Forget this dome?", isPresented: $confirmForget, titleVisibility: .visible) {
                Button("Forget", role: .destructive) { store.forget(); dismiss() }
            } message: {
                Text("Removes the server address and its key from this iPhone. You can pair again from the Mac.")
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func refresh() async {
        do {
            health = try await store.health()
            error = nil
        } catch {
            health = nil
            self.error = error.localizedDescription
        }
    }

    private func row(_ label: String, _ value: String, ok: Bool? = nil) -> some View {
        HStack {
            Text(label).foregroundStyle(.secondary)
            Spacer()
            Text(value)
                .font(.callout.monospaced())
                .foregroundStyle(ok == false ? .caution : (ok == true ? .live : .primary))
                .multilineTextAlignment(.trailing)
        }
    }
}

/// Fallback when the QR code can't be scanned: paste the server address and key.
struct ManualEntryView: View {
    @Environment(DomeStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var key = ""
    @State private var checking = false
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://your-mac.your-tailnet.ts.net:9443", text: $address)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    HStack {
                        SecureField("Key", text: $key).textInputAutocapitalization(.never).autocorrectionDisabled()
                        Button("Paste") { key = (UIPasteboard.general.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
                    }
                } footer: {
                    Text(problem ?? "The address must start with https://. The key is SKY_TOKEN from the project's .env on the Mac.")
                        .foregroundStyle(problem == nil ? Color.secondary : Color.caution)
                }
            }
            .navigationTitle("Connect manually")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(checking ? "Checking…" : "Connect") { Task { await connect() } }.disabled(checking || key.isEmpty)
                }
            }
            .onAppear { address = store.serverURL?.absoluteString ?? "" }
        }
    }

    private func connect() async {
        guard let url = DomeStore.normalized(address) else { problem = "That isn't an https:// address."; return }
        checking = true
        defer { checking = false }
        do {
            _ = try await store.health(url: url, token: key)
            store.save(url: url, token: key)
            dismiss()
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// First run: how to pair.
struct PairingIntroView: View {
    @Environment(DomeStore.self) private var store
    @State private var showManual = false
    @State private var showFeedback = false

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            Spacer()
            Image(systemName: "circle.dotted.and.circle").font(.system(size: 44)).foregroundStyle(Color.copper)
            Text("Sky Dome").font(.largeTitle.monospaced().weight(.semibold))
            Text("Your dish's live sky, from anywhere.").foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 14) {
                step(1, "Turn on Tailscale on this iPhone.")
                step(2, "On the Mac running Sky Dome, open its page, tap ⚙, then Show pairing code.")
                step(3, "Scan the code with the Camera app and tap Pair.")
            }
            Spacer()
            Button { store.startDemo() } label: {
                Label("Try the demo", systemImage: "sparkles").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent).tint(.copper).foregroundStyle(Color.onCopper).controlSize(.large)
            Text("No dish here? The demo shows the developer's dish live, or a made-up one, with the real satellites overhead.")
                .font(.footnote).foregroundStyle(.secondary)
            HStack(spacing: 18) {
                Button("Enter server and key manually") { showManual = true }
                Button("Stuck? Send feedback") { showFeedback = true }
            }
            .font(.footnote).tint(.copper)
        }
        .padding(28)
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: $showManual) { ManualEntryView() }
        .sheet(isPresented: $showFeedback) { FeedbackView() }
    }

    private func step(_ n: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text("\(n)").font(.headline.monospaced()).foregroundStyle(Color.copper)
            Text(text)
        }
    }
}
