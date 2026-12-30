import WebKit

/// The demo (App Review, anyone without a dish): serves the page bundled in the app, the "web" folder,
/// at skydome-demo://app/... . web/demo.js then plays the server's part (the live-demo relay feed, else made-up data), so nothing
/// leaves the phone; it only reads the relay's public feed. The 3D library is in the folder too.
final class DemoSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "skydome-demo"
    private let root = Bundle.main.resourceURL!.appendingPathComponent("web", isDirectory: true).standardizedFileURL
    private static let types = ["html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8",
                                "css": "text/css; charset=utf-8", "json": "application/json", "svg": "image/svg+xml",
                                "png": "image/png"]

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        let path = url.path.isEmpty || url.path == "/" ? "/index.html" : url.path
        var body = Data("Not Found".utf8), type = "text/plain", status = 404
        let file = root.appendingPathComponent(String(path.dropFirst())).standardizedFileURL
        if file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file) {   // never outside web/
            (body, type, status) = (data, Self.types[file.pathExtension.lowercased()] ?? "application/octet-stream", 200)
        }
        let headers = ["Content-Type": type, "Content-Length": "\(body.count)", "Cache-Control": "no-cache"]
        guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else { return }
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}
