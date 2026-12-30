import Darwin
import Foundation

enum KernelLockWait {
  static let defaultTimeout: TimeInterval = 15
  static let pollInterval: TimeInterval = 0.2

  static func studioHomeDirectoryName(productName: String, bundleIdentifier: String) -> String {
    if bundleIdentifier.hasSuffix(".beta") || productName.hasSuffix(" Beta") {
      return ".agent-studio-beta"
    }
    return ".agent-studio"
  }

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

  static func parseOwnerPid(_ contents: String) -> pid_t? {
    guard let data = contents.data(using: .utf8),
          let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let pid = record["pid"] as? Int,
          pid > 0, pid <= Int(Int32.max)
    else { return nil }
    return pid_t(pid)
  }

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
