import ActivityKit
import Foundation

/// A Live Activity counting down to one pass you picked in Tonight. Everything it shows is fixed when it
/// starts (the countdown is a system timer), so it needs no updates and no push. After the pass it goes stale
/// and the app ends it the next time it opens.
struct PassAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {}

    var name: String          // "ISS", "Launch train", "Low flyer"…
    var kind: String          // station, train, low, faint
    var start: Date
    var end: Date
    var maxEl: Int
    var from: String          // compass points
    var to: String
    var created: Date
}
