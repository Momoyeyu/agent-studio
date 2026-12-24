import Foundation

/// Supported installer UI locales. macOS falls back to `en` for anything unrecognized.
enum InstallerLocale: String, CaseIterable {
  case en = "en"
  case zhHans = "zh-Hans"

  /// Simplified-Chinese preferences (`zh-Hans`, `zh-CN`, `zh-SG`, bare `zh`) pick `zh-Hans`;
  /// Traditional Chinese and every other language fall back to `en`.
  static func resolve(preferredLanguages: [String]) -> InstallerLocale {
    for language in preferredLanguages {
      let tag = language.lowercased()
      if tag.hasPrefix("zh-hant") || tag.hasPrefix("zh-tw") || tag.hasPrefix("zh-hk")
        || tag.hasPrefix("zh-mo")
      {
        return .en
      }
      if tag == "zh" || tag.hasPrefix("zh-hans") || tag.hasPrefix("zh-cn")
        || tag.hasPrefix("zh-sg")
      {
        return .zhHans
      }
      if tag.hasPrefix("en") { return .en }
    }
    return .en
  }
}

/// Reads `Localizable.strings` from the bundle's `.lproj` folder with an English fallback.
struct InstallerStrings {
  let locale: InstallerLocale
  private let table: [String: String]
  private let fallback: [String: String]

  init(bundle: Bundle = .main, preferredLanguages: [String] = Locale.preferredLanguages) {
    self.locale = InstallerLocale.resolve(preferredLanguages: preferredLanguages)
    self.fallback = InstallerStrings.loadTable(bundle: bundle, locale: .en)
    self.table =
      locale == .en ? fallback : InstallerStrings.loadTable(bundle: bundle, locale: locale)
  }

  static func loadTable(bundle: Bundle, locale: InstallerLocale) -> [String: String] {
    guard
      let path = bundle.path(
        forResource: "Localizable",
        ofType: "strings",
        inDirectory: "\(locale.rawValue).lproj"
      ),
      let raw = NSDictionary(contentsOfFile: path) as? [String: String]
    else { return [:] }
    return raw
  }

  func text(_ key: String, _ args: CVarArg...) -> String {
    let template = table[key] ?? fallback[key] ?? key
    guard !args.isEmpty else { return template }
    return String(format: template, locale: Locale(identifier: "en_US_POSIX"), arguments: args)
  }
}
