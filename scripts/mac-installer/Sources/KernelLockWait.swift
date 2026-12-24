import Darwin
import Foundation

/// Read-only wait for a previous instance's kernel to release `kernel.lock` before launching the
/// freshly installed app. The kernel runs under an external Node binary outside the `.app` bundle,
/// so `RunningAppProbe` cannot see it once the GUI process exits. This helper never deletes the
/// lock file and never signals any process.
enum KernelLockWait {
  /// Bounded above the shell's 11s `QUIT_BUDGET` (`src-tauri/src/quit.rs`) so a slow-but-healthy
  /// shutdown finishes first, while a wedged lock can never stall the installer indefinitely.
  static let defaultTimeout: TimeInterval = 15
  static let pollInterval: TimeInterval = 0.2

  /// Mirrors `ReleaseIdentity::for_channel` in `src-tauri/src/release_channel.rs`.
  static func studioHomeDirectoryName(productName: String, bundleIdentifier: String) -> String {
    if bundleIdentifier.hasSuffix(".beta") || productName.hasSuffix(" Beta") {
      return ".agent-studio-beta"
    }
    return ".agent-studio"
  }

  /// Mirrors `resolve_studio_home` -> `resolve_db_path` -> `kernelLockPath`. LaunchServices hands
  /// the launched app the same login environment this installer inherited, so env overrides match.
  static func lockURL(
    productName: String,
    bundleIdentifier: String,
    homeDirectory: URL,
    environment: [String: String] = [:]
  ) -> URL {
    let dirName = studioHomeDirectoryName(productName: productName, bundleIdentifier: bundleIdentifier)
    let studioHome = nonEmpty(environment["AGENT_STUDIO_HOME"]).map { URL(fileURLWithPath: $0, isDirectory: true) }
      ?? homeDirectory.appendingPathComponent(dirName, isDirectory: true)
    let dbPath = nonEmpty(environment["AGENT_STUDIO_DB"]).map { URL(fileURLWithPath: $0) }
      ?? studioHome.appendingPathComponent("studio.db", isDirectory: false)
    return dbPath.standardizedFileURL
      .deletingLastPathComponent()
      .appendingPathComponent("kernel.lock", isDirectory: false)
  }

  /// Reads the `pid` written by `src/kernel/kernel-lock.ts`. Returns nil for absent, empty, or
  /// malformed content so a writer mid-`open`/`write` keeps the caller waiting instead of racing.
  static func parseOwnerPid(_ contents: String) -> pid_t? {
    guard let data = contents.data(using: .utf8),
          let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let pid = record["pid"] as? Int,
          pid > 0, pid <= Int(Int32.max)
    else { return nil }
    return pid_t(pid)
  }

  /// `kill(pid, 0)` is a pure existence probe; `EPERM` still means the process is alive.
  static func isProcessAlive(_ pid: pid_t) -> Bool {
    if kill(pid, 0) == 0 { return true }
    return errno == EPERM
  }

  static func probeRelease(
    at lockURL: URL,
    fileManager: FileManager = .default,
    isAlive: (pid_t) -> Bool = isProcessAlive
  ) -> Bool {
    guard fileManager.fileExists(atPath: lockURL.path) else { return true }
    guard let contents = try? String(contentsOf: lockURL, encoding: .utf8),
          let pid = parseOwnerPid(contents)
    else { return false }
    return !isAlive(pid)
  }

  /// Polls `isReleased` until it returns true or `timeout` elapses. Callers still launch on
  /// timeout: the new shell retries the lock itself and offers an in-app Retry.
  @discardableResult
  static func waitUntilReleased(
    timeout: TimeInterval = defaultTimeout,
    interval: TimeInterval = pollInterval,
    now: () -> TimeInterval,
    sleep: (TimeInterval) -> Void,
    isReleased: () -> Bool
  ) -> Bool {
    let deadline = now() + max(0, timeout)
    while true {
      if isReleased() { return true }
      let remaining = deadline - now()
      if remaining <= 0 { return false }
      sleep(min(interval, remaining))
    }
  }

  /// Blocking convenience wrapper used by the installer right before `finishAndLaunch`.
  @discardableResult
  static func waitForLockRelease(at lockURL: URL, timeout: TimeInterval = defaultTimeout) -> Bool {
    waitUntilReleased(
      timeout: timeout,
      interval: pollInterval,
      now: { ProcessInfo.processInfo.systemUptime },
      sleep: { Thread.sleep(forTimeInterval: $0) },
      isReleased: { probeRelease(at: lockURL) }
    )
  }

  private static func nonEmpty(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return trimmed
  }
}
