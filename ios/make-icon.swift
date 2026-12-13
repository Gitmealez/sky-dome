// Draws the app icon: a dark sky dome with elevation rings, a red north rib and a phosphor
// satellite trail. Run: swift ios/make-icon.swift ios/SkyDome/Assets.xcassets/AppIcon.appiconset/icon.png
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

// background: night with a faint glow near the zenith
ctx.setFillColor(rgb(0.020, 0.024, 0.031)); ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
let glow = CGGradient(colorsSpace: cs, colors: [rgb(0.05, 0.16, 0.22), rgb(0.020, 0.024, 0.031)] as CFArray, locations: [0, 1])!
ctx.drawRadialGradient(glow, startCenter: CGPoint(x: 512, y: 470), startRadius: 0, endCenter: CGPoint(x: 512, y: 470), endRadius: 520, options: [])

let c = CGPoint(x: 512, y: 330)       // dome base center (CoreGraphics y is up)
let R = 380.0
// horizon
ctx.setStrokeColor(rgb(0.0, 0.85, 1.0, 0.55)); ctx.setLineWidth(6)
ctx.move(to: CGPoint(x: c.x - R - 40, y: c.y)); ctx.addLine(to: CGPoint(x: c.x + R + 40, y: c.y)); ctx.strokePath()
// dome outline + elevation rings (seen slightly from the side: ellipse arcs)
for (i, f) in [1.0, 0.82, 0.55, 0.25].enumerated() {
    let rx = R * cos(asin(1 - f) * 0.9 + 0.0) , h = R * f
    ctx.saveGState()
    ctx.setStrokeColor(rgb(0.0, 0.85, 1.0, i == 0 ? 0.9 : 0.35)); ctx.setLineWidth(i == 0 ? 10 : 5)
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
ctx.setStrokeColor(rgb(0.0, 0.85, 1.0, 0.22)); ctx.setLineWidth(4)
ctx.addEllipse(in: CGRect(x: c.x - R * 0.55, y: c.y - R, width: 2 * R * 0.55, height: 2 * R)); ctx.strokePath()
ctx.restoreGState()
// red north rib
ctx.setStrokeColor(rgb(1.0, 0.25, 0.3, 0.9)); ctx.setLineWidth(7)
ctx.move(to: c); ctx.addLine(to: CGPoint(x: c.x, y: c.y + R)); ctx.strokePath()
// phosphor trail + satellite
let pts = (0..<24).map { i -> CGPoint in
    let t = Double(i) / 23
    let a = Double.pi * (0.18 + 0.5 * t)
    return CGPoint(x: c.x + R * 0.78 * cos(a), y: c.y + R * 0.70 * sin(a))
}
for (i, p) in pts.enumerated() {
    let t = Double(i) / 23
    ctx.setFillColor(rgb(0.0, 0.9, 1.0, 0.15 + 0.85 * t))
    let r = 6 + 10 * t
    ctx.fillEllipse(in: CGRect(x: p.x - r, y: p.y - r, width: 2 * r, height: 2 * r))
}
let s = pts.last!
ctx.setFillColor(rgb(1, 1, 1)); ctx.fillEllipse(in: CGRect(x: s.x - 22, y: s.y - 22, width: 44, height: 44))
// boresight
ctx.setStrokeColor(rgb(1, 1, 1, 0.85)); ctx.setLineWidth(6)
ctx.move(to: c); ctx.addLine(to: CGPoint(x: c.x + 70, y: c.y + 250)); ctx.strokePath()
ctx.setFillColor(rgb(1, 1, 1)); ctx.fillEllipse(in: CGRect(x: c.x - 14, y: c.y - 14, width: 28, height: 28))

let img = ctx.makeImage()!
let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: out) as CFURL, UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(dest, img, nil)
CGImageDestinationFinalize(dest)
print("wrote \(out)")
