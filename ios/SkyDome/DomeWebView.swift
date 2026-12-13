import SwiftUI
import WebKit

enum LoadState: Equatable {
    case loading, ready, unauthorized
    case unreachable(String)
}

/// The observatory page itself. The token rides in a Secure, HttpOnly cookie set before the first
/// load, so the page's scripts, radar tiles and live WebSocket all carry it.
struct DomeWebView: UIViewRepresentable {
    let url: URL
    let token: String
    let reloadID: UUID
    var transparent = false            // Sky Finder: the camera shows through the page
    @Binding var state: LoadState

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        // Lets the page leave the top-right corner free for the native status button.
        config.userContentController.addUserScript(WKUserScript(
            // __skyApp tells the page what this version of the app can do (1.0 set nothing, so the page hides these).
            source: "document.documentElement.classList.add('embedded'); window.__skyApp = { version: '\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")', liveActivity: true, haptics: true, redCamera: true };",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.userContentController.add(BridgeProxy(), name: "skydome")
        config.setURLSchemeHandler(DemoSchemeHandler(), forURLScheme: DemoSchemeHandler.scheme)
        let web = WKWebView(frame: .zero, configuration: config)
        SkyNative.shared.web = web
        let night = UIColor(named: "Night") ?? .black
        web.isOpaque = false
        web.backgroundColor = night
        web.scrollView.backgroundColor = night
        web.scrollView.isScrollEnabled = false
        web.scrollView.bounces = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.allowsLinkPreview = false
        web.navigationDelegate = context.coordinator
        context.coordinator.load(web)
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        context.coordinator.parent = self
        let bg = transparent ? UIColor.clear : (UIColor(named: "Night") ?? .black)
        if web.backgroundColor != bg { web.backgroundColor = bg; web.scrollView.backgroundColor = bg }
        if context.coordinator.loadedID != reloadID { context.coordinator.load(web) }
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var parent: DomeWebView
        var loadedID: UUID?
        private var current: LoadState = .loading   // synchronous copy; the binding updates async

        init(_ parent: DomeWebView) { self.parent = parent }

        private func set(_ s: LoadState) {
            current = s
            DispatchQueue.main.async { if self.parent.state != s { self.parent.state = s } }
        }

        /// On an error, drop the old page too, so a stale stream never shows under the error card.
        private func blank(_ web: WKWebView) {
            web.stopLoading()
            web.loadHTMLString("<html><body style='background:#050608'></body></html>", baseURL: nil)
        }

        func load(_ web: WKWebView) {
            SkyNative.shared.stopFinder(notifyPage: false)       // a fresh page knows nothing of Sky Finder
            loadedID = parent.reloadID
            set(.loading)
            let url = parent.url, token = parent.token
            if url.scheme == DemoSchemeHandler.scheme {          // the demo: bundled page, no server, no key
                web.load(URLRequest(url: url))
                return
            }
            guard let host = url.host else { return }
            let cookies = web.configuration.websiteDataStore.httpCookieStore
            cookies.getAllCookies { all in
                let group = DispatchGroup()
                for c in all where c.name == "sky_token" {
                    group.enter()
                    cookies.delete(c) { group.leave() }
                }
                group.notify(queue: .main) {
                    let props: [HTTPCookiePropertyKey: Any] = [
                        .domain: host, .path: "/", .name: "sky_token", .value: token, .secure: "TRUE",
                        .expires: Date().addingTimeInterval(365 * 86_400),
                        HTTPCookiePropertyKey("HttpOnly"): "TRUE", .sameSitePolicy: HTTPCookieStringPolicy.sameSiteStrict]
                    guard let cookie = HTTPCookie(properties: props) else { return }
                    cookies.setCookie(cookie) {
                        web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20))
                    }
                }
            }
        }

        // Stay on the dome: main-frame navigation elsewhere opens in Safari instead.
        func webView(_ web: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let target = action.request.url, action.targetFrame?.isMainFrame ?? true else { return decisionHandler(.allow) }
            if target.scheme == "about" { return decisionHandler(.allow) }   // our own blank page
            if target.scheme == parent.url.scheme && target.host == parent.url.host && target.port == parent.url.port { return decisionHandler(.allow) }
            if ["http", "https"].contains(target.scheme ?? "") { UIApplication.shared.open(target) }
            decisionHandler(.cancel)
        }

        func webView(_ web: WKWebView, decidePolicyFor response: WKNavigationResponse,
                     decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode == 401 {
                set(.unauthorized)
                decisionHandler(.cancel)
                return blank(web)
            }
            decisionHandler(.allow)
        }

        func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
            if current == .loading && web.url?.host == parent.url.host { set(.ready) }
        }

        func webView(_ web: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            fail(error, web)
        }

        func webView(_ web: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail(error, web) }

        private func fail(_ error: Error, _ web: WKWebView) {
            let e = error as NSError
            if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return }
            if e.domain == "WebKitErrorDomain" && e.code == 102 { return }   // frame load interrupted (our own cancel)
            set(.unreachable(e.localizedDescription))
            blank(web)
        }

        func webViewWebContentProcessDidTerminate(_ web: WKWebView) { load(web) }
    }
}
