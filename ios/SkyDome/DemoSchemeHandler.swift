import WebKit

/// The demo (App Review, anyone without a dish): serves the page bundled in the app, the "web" folder,
/// at skydome-demo://app/... . web/demo.js then plays the server's part (the live-demo relay feed, else made-up data), so nothing
/// leaves the phone; it only reads the 3D library from its CDN and the relay's public feed.
final class DemoSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "skydome-demo"
    private let root = Bundle.main.resourceURL!.appendingPathComponent("web", isDirectory: true).standardizedFileURL
    private static let types = ["html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8",
                                "css": "text/css; charset=utf-8", "json": "application/json", "svg": "image/svg+xml",
                                "png": "image/png"]
    /// 1×1 transparent PNG: the demo shows no weather radar.
    private static let blankPNG = Data(base64Encoded:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=")!

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        let path = url.path.isEmpty || url.path == "/" ? "/index.html" : url.path
        var body = Data("Not Found".utf8), type = "text/plain", status = 404
        if path.hasPrefix("/api/radar/") {
            (body, type, status) = (Self.blankPNG, "image/png", 200)
        } else {
            let file = root.appendingPathComponent(String(path.dropFirst())).standardizedFileURL
            if file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file) {   // never outside web/
                (body, type, status) = (data, Self.types[file.pathExtension.lowercased()] ?? "application/octet-stream", 200)
            }
        }
        let headers = ["Content-Type": type, "Content-Length": "\(body.count)", "Cache-Control": "no-cache"]
        guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else { return }
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}
