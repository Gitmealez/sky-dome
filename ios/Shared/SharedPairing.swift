import Foundation
import Security

/// The pairing (server address, key, and whether the demo is on), shared by the app and its widget through
/// one keychain access group. The group's name comes from Info.plist (SkyKeychainGroup), filled in from build
/// settings when the app is built, so no team or bundle ID is ever written in the source.
///
/// These items use their own account names ("shared-…"), so they can never be confused with Sky Dome 1.0's
/// key item ("server-token"), which DomeStore moves over and deletes only after the shared copy reads back.
enum SharedPairing {
    private static let service = "skydome"
    static let tokenAccount = "shared-token"
    static let urlAccount = "shared-url"
    static let modeAccount = "shared-mode"           // "live", "demo" or "none"

    private static var group: String? {
        guard let g = Bundle.main.object(forInfoDictionaryKey: "SkyKeychainGroup") as? String,
              !g.isEmpty, !g.contains("$(") else { return nil }
        return g
    }

    private static func query(_ account: String) -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                kSecAttrService as String: service,
                                kSecAttrAccount as String: account]
        if let group { q[kSecAttrAccessGroup as String] = group }
        return q
    }

    static func read(_ account: String) -> String? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Update in place, or add if missing: the old value is never deleted before the new one is stored.
    @discardableResult
    static func write(_ account: String, _ value: String) -> Bool {
        let q = query(account)
        var status = SecItemUpdate(q as CFDictionary, [kSecValueData as String: Data(value.utf8)] as CFDictionary)
        if status == errSecItemNotFound {
            var add = q
            add[kSecValueData as String] = Data(value.utf8)
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(add as CFDictionary, nil)
        }
        return status == errSecSuccess && read(account) == value
    }

    static func delete(_ account: String) { SecItemDelete(query(account) as CFDictionary) }

    static var token: String? { read(tokenAccount) }
    static var serverURL: URL? { read(urlAccount).flatMap(URL.init(string:)) }
    static var mode: String { read(modeAccount) ?? "none" }
}
