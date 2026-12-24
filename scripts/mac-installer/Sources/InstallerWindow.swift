import AppKit

/// Owns the installer window and drives the ready -> installing -> done/failed workflow.
final class InstallerCoordinator: NSObject, NSWindowDelegate {
  private let strings: InstallerStrings
  private let installer: AppInstaller?
  private let window: NSWindow
  private let canvas: InstallerView
  private var state: InstallerViewState = .blockedByRunningApp
  private var cancelRequested = false
  private var pendingInstall: (decision: InstallDecision, isConfirmed: Bool)?
  private var runningPollTimer: Timer?

  init(strings: InstallerStrings, installer: AppInstaller?, startupFailure: InstallerFailure?,
       productName: String, version: String) {
    self.strings = strings
    self.installer = installer
    self.canvas = InstallerView(
      strings: strings,
      productName: productName,
      version: version,
      icon: NSApp.applicationIconImage
    )
    self.window = NSWindow(
      contentRect: NSRect(origin: .zero, size: InstallerTheme.windowSize),
      styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    super.init()

    window.title = productName
    window.titlebarAppearsTransparent = true
    window.titleVisibility = .hidden
    window.isMovableByWindowBackground = true
    window.appearance = NSAppearance(named: .darkAqua)
    window.backgroundColor = InstallerTheme.color(0x0D111F)
    window.isReleasedWhenClosed = false
    window.contentView = canvas
    window.delegate = self
    window.center()

    canvas.onPrimaryAction = { [weak self] in self?.handlePrimaryAction() }
    canvas.onSecondaryAction = { NSApp.terminate(nil) }

    if let startupFailure {
      transition(to: .failed(startupFailure))
    } else {
      presentReadyState()
    }
  }

  func show() {
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(canvas.primaryButton)
    NSApp.activate(ignoringOtherApps: true)
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    if case .installing = state {
      cancelRequested = true
      return false
    }
    return true
  }

  private func transition(to newState: InstallerViewState) {
    state = newState
    canvas.render(newState)
    let isInstalling: Bool
    if case .installing = newState { isInstalling = true } else { isInstalling = false }
    window.standardWindowButton(.closeButton)?.isEnabled = !isInstalling
    window.makeFirstResponder(canvas.primaryButton)
    updateRunningPoll(for: newState)
  }

  /// While the amber running-app card is up, poll read-only so installation resumes on its own
  /// as soon as the user quits the app. The Continue button stays as a manual fallback.
  private func updateRunningPoll(for newState: InstallerViewState) {
    runningPollTimer?.invalidate()
    runningPollTimer = nil
    guard newState == .blockedByRunningApp else { return }
    let timer = Timer(timeInterval: 0.75, repeats: true) { [weak self] _ in
      self?.continueIfTargetQuit()
    }
    timer.tolerance = 0.25
    RunLoop.main.add(timer, forMode: .common)
    runningPollTimer = timer
  }

  private func continueIfTargetQuit() {
    guard state == .blockedByRunningApp, let installer, !installer.isTargetRunning() else { return }
    proceedWithPendingInstall()
  }

  private func proceedWithPendingInstall() {
    guard let installer else { return }
    let pending = pendingInstall ?? (installer.decision(), false)
    pendingInstall = nil
    proceed(with: pending.decision, isConfirmed: pending.isConfirmed)
  }

  private func proceed(with decision: InstallDecision, isConfirmed: Bool = false) {
    guard decision.needsConfirmation, !isConfirmed else {
      beginInstall()
      return
    }
    confirm(decision) { [weak self] confirmed in
      guard let self else { return }
      guard confirmed else {
        self.presentReadyState()
        return
      }
      self.pendingInstall = (decision, true)
      self.beginInstall()
    }
  }

  private func presentReadyState() {
    guard let installer else {
      transition(to: .failed(.payloadMissing))
      return
    }
    transition(to: .ready(installer.decision(), installedVersion: installer.installedVersion()))
  }

  private func handlePrimaryAction() {
    switch state {
    case .ready(let decision, _):
      guard let installer else { return }
      if installer.isTargetRunning() {
        pendingInstall = (decision, false)
        transition(to: .blockedByRunningApp)
        return
      }
      proceed(with: decision)
    case .blockedByRunningApp:
      guard let installer else { return }
      if installer.isTargetRunning() {
        NSSound.beep()
        return
      }
      proceedWithPendingInstall()
    case .failed:
      presentReadyState()
    case .installing, .done:
      return
    }
  }

  private func confirm(_ decision: InstallDecision, completion: @escaping (Bool) -> Void) {
    let product = installer?.configuration.productName ?? ""
    let alert = NSAlert()
    switch decision {
    case let .reinstall(version):
      alert.messageText = strings.text("confirm.reinstall.title", product)
      alert.informativeText = strings.text("confirm.reinstall.body", product, version)
      alert.addButton(withTitle: strings.text("confirm.reinstall.confirm"))
    case let .downgrade(from):
      alert.messageText = strings.text("confirm.downgrade.title")
      alert.informativeText = strings.text("confirm.downgrade.body", from, installer?.configuration.version ?? "")
      alert.addButton(withTitle: strings.text("confirm.downgrade.confirm"))
    case .freshInstall, .upgrade:
      completion(true)
      return
    }
    alert.addButton(withTitle: strings.text("action.cancel"))
    alert.alertStyle = .warning
    alert.beginSheetModal(for: window) { response in
      completion(response == .alertFirstButtonReturn)
    }
  }

  private func beginInstall() {
    guard let installer else { return }
    cancelRequested = false
    transition(to: .installing(fraction: 0))
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      do {
        let installed = try installer.install(
          isCancelled: { self?.cancelRequested ?? false },
          progress: { fraction in
            DispatchQueue.main.async { self?.canvas.updateProgress(fraction) }
          }
        )
        DispatchQueue.main.async { self?.handleSuccess(installed: installed) }
      } catch let error as InstallerError {
        NSLog("Agent Studio Installer failed (%@): %@", error.failure.rawValue, error.detail)
        DispatchQueue.main.async { self?.handleFailure(error.failure) }
      } catch {
        NSLog("Agent Studio Installer failed: %@", error.localizedDescription)
        DispatchQueue.main.async { self?.handleFailure(.copyFailed) }
      }
    }
  }

  private func handleSuccess(installed: URL) {
    transition(to: .done)
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.1) { [weak self] in
      self?.installer?.finishAndLaunch(installedApp: installed)
      NSApp.terminate(nil)
    }
  }

  private func handleFailure(_ failure: InstallerFailure) {
    if failure == .cancelled {
      presentReadyState()
      return
    }
    if failure == .appStillRunning {
      transition(to: .blockedByRunningApp)
      return
    }
    transition(to: .failed(failure))
  }
}
