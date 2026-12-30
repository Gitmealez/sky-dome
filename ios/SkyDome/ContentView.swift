import StoreKit
import SwiftUI

struct ContentView: View {
    @Environment(DomeStore.self) private var store
    @Environment(\.scenePhase) private var phase
    @State private var loadState: LoadState = .loading
    @State private var showPanel = false
    @Environment(\.requestReview) private var requestReview
    private var native: SkyNative { SkyNative.shared }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            if native.arActive {
                CameraPreview(feed: native.camera).ignoresSafeArea()
                if native.red {          // night vision: keep only red light (multiply), and dim it
                    Color(red: 0.75, green: 0, blue: 0).blendMode(.multiply).ignoresSafeArea().allowsHitTesting(false)
                }
            } else {
                Color("Night").ignoresSafeArea()
            }
            if let url = store.pageURL {
                DomeWebView(url: url, token: store.token ?? "", reloadID: store.reloadID, transparent: native.arActive, state: $loadState)
                    .ignoresSafeArea()
                    // A new web view per origin: going from the demo page to a server in the same view, WebKit
                    // treats the load as cross-site and drops the SameSite=Strict key cookie (401).
                    .id(url)
                overlay
                if !native.arActive {        // Sky Finder has its own Done button in this corner
                    Button { showPanel = true } label: {
                        Image(systemName: "antenna.radiowaves.left.and.right")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(Color.copper)
                            .frame(width: 38, height: 38)
                            .background(.black.opacity(0.55), in: Circle())
                            .overlay(Circle().stroke(.white.opacity(0.12)))
                            .frame(width: 44, height: 44)      // the circle stays 38; the tap area is a full 44
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Dome status and settings")
                    .padding(.trailing, 9)
                    .padding(.top, 3)
                }
            } else {
                PairingIntroView()
            }
        }
        .sheet(isPresented: $showPanel) { PanelView() }
        .alert("Pair with \(store.pendingPair?.url.host ?? "this server")?",
               isPresented: Binding(get: { store.pendingPair != nil }, set: { if !$0 { store.pendingPair = nil } }),
               presenting: store.pendingPair) { pair in
            Button("Pair") { store.save(url: pair.url, token: pair.token) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Sky Dome will connect to this server and keep its key on this iPhone.")
        }
        .onChange(of: phase) { _, now in
            if now == .active, case .unreachable = loadState { store.reload() }
            if now == .background { native.stopFinder(notifyPage: true) }
        }
        .task {
            native.store = store
            await native.refreshPushIfAllowed()
        }
        // Count time with the sky on screen (not in Sky Finder, no sheet, app in front); ask for a rating when due.
        .task(id: loadState == .ready && !native.arActive && !showPanel && phase == .active) {
            guard loadState == .ready, !native.arActive, !showPanel, phase == .active else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(30))
                if Task.isCancelled { break }
                ReviewPrompt.addUse(seconds: 30)
                if ReviewPrompt.due {
                    ReviewPrompt.markAsked()
                    requestReview()
                    break
                }
            }
        }
    }

    @ViewBuilder private var overlay: some View {
        switch loadState {
        case .ready:
            EmptyView()
        case .loading:
            ProgressView().tint(.copper).frame(maxWidth: .infinity, maxHeight: .infinity)
        case .unauthorized:
            MessageCard(icon: "key.slash", title: "Key rejected",
                        detail: "The server didn't accept this iPhone's key. Show the pairing code on the Mac again and scan it.",
                        action: ("Open settings", { showPanel = true }))
        case .unreachable(let why):
            MessageCard(icon: "wifi.exclamationmark", title: "Can't reach your dome",
                        detail: "Make sure Tailscale is connected on this iPhone and the Mac mini is on.\n\n\(why)",
                        action: ("Try again", { store.reload() }))
        }
    }
}

struct MessageCard: View {
    let icon: String
    let title: String
    let detail: String
    let action: (String, () -> Void)

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: icon).font(.system(size: 30)).foregroundStyle(Color.copper)
            Text(title).font(.headline.monospaced())
            Text(detail).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button(action.0, action: action.1).buttonStyle(.borderedProminent).tint(.copper).foregroundStyle(Color.onCopper)
        }
        .padding(22)
        .frame(maxWidth: 320)
        .background(.black.opacity(0.8), in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(.white.opacity(0.1)))
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
