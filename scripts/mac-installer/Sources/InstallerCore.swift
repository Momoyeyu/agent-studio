import Foundation

/// Parsed app version (`0.9.2` or `0.9.2-beta.abc1234`). Numeric components compare first and a
/// release outranks a prerelease with the same numeric core. Prerelease identifiers compare
/// lexically only as a tiebreaker for `Comparable`; `InstallDecision` never treats two beta SHAs
/// on the same numeric core as an upgrade or downgrade.
struct AppVersion: Equatable, Comparable, CustomStringConvertible {
  let numbers: [Int]
  let prerelease: String?
  let raw: String

  init?(_ raw: String) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let parts = trimmed.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
    let numbers = parts[0].split(separator: ".").map { Int($0) }
    guard !numbers.isEmpty, numbers.allSatisfy({ $0 != nil }) else { return nil }
    self.numbers = numbers.compactMap { $0 }
    self.raw = trimmed
    if parts.count == 2, !parts[1].isEmpty {
      self.prerelease = String(parts[1])
    } else {
      self.prerelease = nil
    }
  }

  var description: String { raw }

  func hasSameCore(as other: AppVersion) -> Bool {
    let width = max(numbers.count, other.numbers.count)
    for index in 0..<width {
      let left = index < numbers.count ? numbers[index] : 0
      let right = index < other.numbers.count ? other.numbers[index] : 0
      if left != right { return false }
    }
    return true
  }

  static func == (lhs: AppVersion, rhs: AppVersion) -> Bool {
    !(lhs < rhs) && !(rhs < lhs)
  }

  static func < (lhs: AppVersion, rhs: AppVersion) -> Bool {
    let width = max(lhs.numbers.count, rhs.numbers.count)
    for index in 0..<width {
      let left = index < lhs.numbers.count ? lhs.numbers[index] : 0
      let right = index < rhs.numbers.count ? rhs.numbers[index] : 0
      if left != right { return left < right }
    }
    switch (lhs.prerelease, rhs.prerelease) {
    case (nil, nil): return false
    case (nil, _?): return false
    case (_?, nil): return true
    case let (left?, right?): return left < right
    }
  }
}

/// What the installer is about to do relative to whatever is already in /Applications.
enum InstallDecision: Equatable {
  case freshInstall
  case upgrade(from: String)
  case reinstall(version: String)
  case downgrade(from: String)

  var needsConfirmation: Bool {
    switch self {
    case .freshInstall, .upgrade: return false
    case .reinstall, .downgrade: return true
    }
  }

  static func decide(installedVersion: String?, payloadVersion: String) -> InstallDecision {
    guard let installedVersion else { return .freshInstall }
    guard let installed = AppVersion(installedVersion), let payload = AppVersion(payloadVersion) else {
      return .reinstall(version: payloadVersion)
    }
    if installed.hasSameCore(as: payload), installed.prerelease != nil, payload.prerelease != nil {
      return .reinstall(version: payload.raw)
    }
    if installed == payload { return .reinstall(version: payload.raw) }
    return installed < payload ? .upgrade(from: installed.raw) : .downgrade(from: installed.raw)
  }

  /// Pure confirmation-sheet policy so the destructive-action rules stay unit-tested without
  /// AppKit. A downgrade is tinted destructive and never bound to Return, so a stray Return
  /// activates Cancel instead of installing an older version.
  var confirmSheetPlan: ConfirmSheetPlan? {
    switch self {
    case .freshInstall, .upgrade:
      return nil
    case .reinstall:
      return ConfirmSheetPlan(
        titleKey: "confirm.reinstall.title",
        bodyKey: "confirm.reinstall.body",
        confirmTitleKey: "confirm.reinstall.confirm",
        isConfirmDestructive: false,
        isConfirmDefault: true
      )
    case .downgrade:
      return ConfirmSheetPlan(
        titleKey: "confirm.downgrade.title",
        bodyKey: "confirm.downgrade.body",
        confirmTitleKey: "confirm.downgrade.confirm",
        isConfirmDestructive: true,
        isConfirmDefault: false
      )
    }
  }
}

struct ConfirmSheetPlan: Equatable {
  let titleKey: String
  let bodyKey: String
  let confirmTitleKey: String
  let isConfirmDestructive: Bool
  let isConfirmDefault: Bool
}

/// Same-volume paths for a transactional replace of `/Applications/<Product>.app`.
struct InstallLayout: Equatable {
  let productName: String
  let applicationsDir: URL

  init(productName: String, applicationsDir: URL = URL(fileURLWithPath: "/Applications")) {
    self.productName = productName
    self.applicationsDir = applicationsDir
  }

  var target: URL { applicationsDir.appendingPathComponent("\(productName).app", isDirectory: true) }
  var staging: URL {
    applicationsDir.appendingPathComponent(".\(productName).app.installing", isDirectory: true)
  }
  var backup: URL {
    applicationsDir.appendingPathComponent(".\(productName).app.backup", isDirectory: true)
  }
}

/// Recovery action when a previous installer run died mid-swap.
enum SwapRecovery: Equatable {
  case none
  case restoreBackup
  case discardStaging
  case restoreBackupAndDiscardStaging

  static func resolve(targetExists: Bool, stagingExists: Bool, backupExists: Bool) -> SwapRecovery {
    if !targetExists && backupExists {
      return stagingExists ? .restoreBackupAndDiscardStaging : .restoreBackup
    }
    if stagingExists { return .discardStaging }
    return .none
  }
}

/// Controlled, localizable failure categories. Raw NSError details stay in the log only.
enum InstallerFailure: String, CaseIterable, Equatable {
  case alreadyRunning = "error.alreadyRunning"
  case payloadMissing = "error.payloadMissing"
  case signatureInvalid = "error.signatureInvalid"
  case appStillRunning = "error.appStillRunning"
  case applicationsNotWritable = "error.applicationsNotWritable"
  case copyFailed = "error.copyFailed"
  case swapFailed = "error.swapFailed"
  case cancelled = "error.cancelled"
}

struct InstallerError: Error, Equatable {
  let failure: InstallerFailure
  let detail: String

  init(_ failure: InstallerFailure, detail: String = "") {
    self.failure = failure
    self.detail = detail
  }
}
