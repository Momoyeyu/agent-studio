import Foundation

/// Standalone assertion runner compiled with `swiftc` alongside `InstallerCore.swift`,
/// `Localization.swift`, and `RunningAppProbe.swift` (no XCTest / Xcode required).
private var failures = 0

private func expect(_ condition: @autoclosure () -> Bool, _ label: String) {
  if !condition() {
    failures += 1
    FileHandle.standardError.write(Data("FAIL: \(label)\n".utf8))
  }
}

private func expectEqual<T: Equatable>(_ actual: T, _ expected: T, _ label: String) {
  if actual != expected {
    failures += 1
    FileHandle.standardError.write(Data("FAIL: \(label) — got \(actual), want \(expected)\n".utf8))
  }
}

func testAppVersion() {
  expect(AppVersion("") == nil, "empty version rejected")
  expect(AppVersion("abc") == nil, "non-numeric version rejected")
  expect(AppVersion("0.9.x") == nil, "partial non-numeric rejected")
  expect(AppVersion("0.9.2-beta.abc1234")?.prerelease == "beta.abc1234", "prerelease parsed")
  expect(AppVersion("0.9.2")! > AppVersion("0.9.2-beta.abc1234")!, "release outranks prerelease")
  expect(AppVersion("0.10.0")! > AppVersion("0.9.9")!, "numeric not lexical compare")
  expect(AppVersion("1.0")! == AppVersion("1.0.0")!, "trailing zero core equality")
  expect(AppVersion("1.0")!.hasSameCore(as: AppVersion("1.0.0-beta.1")!), "same core across prerelease")
}

func testInstallDecision() {
  expectEqual(
    InstallDecision.decide(installedVersion: nil, payloadVersion: "0.9.2"),
    .freshInstall,
    "fresh install"
  )
  expectEqual(
    InstallDecision.decide(installedVersion: "0.9.1", payloadVersion: "0.9.2"),
    .upgrade(from: "0.9.1"),
    "stable upgrade"
  )
  expectEqual(
    InstallDecision.decide(installedVersion: "0.9.2", payloadVersion: "0.9.2"),
    .reinstall(version: "0.9.2"),
    "same version reinstall"
  )
  expectEqual(
    InstallDecision.decide(installedVersion: "0.9.3", payloadVersion: "0.9.2"),
    .downgrade(from: "0.9.3"),
    "downgrade"
  )
  expectEqual(
    InstallDecision.decide(installedVersion: "0.9.2-beta.aaa1111", payloadVersion: "0.9.2-beta.bbb2222"),
    .reinstall(version: "0.9.2-beta.bbb2222"),
    "same-core beta SHAs are reinstall, never upgrade/downgrade"
  )
  expectEqual(
    InstallDecision.decide(installedVersion: "0.9.2-beta.aaa1111", payloadVersion: "0.9.2"),
    .upgrade(from: "0.9.2-beta.aaa1111"),
    "beta to stable upgrade"
  )
  expectEqual(
    InstallDecision.decide(installedVersion: "0.9.2", payloadVersion: "0.9.2-beta.bbb2222"),
    .downgrade(from: "0.9.2"),
    "stable to beta downgrade"
  )
  expect(!InstallDecision.freshInstall.needsConfirmation, "fresh needs no confirm")
  expect(!InstallDecision.upgrade(from: "0.9.1").needsConfirmation, "upgrade needs no confirm")
  expect(InstallDecision.reinstall(version: "0.9.2").needsConfirmation, "reinstall confirms")
  expect(InstallDecision.downgrade(from: "0.9.3").needsConfirmation, "downgrade confirms")
}

func testSwapRecovery() {
  expectEqual(
    SwapRecovery.resolve(targetExists: true, stagingExists: false, backupExists: false),
    .none,
    "clean state"
  )
  expectEqual(
    SwapRecovery.resolve(targetExists: true, stagingExists: true, backupExists: false),
    .discardStaging,
    "stale staging only"
  )
  expectEqual(
    SwapRecovery.resolve(targetExists: false, stagingExists: false, backupExists: true),
    .restoreBackup,
    "died after moving target to backup"
  )
  expectEqual(
    SwapRecovery.resolve(targetExists: false, stagingExists: true, backupExists: true),
    .restoreBackupAndDiscardStaging,
    "died mid-swap with both backup and staging"
  )
  expectEqual(
    SwapRecovery.resolve(targetExists: true, stagingExists: true, backupExists: true),
    .discardStaging,
    "target present keeps target and drops staging"
  )
}

func testLocalization() {
  expectEqual(InstallerLocale.resolve(preferredLanguages: ["zh-Hans-CN"]), .zhHans, "zh-Hans-CN")
  expectEqual(InstallerLocale.resolve(preferredLanguages: ["zh-CN"]), .zhHans, "zh-CN")
  expectEqual(InstallerLocale.resolve(preferredLanguages: ["zh-SG"]), .zhHans, "zh-SG")
  expectEqual(InstallerLocale.resolve(preferredLanguages: ["zh"]), .zhHans, "bare zh")
  expectEqual(InstallerLocale.resolve(preferredLanguages: ["zh-Hant-TW"]), .en, "zh-Hant -> en")
  expectEqual(InstallerLocale.resolve(preferredLanguages: ["zh-TW"]), .en, "zh-TW -> en")
  expectEqual(InstallerLocale.resolve(preferredLanguages: ["ja-JP", "zh-CN"]), .zhHans, "fallback to second pref")
  expectEqual(InstallerLocale.resolve(preferredLanguages: []), .en, "empty prefs -> en")
}

func testRunningAppProbePathMatch() {
  let app = "/Applications/Agent Studio.app"
  expect(RunningAppProbe.path("\(app)/Contents/MacOS/agent-studio", isInsideBundle: app), "main exe")
  expect(
    RunningAppProbe.path("\(app)/Contents/Resources/runtime/node/bin/node", isInsideBundle: app),
    "bundled node helper"
  )
  expect(
    !RunningAppProbe.path("/Applications/Agent Studio Beta.app/Contents/MacOS/agent-studio", isInsideBundle: app),
    "stable probe ignores beta bundle"
  )
  expect(
    !RunningAppProbe.path("/Applications/Agent Studio.app.backup/Contents/MacOS/x", isInsideBundle: app),
    "sibling prefix not matched"
  )
}

testAppVersion()
testInstallDecision()
testSwapRecovery()
testLocalization()
testRunningAppProbePathMatch()

if failures > 0 {
  FileHandle.standardError.write(Data("\(failures) assertion(s) failed\n".utf8))
  exit(1)
}
print("InstallerCoreTests: all assertions passed")
