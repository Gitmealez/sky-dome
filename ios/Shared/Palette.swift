import SwiftUI

/// Hexxed's colours, shared by the app and the widget. The web page has the same ones in web/style.css.
extension ShapeStyle where Self == Color {
    static var copper: Color { Color(red: 0xE0 / 255, green: 0x93 / 255, blue: 0x5A / 255) }   // buttons, links, icons
    static var copperLight: Color { Color(red: 0xF0 / 255, green: 0xBD / 255, blue: 0x94 / 255) }   // whatever is picked out
    static var onCopper: Color { Color(red: 0x14 / 255, green: 0x0A / 255, blue: 0x04 / 255) }   // text on copper
    /// Live only: the dish is up, the satellite it's on.
    static var live: Color { Color(red: 0x3D / 255, green: 0xFF / 255, blue: 0x7C / 255) }
    static var night: Color { Color(red: 6 / 255, green: 7 / 255, blue: 8 / 255) }
    /// A warning: clearly yellower than copper.
    static var caution: Color { Color(red: 0xFF / 255, green: 0xC9 / 255, blue: 0x4D / 255) }
}
