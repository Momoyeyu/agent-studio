import Foundation

/// Standalone assertion runner compiled with `swiftc` alongside `InstallerCore.swift`,
/// `InstallerFlow.swift`, `KernelLockWait.swift`, `Localization.swift`, and `RunningAppProbe.swift`
/// (no XCTest / Xcode required). Driven by `tests/unit/mac-installer-swift.test.ts` in `pnpm test:ci`.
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

func testConfirmSheetPlan() {
  expect(InstallDecision.freshInstall.confirmSheetPlan == nil, "fresh install has no sheet")
  expect(InstallDecision.upgrade(from: "0.9.1").confirmSheetPlan == nil, "upgrade has no sheet")

  let reinstallPlan = InstallDecision.reinstall(version: "0.9.2").confirmSheetPlan
  expectEqual(reinstallPlan?.confirmTitleKey, "confirm.reinstall.confirm", "reinstall confirm key")
  expect(reinstallPlan?.isConfirmDefault == true, "reinstall stays the Return default")
  expect(reinstallPlan?.isConfirmDestructive == false, "reinstall is not destructive")

  let downgradePlan = InstallDecision.downgrade(from: "0.9.3").confirmSheetPlan
  expectEqual(downgradePlan?.confirmTitleKey, "confirm.downgrade.confirm", "downgrade confirm key")
  expect(downgradePlan?.isConfirmDefault == false, "stray Return must never downgrade")
  expect(downgradePlan?.isConfirmDestructive == true, "downgrade button is visually destructive")
}

// MARK: - KernelLockWait (D2a)

func testKernelLockPathResolution() {
  let home = URL(fileURLWithPath: "/Users/tester", isDirectory: true)
  expectEqual(
    KernelLockWait.studioHomeDirectoryName(productName: "Agent Studio", bundleIdentifier: "dev.agentstudio.app"),
    ".agent-studio",
    "stable home dir"
  )
  expectEqual(
    KernelLockWait.studioHomeDirectoryName(
      productName: "Agent Studio Beta",
      bundleIdentifier: "dev.agentstudio.app.beta"
    ),
    ".agent-studio-beta",
    "beta home dir"
  )
  expectEqual(
    KernelLockWait.lockURL(
      productName: "Agent Studio Beta",
      bundleIdentifier: "dev.agentstudio.app.beta",
      homeDirectory: home
    ).path,
    "/Users/tester/.agent-studio-beta/kernel.lock",
    "beta lock path matches release_channel.rs + kernel-lock.ts"
  )
  expectEqual(
    KernelLockWait.lockURL(
      productName: "Agent Studio",
      bundleIdentifier: "dev.agentstudio.app",
      homeDirectory: home
    ).path,
    "/Users/tester/.agent-studio/kernel.lock",
    "stable lock path"
  )
  expectEqual(
    KernelLockWait.lockURL(
      productName: "Agent Studio",
      bundleIdentifier: "dev.agentstudio.app",
      homeDirectory: home,
      environment: ["AGENT_STUDIO_HOME": "  /tmp/custom-home  ", "AGENT_STUDIO_DB": "   "]
    ).path,
    "/tmp/custom-home/kernel.lock",
    "AGENT_STUDIO_HOME wins and blank AGENT_STUDIO_DB is ignored"
  )
  expectEqual(
    KernelLockWait.lockURL(
      productName: "Agent Studio",
      bundleIdentifier: "dev.agentstudio.app",
      homeDirectory: home,
      environment: ["AGENT_STUDIO_HOME": "/tmp/home", "AGENT_STUDIO_DB": "/tmp/elsewhere/dev.db"]
    ).path,
    "/tmp/elsewhere/kernel.lock",
    "AGENT_STUDIO_DB places the lock beside the DB"
  )
}

func testKernelLockOwnerParsingAndProbe() {
  expectEqual(
    KernelLockWait.parseOwnerPid(#"{"pid":4242,"nonce":"n","started_at":1}"#),
    4242,
    "valid lock record"
  )
  expect(KernelLockWait.parseOwnerPid("") == nil, "empty mid-write lock is not parseable")
  expect(KernelLockWait.parseOwnerPid("not json") == nil, "garbage lock is not parseable")
  expect(KernelLockWait.parseOwnerPid(#"{"nonce":"n"}"#) == nil, "missing pid rejected")
  expect(KernelLockWait.parseOwnerPid(#"{"pid":0}"#) == nil, "non-positive pid rejected")
  expect(KernelLockWait.parseOwnerPid(#"{"pid":-5}"#) == nil, "negative pid rejected")

  let dir = URL(fileURLWithPath: NSTemporaryDirectory())
    .appendingPathComponent("installer-lock-test-\(UUID().uuidString)", isDirectory: true)
  try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: dir) }
  let lock = dir.appendingPathComponent("kernel.lock")

  expect(KernelLockWait.probeRelease(at: lock, isAlive: { _ in true }), "absent lock means released")

  try! #"{"pid":4242,"nonce":"n"}"#.write(to: lock, atomically: true, encoding: .utf8)
  expect(!KernelLockWait.probeRelease(at: lock, isAlive: { _ in true }), "live owner keeps waiting")
  expect(KernelLockWait.probeRelease(at: lock, isAlive: { _ in false }), "dead owner is released")
  expect(FileManager.default.fileExists(atPath: lock.path), "probe never deletes the lock file")

  try! "".write(to: lock, atomically: true, encoding: .utf8)
  expect(!KernelLockWait.probeRelease(at: lock, isAlive: { _ in false }), "partial lock keeps waiting")

  expect(KernelLockWait.isProcessAlive(getpid()), "current process is alive")
  let shortLived = Process()
  shortLived.executableURL = URL(fileURLWithPath: "/usr/bin/true")
  try! shortLived.run()
  shortLived.waitUntilExit()
  expect(!KernelLockWait.isProcessAlive(shortLived.processIdentifier), "exited process is not alive")
}

func testKernelLockBoundedWait() {
  var clock: TimeInterval = 0
  var sleeps: [TimeInterval] = []
  var probes = 0
  let releasedOnThirdProbe = KernelLockWait.waitUntilReleased(
    timeout: 5,
    interval: 0.2,
    now: { clock },
    sleep: { sleeps.append($0); clock += $0 },
    isReleased: { probes += 1; return probes >= 3 }
  )
  expect(releasedOnThirdProbe, "returns true once the lock clears")
  expectEqual(probes, 3, "stops polling as soon as released")
  expectEqual(sleeps.count, 2, "sleeps only between failed probes")

  clock = 0
  var elapsedSleeps: TimeInterval = 0
  let timedOut = KernelLockWait.waitUntilReleased(
    timeout: 1.0,
    interval: 0.3,
    now: { clock },
    sleep: { elapsedSleeps += $0; clock += $0 },
    isReleased: { false }
  )
  expect(!timedOut, "held lock times out instead of hanging forever")
  expect(abs(clock - 1.0) < 0.0001, "never oversleeps past the deadline")
  expect(abs(elapsedSleeps - 1.0) < 0.0001, "total sleep equals the bounded timeout")

  var immediateSleeps = 0
  let alreadyFree = KernelLockWait.waitUntilReleased(
    timeout: 5,
    interval: 0.2,
    now: { 0 },
    sleep: { _ in immediateSleeps += 1 },
    isReleased: { true }
  )
  expect(alreadyFree && immediateSleeps == 0, "no delay when no previous kernel holds the lock")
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

// MARK: - InstallerFlow state machine

private let reinstall = InstallDecision.reinstall(version: "0.9.2-beta.498f210")
private let installed = "0.9.2-beta.498f210"

private func env(
  _ isTargetRunning: Bool,
  decision: InstallDecision = reinstall,
  installedVersion: String? = installed
) -> InstallerEnvironment {
  InstallerEnvironment(
    decision: decision,
    installedVersion: installedVersion,
    isTargetRunning: isTargetRunning
  )
}

/// (a) A poll tick while the confirm sheet is open must never enqueue a second sheet.
func testPollNeverStacksSecondConfirmSheet() {
  var flow = InstallerFlow(initialState: .ready(reinstall, installedVersion: installed))
  expectEqual(flow.handle(.primaryAction(env(true))), .none, "running app blocks on Install")
  expectEqual(flow.state, .blockedByRunningApp, "amber card shown")
  expect(flow.state.shouldPollRunningApp, "poll armed on amber card")

  expectEqual(flow.handle(.pollTick(env(false))), .presentConfirm(reinstall), "quit opens confirm")
  expectEqual(flow.state, .confirming(reinstall), "confirming state entered")
  expect(!flow.state.shouldPollRunningApp, "poll disarmed while sheet is open")

  for _ in 0..<10 {
    expectEqual(flow.handle(.pollTick(env(false))), .none, "poll tick during confirm is a no-op")
    expectEqual(flow.state, .confirming(reinstall), "state stays confirming")
  }
  expectEqual(flow.handle(.primaryAction(env(false))), .none, "primary action during confirm is a no-op")
  expectEqual(flow.state, .confirming(reinstall), "primary action does not leave confirming")
}

/// (b) Confirm -> target running again -> blocked -> target quits -> installs with no 2nd prompt.
func testConfirmWhileRunningAgainResumesWithoutSecondPrompt() {
  var flow = InstallerFlow(initialState: .blockedByRunningApp)
  expectEqual(flow.handle(.pollTick(env(false))), .presentConfirm(reinstall), "quit opens confirm")

  expectEqual(
    flow.handle(.confirmResponse(confirmed: true, environment: env(true))),
    .none,
    "confirm while target restarted does not begin install"
  )
  expectEqual(flow.state, .blockedByRunningApp, "returns to amber card")
  expect(flow.state.shouldPollRunningApp, "poll re-armed on amber card")

  expectEqual(flow.handle(.pollTick(env(false))), .beginInstall, "second quit installs directly")
  expectEqual(flow.state, .installing, "installing without a second prompt")
}

/// Same guarantee when the app restarts mid-install (`AppInstaller` throws `.appStillRunning`).
func testAppStillRunningDuringInstallKeepsConfirmation() {
  var flow = InstallerFlow(initialState: .confirming(reinstall))
  expectEqual(
    flow.handle(.confirmResponse(confirmed: true, environment: env(false))),
    .beginInstall,
    "confirmed with target quit begins install"
  )
  expectEqual(
    flow.handle(.installFinished(.failed(InstallerError(.appStillRunning)), environment: env(true))),
    .none,
    "appStillRunning returns to amber card"
  )
  expectEqual(flow.state, .blockedByRunningApp, "blocked after appStillRunning")
  expectEqual(flow.handle(.pollTick(env(false))), .beginInstall, "resumes without a second prompt")
}

/// (c) Confirm -> Cancel -> ready/blocked with no stray timer and no reused confirmation.
func testCancelFromConfirmLeavesNoStrayTimer() {
  var quitFlow = InstallerFlow(initialState: .confirming(reinstall))
  expectEqual(quitFlow.handle(.confirmResponse(confirmed: false, environment: env(false))), .none, "cancel")
  expectEqual(
    quitFlow.state,
    .ready(reinstall, installedVersion: installed),
    "cancel with target quit returns to ready"
  )
  expect(!quitFlow.state.shouldPollRunningApp, "no poll timer in ready")
  expectEqual(quitFlow.handle(.pollTick(env(false))), .none, "stray tick ignored in ready")

  var runningFlow = InstallerFlow(initialState: .confirming(reinstall))
  expectEqual(
    runningFlow.handle(.confirmResponse(confirmed: false, environment: env(true))),
    .none,
    "cancel while running"
  )
  expectEqual(runningFlow.state, .blockedByRunningApp, "cancel while running returns to amber card")
  expect(runningFlow.state.shouldPollRunningApp, "poll armed on amber card")
  expectEqual(
    runningFlow.handle(.pollTick(env(false))),
    .presentConfirm(reinstall),
    "cancelled intent is never reused"
  )
}

func testFlowGuardsAndRecoveryPaths() {
  var fresh = InstallerFlow(initialState: .ready(.freshInstall, installedVersion: nil))
  expectEqual(
    fresh.handle(.primaryAction(env(false, decision: .freshInstall, installedVersion: nil))),
    .beginInstall,
    "fresh install needs no confirmation"
  )
  expectEqual(fresh.state, .installing, "fresh install enters installing")
  expectEqual(fresh.handle(.primaryAction(env(false))), .none, "primary ignored while installing")
  expectEqual(fresh.handle(.pollTick(env(false))), .none, "poll ignored while installing")
  expectEqual(
    fresh.handle(.installFinished(.failed(InstallerError(.cancelled)), environment: env(false, decision: .freshInstall, installedVersion: nil))),
    .none,
    "cancelled install"
  )
  expectEqual(fresh.state, .ready(.freshInstall, installedVersion: nil), "cancelled returns to ready")

  var blocked = InstallerFlow(initialState: .blockedByRunningApp)
  expectEqual(blocked.handle(.primaryAction(env(true))), .none, "continue while running is a no-op")
  expectEqual(blocked.state, .blockedByRunningApp, "stays blocked while running")
  expectEqual(blocked.handle(.primaryAction(env(false))), .presentConfirm(reinstall), "manual continue works")

  var failed = InstallerFlow(initialState: .failed(.copyFailed))
  expectEqual(failed.handle(.primaryAction(env(false))), .none, "retry has no immediate effect")
  expectEqual(failed.state, .ready(reinstall, installedVersion: installed), "retry returns to ready")

  var finishing = InstallerFlow(initialState: .installing)
  expectEqual(finishing.handle(.installFinished(.installed, environment: env(false))), .none, "success")
  expectEqual(finishing.state, .done, "success enters done")
}

@main
enum InstallerCoreTestRunner {
  static func main() {
    testAppVersion()
    testInstallDecision()
    testConfirmSheetPlan()
    testKernelLockPathResolution()
    testKernelLockOwnerParsingAndProbe()
    testKernelLockBoundedWait()
    testSwapRecovery()
    testLocalization()
    testRunningAppProbePathMatch()
    testPollNeverStacksSecondConfirmSheet()
    testConfirmWhileRunningAgainResumesWithoutSecondPrompt()
    testAppStillRunningDuringInstallKeepsConfirmation()
    testCancelFromConfirmLeavesNoStrayTimer()
    testFlowGuardsAndRecoveryPaths()

    if failures > 0 {
      FileHandle.standardError.write(Data("\(failures) assertion(s) failed\n".utf8))
      exit(1)
    }
    print("InstallerCoreTests: all assertions passed")
  }
}
