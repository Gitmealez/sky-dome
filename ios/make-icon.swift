// Draws the app icon in Hexxed's colours: a copper sky dome with elevation rings on near-black, a green
// beam to the satellite it's on, and the trail of where it swept. Run: swift ios/make-icon.swift ios/SkyDome/Assets.xcassets/AppIcon.appiconset/icon.png
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let size = 1024
let out = CommandLine.arguments.dropFirst().first ?? "icon.png"
let cs = CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!   // opaque, as the App Store requires
func rgb(_ r: Double, _ g: Double, _ b: Double, _ a: Double = 1) -> CGColor { CGColor(colorSpace: cs, components: [r, g, b, a])! }

let copper = (0.878, 0.576, 0.353), live = (0.239, 1.0, 0.486)       // #E0935A, #3DFF7C
// background: #060708 with a faint warm glow inside the dome
ctx.setFillColor(rgb(6 / 255, 7 / 255, 8 / 255)); ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
let glow = CGGradient(colorsSpace: cs, colors: [rgb(0.13, 0.095, 0.07), rgb(6 / 255, 7 / 255, 8 / 255)] as CFArray, locations: [0, 1])!
ctx.drawRadialGradient(glow, startCenter: CGPoint(x: 512, y: 470), startRadius: 0, endCenter: CGPoint(x: 512, y: 470), endRadius: 520, options: [])

let c = CGPoint(x: 512, y: 330)       // dome base center (CoreGraphics y is up)
let R = 380.0
// horizon
ctx.setStrokeColor(rgb(copper.0, copper.1, copper.2, 0.6)); ctx.setLineWidth(6)
ctx.move(to: CGPoint(x: c.x - R - 40, y: c.y)); ctx.addLine(to: CGPoint(x: c.x + R + 40, y: c.y)); ctx.strokePath()
// dome outline + elevation rings (seen slightly from the side: ellipse arcs)
for (i, f) in [1.0, 0.82, 0.55, 0.25].enumerated() {
    let rx = R * cos(asin(1 - f) * 0.9 + 0.0) , h = R * f
    ctx.saveGState()
    ctx.setStrokeColor(rgb(copper.0, copper.1, copper.2, i == 0 ? 1 : 0.4)); ctx.setLineWidth(i == 0 ? 10 : 5)
    if i == 0 {
        ctx.addArc(center: c, radius: R, startAngle: 0, endAngle: .pi, clockwise: false)
    } else {
        let y = c.y + R - h * 0.95
        let w = sqrt(max(0, R * R - (y - c.y) * (y - c.y)))
        ctx.addEllipse(in: CGRect(x: c.x - w, y: y - w * 0.16, width: 2 * w, height: w * 0.32))
        _ = rx
    }
    ctx.strokePath(); ctx.restoreGState()
}
// meridian ribs (sky half only)
ctx.saveGState()
ctx.clip(to: CGRect(x: 0, y: c.y, width: Double(size), height: Double(size)))
ctx.setStrokeColor(rgb(copper.0, copper.1, copper.2, 0.28)); ctx.setLineWidth(4)
ctx.addEllipse(in: CGRect(x: c.x - R * 0.55, y: c.y - R, width: 2 * R * 0.55, height: 2 * R)); ctx.strokePath()
ctx.restoreGState()
// where the beam swept + the satellite it's on
let pts = (0..<24).map { i -> CGPoint in
    let t = Double(i) / 23
    let a = Double.pi * (0.18 + 0.5 * t)
    return CGPoint(x: c.x + R * 0.78 * cos(a), y: c.y + R * 0.70 * sin(a))
}
for (i, p) in pts.enumerated() {
    let t = Double(i) / 23
    ctx.setFillColor(rgb(live.0, live.1, live.2, 0.08 + 0.6 * t))
    let r = 6 + 10 * t
    ctx.fillEllipse(in: CGRect(x: p.x - r, y: p.y - r, width: 2 * r, height: 2 * r))
}
let s = pts.last!
// the beam: a soft wide glow under a bright core
for (w, a) in [(54.0, 0.10), (32.0, 0.20), (14.0, 1.0)] {
    ctx.setStrokeColor(rgb(live.0, live.1, live.2, a)); ctx.setLineWidth(w); ctx.setLineCap(.round)
    ctx.move(to: c); ctx.addLine(to: s); ctx.strokePath()
}
ctx.setFillColor(rgb(live.0, live.1, live.2, 0.25)); ctx.fillEllipse(in: CGRect(x: s.x - 44, y: s.y - 44, width: 88, height: 88))
ctx.setFillColor(rgb(1, 1, 1)); ctx.fillEllipse(in: CGRect(x: s.x - 24, y: s.y - 24, width: 48, height: 48))
ctx.setFillColor(rgb(1, 1, 1)); ctx.fillEllipse(in: CGRect(x: c.x - 14, y: c.y - 14, width: 28, height: 28))

let img = ctx.makeImage()!
let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: out) as CFURL, UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(dest, img, nil)
CGImageDestinationFinalize(dest)
print("wrote \(out)")
