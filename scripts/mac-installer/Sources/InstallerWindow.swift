import AppKit

/// Owns the installer window and renders the `InstallerFlow` state machine onto AppKit.
final class InstallerCoordinator: NSObject, NSWindowDelegate {
  private static let successDwell: TimeInterval = 1.1

  private let strings: InstallerStrings
  private let installer: AppInstaller?
  private let window: NSWindow
  private let canvas: InstallerView
  private var flow: InstallerFlow
  private var cancelRequested = false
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
    if let startupFailure {
      self.flow = InstallerFlow(initialState: .failed(startupFailure))
    } else if let installer {
      self.flow = InstallerFlow(
        initialState: .ready(installer.decision(), installedVersion: installer.installedVersion())
      )
    } else {
      self.flow = InstallerFlow(initialState: .failed(.payloadMissing))
    }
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
    render(flow.state)
  }

  func show() {
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(canvas.primaryButton)
    NSApp.activate(ignoringOtherApps: true)
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    if flow.state == .installing {
      cancelRequested = true
      return false
    }
    return true
  }

  func windowWillClose(_ notification: Notification) {
    runningPollTimer?.invalidate()
    runningPollTimer = nil
  }

  private func environment(for installer: AppInstaller) -> InstallerEnvironment {
    InstallerEnvironment(
      decision: installer.decision(),
      installedVersion: installer.installedVersion(),
      isTargetRunning: installer.isTargetRunning()
    )
  }

  private func send(_ event: InstallerFlowEvent) {
    let previous = flow.state
    let effect = flow.handle(event)
    if flow.state != previous { render(flow.state) }
    perform(effect)
  }

  private func render(_ state: InstallerFlowState) {
    switch state {
    case let .ready(decision, installedVersion):
      canvas.render(.ready(decision, installedVersion: installedVersion))
    case .installing:
      canvas.render(.installing(fraction: 0))
    case .blockedByRunningApp:
      canvas.render(.blockedByRunningApp)
    case .done:
      canvas.render(.done)
    case let .failed(failure):
      canvas.render(.failed(failure))
    case .confirming:
      // Leave the card underneath in place; the confirm sheet sits above it.
      break
    }
    window.standardWindowButton(.closeButton)?.isEnabled = state != .installing
    if !state.isConfirming { window.makeFirstResponder(canvas.primaryButton) }
    updateRunningPoll(for: state)
  }

  private func perform(_ effect: InstallerFlowEffect) {
    switch effect {
    case .none:
      return
    case let .presentConfirm(decision):
      confirm(decision) { [weak self] confirmed in
        guard let self, let installer = self.installer else { return }
        self.send(.confirmResponse(confirmed: confirmed, environment: self.environment(for: installer)))
      }
    case .beginInstall:
      beginInstall()
    }
  }

  /// While the amber running-app card is up, poll read-only so installation resumes on its own
  /// as soon as the user quits the app. Any other state — including `.confirming` — disarms it.
  private func updateRunningPoll(for state: InstallerFlowState) {
    runningPollTimer?.invalidate()
    runningPollTimer = nil
    guard state.shouldPollRunningApp else { return }
    let timer = Timer(timeInterval: 0.75, repeats: true) { [weak self] _ in
      self?.handlePollTick()
    }
    timer.tolerance = 0.25
    RunLoop.main.add(timer, forMode: .common)
    runningPollTimer = timer
  }

  private func handlePollTick() {
    guard flow.state.shouldPollRunningApp, !flow.state.isConfirming, let installer else { return }
    send(.pollTick(environment(for: installer)))
  }

  private func handlePrimaryAction() {
    guard let installer else { return }
    if flow.state == .blockedByRunningApp, installer.isTargetRunning() {
      NSSound.beep()
      return
    }
    send(.primaryAction(environment(for: installer)))
  }

  private func confirm(_ decision: InstallDecision, completion: @escaping (Bool) -> Void) {
    let product = installer?.configuration.productName ?? ""
    let version = installer?.configuration.version ?? ""
    guard let sheet = Self.makeConfirmAlert(
      for: decision,
      strings: strings,
      productName: product,
      version: version
    ) else {
      completion(true)
      return
    }
    sheet.alert.beginSheetModal(for: window) { response in
      completion(response == sheet.confirmedResponse)
    }
  }

  /// Builds the confirmation sheet and the modal response that means "confirmed".
  /// NSAlert lays buttons out right-to-left, so the Return-bound button goes first (rightmost).
  /// On a downgrade that is Cancel, leaving the red Downgrade button unbound to Return.
  static func makeConfirmAlert(
    for decision: InstallDecision,
    strings: InstallerStrings,
    productName: String,
    version: String
  ) -> (alert: NSAlert, confirmedResponse: NSApplication.ModalResponse)? {
    guard let plan = decision.confirmSheetPlan else { return nil }
    let alert = NSAlert()
    switch decision {
    case let .reinstall(reinstallVersion):
      alert.messageText = strings.text(plan.titleKey, productName)
      alert.informativeText = strings.text(plan.bodyKey, productName, reinstallVersion)
    case let .downgrade(from):
      alert.messageText = strings.text(plan.titleKey)
      alert.informativeText = strings.text(plan.bodyKey, from, version)
    case .freshInstall, .upgrade:
      return nil
    }
    alert.alertStyle = .warning
    let confirmTitle = strings.text(plan.confirmTitleKey)
    let cancelTitle = strings.text("action.cancel")
    let defaultButton = alert.addButton(withTitle: plan.isConfirmDefault ? confirmTitle : cancelTitle)
    let otherButton = alert.addButton(withTitle: plan.isConfirmDefault ? cancelTitle : confirmTitle)
    if !plan.isConfirmDefault { otherButton.hasDestructiveAction = plan.isConfirmDestructive }
    defaultButton.keyEquivalent = "\r"
    otherButton.keyEquivalent = plan.isConfirmDefault ? "\u{1B}" : ""
    let confirmedResponse: NSApplication.ModalResponse =
      plan.isConfirmDefault ? .alertFirstButtonReturn : .alertSecondButtonReturn
    return (alert, confirmedResponse)
  }

  private func beginInstall() {
    guard let installer else { return }
    cancelRequested = false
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
    guard let installer else { return }
    send(.installFinished(.installed, environment: environment(for: installer)))
    let lockURL = KernelLockWait.lockURL(
      productName: installer.configuration.productName,
      bundleIdentifier: installer.configuration.bundleIdentifier,
      homeDirectory: URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true),
      environment: ProcessInfo.processInfo.environment
    )
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      if !KernelLockWait.waitForLockRelease(at: lockURL) {
        NSLog("Agent Studio Installer: kernel lock still held after %.0fs; launching anyway",
              KernelLockWait.defaultTimeout)
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.successDwell) { [weak self] in
        self?.installer?.finishAndLaunch(installedApp: installed)
        NSApp.terminate(nil)
      }
    }
  }

  private func handleFailure(_ failure: InstallerFailure) {
    guard let installer else { return }
    send(.installFinished(.failed(InstallerError(failure)), environment: environment(for: installer)))
  }
}
