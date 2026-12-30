import SwiftUI
import UIKit

/// Send the developer a bug report or an idea, without an account.
/// It goes to Sky Dome's relay on Cloudflare (relay/worker.js, POST /v1/feedback); the developer's Mac
/// collects it from there. What is sent is shown in the form itself, and nothing else is.
struct FeedbackView: View {
    @Environment(DomeStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var kind = "bug"
    @State private var text = ""
    @State private var email = ""
    @State private var sending = false
    @State private var problem: String?
    @State private var sent = false
    @FocusState private var writing: Bool

    static let endpoint = URL(string: "https://sky-dome-relay.oatmeal-hand.workers.dev/v1/feedback")!
    static let githubIssues = URL(string: "https://github.com/Gitmealez/sky-dome/issues/new/choose")!
    static let privacy = URL(string: "https://gitmealez.github.io/sky-dome/privacy.html")!
    static let maxText = 2000

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var emailOK: Bool {
        let e = email.trimmingCharacters(in: .whitespaces)
        return e.isEmpty || e.range(of: #"^[^\s@]+@[^\s@]+\.[^\s@]+$"#, options: .regularExpression) != nil
    }

    var body: some View {
        NavigationStack {
            Group { if sent { thanks } else { form } }
                .navigationTitle(sent ? "Thank you" : "Send feedback")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if sent {
                        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                    } else {
                        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                        ToolbarItem(placement: .confirmationAction) {
                            Button(sending ? "Sending…" : "Send") { Task { await send() } }
                                .disabled(sending || trimmed.isEmpty || text.count > Self.maxText || !emailOK)
                        }
                    }
                }
        }
    }

    private var form: some View {
        Form {
            Section {
                Picker("Kind", selection: $kind) {
                    Text("Bug").tag("bug")
                    Text("Idea").tag("idea")
                    Text("Other").tag("other")
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            }
            Section {
                ZStack(alignment: .topLeading) {
                    if text.isEmpty {
                        Text(placeholder).foregroundStyle(.tertiary).padding(.top, 8).padding(.leading, 5)
                            .allowsHitTesting(false)
                    }
                    TextEditor(text: $text).frame(minHeight: 150).focused($writing)
                }
            } header: {
                Text(kind == "bug" ? "What happened?" : kind == "idea" ? "Your idea" : "Your message")
            } footer: {
                Text("\(text.count) / \(Self.maxText)")
                    .foregroundStyle(text.count > Self.maxText ? Color.caution : Color.secondary)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
            Section {
                TextField("Email (optional)", text: $email)
                    .keyboardType(.emailAddress).textContentType(.emailAddress)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
            } footer: {
                Text(emailOK ? "Only if you'd like a reply. It's used for nothing else."
                             : "That doesn't look like an email address.")
                    .foregroundStyle(emailOK ? Color.secondary : Color.caution)
            }
            Section {
                ForEach(Self.details(mode: mode), id: \.0) { row in
                    HStack {
                        Text(row.0).foregroundStyle(.secondary)
                        Spacer()
                        Text(row.1).font(.callout.monospaced())
                    }
                }
            } header: {
                Text("Sent with your message")
            } footer: {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Nothing else: no location, no dish data, no name. Messages travel through Sky Dome's relay on Cloudflare and are deleted there once the developer collects them.")
                    Button("Privacy policy") { openURL(Self.privacy) }.font(.footnote)
                }
            }
            if let problem {
                Section { Text(problem).foregroundStyle(Color.caution) }
            }
            Section {
                Button { openURL(Self.githubIssues) } label: {
                    Label("Prefer GitHub? Open an issue", systemImage: "arrow.up.right.square")
                }
            } footer: {
                Text("Public, and needs a GitHub account.")
            }
        }
        .onAppear { writing = true }
    }

    private var thanks: some View {
        VStack(spacing: 14) {
            Image(systemName: "checkmark.circle").font(.system(size: 44)).foregroundStyle(Color.copper)
            Text("Sent").font(.title2.monospaced().weight(.semibold))
            Text(email.isEmpty ? "The developer reads every message."
                               : "The developer reads every message and will reply by email if there's something to say.")
                .foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button("Done") { dismiss() }
                .buttonStyle(.borderedProminent).tint(.copper).foregroundStyle(Color.onCopper).padding(.top, 6)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var placeholder: String {
        switch kind {
        case "bug": "What did you expect, and what happened instead? Steps to make it happen again help a lot."
        case "idea": "What would make Sky Dome better for you?"
        default: "Anything at all."
        }
    }

    private var mode: String { store.showsDemo ? "demo" : (store.isConfigured ? "own dish" : "setup") }

    /// Exactly what goes along with the message (shown in the form, nothing hidden).
    static func details(mode: String) -> [(String, String)] {
        let info = Bundle.main.infoDictionary ?? [:]
        let version = info["CFBundleShortVersionString"] as? String ?? "?"
        let build = info["CFBundleVersion"] as? String ?? "?"
        return [("App", "\(version) (\(build))"), ("iOS", UIDevice.current.systemVersion),
                ("iPhone", modelID), ("Using", mode)]
    }

    static var modelID: String {
        var u = utsname()
        uname(&u)
        let id = withUnsafeBytes(of: &u.machine) { raw in
            String(decoding: raw.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
        // In the Simulator uname gives the Mac's chip; the simulated iPhone's model is in the environment.
        return ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"].map { "\($0) (sim)" } ?? id
    }

    private func send() async {
        sending = true
        problem = nil
        defer { sending = false }
        let d = Dictionary(uniqueKeysWithValues: Self.details(mode: mode))
        let app: [String: String] = ["version": (d["App"] ?? "").components(separatedBy: " ").first ?? "",
                                     "build": Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "",
                                     "ios": d["iOS"] ?? "", "model": d["iPhone"] ?? "", "mode": mode]
        var body: [String: Any] = ["v": 1, "kind": kind, "text": trimmed, "app": app]
        let e = email.trimmingCharacters(in: .whitespaces)
        if !e.isEmpty { body["email"] = e }
        var req = URLRequest(url: Self.endpoint, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if status == 200 {
                if kind == "bug" { ReviewPrompt.noteBugReport() }
                withAnimation { sent = true }
            } else {
                let why = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
                problem = why ?? "Couldn't send (error \(status)). Try again in a bit."
            }
        } catch {
            problem = "Couldn't reach the internet. Your message is still here; try again when you're online."
        }
    }
}
