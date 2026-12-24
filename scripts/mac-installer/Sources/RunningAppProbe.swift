import AppKit
import Darwin
import Foundation

/// Read-only detection of processes executing from inside an app bundle. This probe never
/// signals, terminates, or otherwise touches any process.
enum RunningAppProbe {
  private static let maxPathSize = 4096

  /// True when `candidatePath` is the bundle's main executable or any helper inside it.
  static func path(_ candidatePath: String, isInsideBundle bundlePath: String) -> Bool {
    let bundle = bundlePath.hasSuffix("/") ? String(bundlePath.dropLast()) : bundlePath
    guard !bundle.isEmpty else { return false }
    if candidatePath == bundle { return true }
    return candidatePath.hasPrefix("\(bundle)/")
  }

  static func executablePaths(ofAllProcessesExcepting excludedPid: pid_t) -> [String] {
    let capacity = 8192
    var pids = [pid_t](repeating: 0, count: capacity)
    let byteCount = proc_listpids(UInt32(PROC_ALL_PIDS), 0, &pids, Int32(capacity * MemoryLayout<pid_t>.size))
    guard byteCount > 0 else { return [] }
    let count = min(Int(byteCount) / MemoryLayout<pid_t>.size, capacity)
    var buffer = [CChar](repeating: 0, count: maxPathSize)
    var paths: [String] = []
    for index in 0..<count {
      let pid = pids[index]
      if pid <= 0 || pid == excludedPid { continue }
      let length = proc_pidpath(pid, &buffer, UInt32(maxPathSize))
      if length > 0 { paths.append(String(cString: buffer)) }
    }
    return paths
  }

  /// Combines LaunchServices' view of the GUI app with a raw executable-path scan so helper
  /// children (the bundled Node kernel, PTYs) also block a bundle swap.
  static func runningProcesses(inBundle bundlePath: String, bundleIdentifier: String) -> [String] {
    let selfPid = ProcessInfo.processInfo.processIdentifier
    var hits = executablePaths(ofAllProcessesExcepting: selfPid).filter {
      path($0, isInsideBundle: bundlePath)
    }
    if !bundleIdentifier.isEmpty {
      let target = URL(fileURLWithPath: bundlePath).resolvingSymlinksInPath().path
      for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundleIdentifier)
      where app.processIdentifier != selfPid {
        if let bundlePath = app.bundleURL?.resolvingSymlinksInPath().path, bundlePath != target {
          continue
        }
        let executable = app.executableURL?.path ?? app.bundleURL?.path ?? "pid \(app.processIdentifier)"
        if !hits.contains(executable) { hits.append(executable) }
      }
    }
    return hits
  }
}
