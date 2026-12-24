import Darwin
import Foundation

/// Copies an app bundle with `copyfile(3)` so extended attributes, ACLs, permissions, and
/// symlinks survive intact, while reporting real byte-level progress.
final class BundleCopier {
  private final class ProgressBox {
    var copiedInCurrentItem: UInt64 = 0
    var completedBytes: UInt64 = 0
    var totalBytes: UInt64 = 1
    var onProgress: ((Double) -> Void)?
    var isCancelled: () -> Bool = { false }

    func report() {
      let fraction = Double(completedBytes + copiedInCurrentItem) / Double(max(totalBytes, 1))
      onProgress?(min(max(fraction, 0), 1))
    }
  }

  private let fileManager = FileManager.default

  func copyBundle(from source: URL, to destination: URL, isCancelled: @escaping () -> Bool,
                  onProgress: @escaping (Double) -> Void) throws {
    let box = ProgressBox()
    box.totalBytes = max(try measureRegularFileBytes(at: source), 1)
    box.onProgress = onProgress
    box.isCancelled = isCancelled
    box.report()
    try copyItem(at: source, to: destination, box: box)
    box.copiedInCurrentItem = 0
    box.completedBytes = box.totalBytes
    box.report()
  }

  private func measureRegularFileBytes(at url: URL) throws -> UInt64 {
    let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey, .fileSizeKey])
    if values.isSymbolicLink == true { return 0 }
    if values.isRegularFile == true { return UInt64(values.fileSize ?? 0) }
    guard values.isDirectory == true else { return 0 }
    var total: UInt64 = 0
    for child in try fileManager.contentsOfDirectory(at: url, includingPropertiesForKeys: nil) {
      total += try measureRegularFileBytes(at: child)
    }
    return total
  }

  private func copyItem(at source: URL, to destination: URL, box: ProgressBox) throws {
    if box.isCancelled() { throw InstallerError(.cancelled) }
    let values = try source.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
    if values.isSymbolicLink == true {
      let target = try fileManager.destinationOfSymbolicLink(atPath: source.path)
      try fileManager.createSymbolicLink(atPath: destination.path, withDestinationPath: target)
      return
    }
    if values.isDirectory == true {
      try runCopyfile(
        from: source,
        to: destination,
        flags: copyfile_flags_t(COPYFILE_ALL | COPYFILE_RECURSIVE),
        box: box
      )
      return
    }
    try runCopyfile(from: source, to: destination, flags: copyfile_flags_t(COPYFILE_ALL), box: box)
  }

  private func runCopyfile(from source: URL, to destination: URL,
                           flags: copyfile_flags_t, box: ProgressBox) throws {
    guard let state = copyfile_state_alloc() else {
      throw InstallerError(.copyFailed, detail: "copyfile_state_alloc failed")
    }
    defer { copyfile_state_free(state) }
    box.copiedInCurrentItem = 0
    let callback: copyfile_callback_t = { what, stage, state, _, _, context in
      guard let context else { return Int32(COPYFILE_CONTINUE) }
      let box = Unmanaged<ProgressBox>.fromOpaque(context).takeUnretainedValue()
      if box.isCancelled() { return Int32(COPYFILE_QUIT) }
      if stage == COPYFILE_PROGRESS
        && (what == COPYFILE_COPY_DATA || what == COPYFILE_COPY_XATTR || what == COPYFILE_RECURSE_FILE)
      {
        var copied = off_t(0)
        copyfile_state_get(state, UInt32(COPYFILE_STATE_COPIED), &copied)
        box.copiedInCurrentItem = UInt64(max(0, copied))
        box.report()
      }
      return Int32(COPYFILE_CONTINUE)
    }
    copyfile_state_set(
      state,
      UInt32(COPYFILE_STATE_STATUS_CB),
      unsafeBitCast(callback, to: UnsafeRawPointer.self)
    )
    copyfile_state_set(
      state,
      UInt32(COPYFILE_STATE_STATUS_CTX),
      Unmanaged.passUnretained(box).toOpaque()
    )
    let status = copyfile(source.path, destination.path, state, flags)
    let savedErrno = errno
    if status != 0 {
      if box.isCancelled() { throw InstallerError(.cancelled) }
      throw InstallerError(.copyFailed, detail: "copyfile \(source.lastPathComponent): errno \(savedErrno)")
    }
    let size = (try? source.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    box.completedBytes += UInt64(max(0, size))
    box.copiedInCurrentItem = 0
    box.report()
  }
}
