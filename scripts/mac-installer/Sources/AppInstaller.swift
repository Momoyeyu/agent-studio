import AppKit
import Darwin
import Foundation

/// Immutable description of what this installer bundle carries and where it installs.
struct InstallerConfiguration {
  let productName: String
  let bundleIdentifier: String
  let version: String
  let payloadURL: URL
  let layout: InstallLayout

  static func load(bundle: Bundle = .main) throws -> InstallerConfiguration {
    let info = bundle.infoDictionary ?? [:]
    guard let productName = info["ASProductName"] as? String, !productName.isEmpty else {
      throw InstallerError(.payloadMissing, detail: "ASProductName missing from Info.plist")
    }
    let bundleIdentifier = (info["ASTargetBundleIdentifier"] as? String) ?? ""
    let version = (info["CFBundleShortVersionString"] as? String) ?? "0.0.0"
    let payload = bundle.bundleURL
      .appendingPathComponent("Contents/Helpers", isDirectory: true)
      .appendingPathComponent("\(productName).app", isDirectory: true)
    return InstallerConfiguration(
      productName: productName,
      bundleIdentifier: bundleIdentifier,
      version: version,
      payloadURL: payload,
      layout: InstallLayout(productName: productName)
    )
  }
}

/// Advisory `flock` guard keyed by target bundle id so two copies of the same installer
/// cannot race on `/Applications`, while Stable and Beta installers stay independent.
final class SingleInstanceLock {
  private var descriptor: Int32 = -1

  static func acquire(bundleIdentifier: String, directory: URL? = nil) -> SingleInstanceLock? {
    let base = directory ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
    let key = bundleIdentifier.isEmpty ? "dev.agentstudio.installer" : bundleIdentifier
    let lockPath = base.appendingPathComponent("\(key).installer.lock").path
    let fd = open(lockPath, O_CREAT | O_RDWR, 0o644)
    guard fd >= 0 else { return nil }
    guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
      close(fd)
      return nil
    }
    let lock = SingleInstanceLock()
    lock.descriptor = fd
    return lock
  }

  func release() {
    guard descriptor >= 0 else { return }
    flock(descriptor, LOCK_UN)
    close(descriptor)
    descriptor = -1
  }

  deinit { release() }
}

/// Transactional install into `/Applications` with same-volume staging and rollback.
final class AppInstaller {
  let configuration: InstallerConfiguration
  private let fileManager = FileManager.default
  private let copier = BundleCopier()

  init(configuration: InstallerConfiguration) {
    self.configuration = configuration
  }

  func installedVersion() -> String? {
    let plist = configuration.layout.target.appendingPathComponent("Contents/Info.plist")
    guard let info = NSDictionary(contentsOf: plist) as? [String: Any] else { return nil }
    return info["CFBundleShortVersionString"] as? String
  }

  func decision() -> InstallDecision {
    InstallDecision.decide(installedVersion: installedVersion(), payloadVersion: configuration.version)
  }

  func isTargetRunning() -> Bool {
    !RunningAppProbe.runningProcesses(
      inBundle: configuration.layout.target.path,
      bundleIdentifier: configuration.bundleIdentifier
    ).isEmpty
  }

  func install(isCancelled: @escaping () -> Bool, progress: @escaping (Double) -> Void) throws -> URL {
    let layout = configuration.layout
    guard fileManager.fileExists(atPath: configuration.payloadURL.path) else {
      throw InstallerError(.payloadMissing, detail: configuration.payloadURL.path)
    }
    guard !isTargetRunning() else { throw InstallerError(.appStillRunning) }
    guard fileManager.isWritableFile(atPath: layout.applicationsDir.path) else {
      throw InstallerError(.applicationsNotWritable, detail: layout.applicationsDir.path)
    }
    progress(0.02)
    try verifySignature(of: configuration.payloadURL)
    progress(0.05)
    try recoverFromInterruptedSwap()
    try removeIfPresent(layout.staging)
    do {
      try copier.copyBundle(from: configuration.payloadURL, to: layout.staging, isCancelled: isCancelled) {
        progress(0.05 + 0.87 * $0)
      }
    } catch {
      try? removeIfPresent(layout.staging)
      throw error
    }
    if isCancelled() {
      try? removeIfPresent(layout.staging)
      throw InstallerError(.cancelled)
    }
    progress(0.94)
    try swapStagedBundleIntoPlace()
    progress(1.0)
    return layout.target
  }

  /// Launches the freshly installed app via LaunchServices (clean login environment, no
  /// installer env leakage) and schedules a background eject of the source DMG.
  func finishAndLaunch(installedApp: URL) {
    let openConfiguration = NSWorkspace.OpenConfiguration()
    openConfiguration.activates = true
    openConfiguration.createsNewApplicationInstance = false
    NSWorkspace.shared.openApplication(at: installedApp, configuration: openConfiguration) { _, _ in }
    ejectSourceVolumeIfNeeded()
  }

  private func recoverFromInterruptedSwap() throws {
    let layout = configuration.layout
    let recovery = SwapRecovery.resolve(
      targetExists: fileManager.fileExists(atPath: layout.target.path),
      stagingExists: fileManager.fileExists(atPath: layout.staging.path),
      backupExists: fileManager.fileExists(atPath: layout.backup.path)
    )
    switch recovery {
    case .none:
      return
    case .discardStaging:
      try removeIfPresent(layout.staging)
    case .restoreBackup:
      try fileManager.moveItem(at: layout.backup, to: layout.target)
    case .restoreBackupAndDiscardStaging:
      try fileManager.moveItem(at: layout.backup, to: layout.target)
      try removeIfPresent(layout.staging)
    }
  }

  private func swapStagedBundleIntoPlace() throws {
    let layout = configuration.layout
    try removeIfPresent(layout.backup)
    let hadExisting = fileManager.fileExists(atPath: layout.target.path)
    if hadExisting {
      try fileManager.moveItem(at: layout.target, to: layout.backup)
    }
    do {
      try fileManager.moveItem(at: layout.staging, to: layout.target)
    } catch {
      if hadExisting { try? fileManager.moveItem(at: layout.backup, to: layout.target) }
      try? removeIfPresent(layout.staging)
      throw InstallerError(.swapFailed, detail: error.localizedDescription)
    }
    try? removeIfPresent(layout.backup)
  }

  private func removeIfPresent(_ url: URL) throws {
    if fileManager.fileExists(atPath: url.path) { try fileManager.removeItem(at: url) }
  }

  private func verifySignature(of appURL: URL) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
    process.arguments = ["--verify", "--deep", "--strict", appURL.path]
    let pipe = Pipe()
    process.standardError = pipe
    process.standardOutput = FileHandle.nullDevice
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
      let stderr = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
      throw InstallerError(.signatureInvalid, detail: stderr.trimmingCharacters(in: .whitespacesAndNewlines))
    }
  }

  /// When launched from a mounted read-only DMG under `/Volumes/`, detach that volume in a
  /// detached helper after this process exits. Never forces unmount.
  private func ejectSourceVolumeIfNeeded() {
    let bundlePath = Bundle.main.bundleURL.resolvingSymlinksInPath().path
    guard bundlePath.hasPrefix("/Volumes/") else { return }
    let components = bundlePath.split(separator: "/")
    guard components.count >= 2 else { return }
    let mountPoint = "/Volumes/\(components[1])"
    let script = "sleep 1; /usr/bin/hdiutil detach \"$1\" -quiet >/dev/null 2>&1 || true"
    let helper = Process()
    helper.executableURL = URL(fileURLWithPath: "/bin/sh")
    helper.arguments = ["-c", script, "sh", mountPoint]
    try? helper.run()
  }
}
