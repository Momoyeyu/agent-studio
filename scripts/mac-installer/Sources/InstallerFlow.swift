import Foundation

/// Workflow states of the installer window. Kept free of AppKit so `InstallerCoreTests` can drive
/// every transition deterministically without a window, a timer, or `/Applications`.
enum InstallerFlowState: Equatable {
  case ready(InstallDecision, installedVersion: String?)
  case confirming(InstallDecision)
  case installing
  case blockedByRunningApp
  case done
  case failed(InstallerFailure)

  var isConfirming: Bool {
    if case .confirming = self { return true }
    return false
  }

  /// The read-only running-app poll may only be armed while the amber card itself is on screen.
  /// Entering `.confirming` disarms it, so a poll tick can never stack a second confirm sheet.
  var shouldPollRunningApp: Bool { self == .blockedByRunningApp }
}

/// Install intent carried across a `.blockedByRunningApp` detour. Keeping `isConfirmed` means a
/// user who already confirmed a reinstall/downgrade is never asked twice after quitting the app.
struct PendingInstall: Equatable {
  let decision: InstallDecision
  let isConfirmed: Bool
}

/// Side effect the coordinator must perform after a transition.
enum InstallerFlowEffect: Equatable {
  case none
  case presentConfirm(InstallDecision)
  case beginInstall
}

/// Read-only snapshot of `/Applications` and the running-process probe at event time.
struct InstallerEnvironment: Equatable {
  let decision: InstallDecision
  let installedVersion: String?
  let isTargetRunning: Bool
}

/// Terminal outcome of a background install pass.
enum InstallerOutcome: Equatable {
  case installed
  case failed(InstallerError)
}

enum InstallerFlowEvent: Equatable {
  case primaryAction(InstallerEnvironment)
  case pollTick(InstallerEnvironment)
  case confirmResponse(confirmed: Bool, environment: InstallerEnvironment)
  case installFinished(InstallerOutcome, environment: InstallerEnvironment)
}

/// Pure reducer for the installer workflow: `handle` mutates `state` and returns one effect.
struct InstallerFlow {
  private(set) var state: InstallerFlowState
  private(set) var pendingInstall: PendingInstall?

  init(initialState: InstallerFlowState) {
    self.state = initialState
    self.pendingInstall = nil
  }

  mutating func handle(_ event: InstallerFlowEvent) -> InstallerFlowEffect {
    switch event {
    case let .primaryAction(environment):
      return handlePrimaryAction(environment)
    case let .pollTick(environment):
      guard state.shouldPollRunningApp, !state.isConfirming, !environment.isTargetRunning else {
        return .none
      }
      return proceed(environment: environment)
    case let .confirmResponse(confirmed, environment):
      return handleConfirmResponse(confirmed: confirmed, environment: environment)
    case let .installFinished(result, environment):
      return handleInstallFinished(result, environment: environment)
    }
  }

  private mutating func handlePrimaryAction(_ env: InstallerEnvironment) -> InstallerFlowEffect {
    switch state {
    case .ready:
      guard !env.isTargetRunning else {
        pendingInstall = PendingInstall(decision: env.decision, isConfirmed: false)
        state = .blockedByRunningApp
        return .none
      }
      return proceed(environment: env)
    case .blockedByRunningApp:
      guard !env.isTargetRunning else { return .none }
      return proceed(environment: env)
    case .failed:
      pendingInstall = nil
      state = .ready(env.decision, installedVersion: env.installedVersion)
      return .none
    case .confirming, .installing, .done:
      return .none
    }
  }

  private mutating func handleConfirmResponse(
    confirmed: Bool,
    environment env: InstallerEnvironment
  ) -> InstallerFlowEffect {
    guard case let .confirming(decision) = state else { return .none }
    guard confirmed else {
      pendingInstall = nil
      state = env.isTargetRunning
        ? .blockedByRunningApp
        : .ready(env.decision, installedVersion: env.installedVersion)
      return .none
    }
    pendingInstall = PendingInstall(decision: decision, isConfirmed: true)
    guard !env.isTargetRunning else {
      state = .blockedByRunningApp
      return .none
    }
    state = .installing
    return .beginInstall
  }

  private mutating func handleInstallFinished(
    _ outcome: InstallerOutcome,
    environment env: InstallerEnvironment
  ) -> InstallerFlowEffect {
    switch outcome {
    case .installed:
      state = .done
    case let .failed(error):
      switch error.failure {
      case .cancelled:
        pendingInstall = nil
        state = .ready(env.decision, installedVersion: env.installedVersion)
      case .appStillRunning:
        // Preserve any confirmed intent so quitting the app resumes without a second prompt.
        state = .blockedByRunningApp
      default:
        state = .failed(error.failure)
      }
    }
    return .none
  }

  private mutating func proceed(environment env: InstallerEnvironment) -> InstallerFlowEffect {
    let pending = pendingInstall ?? PendingInstall(decision: env.decision, isConfirmed: false)
    pendingInstall = nil
    guard pending.decision.needsConfirmation, !pending.isConfirmed else {
      state = .installing
      return .beginInstall
    }
    state = .confirming(pending.decision)
    return .presentConfirm(pending.decision)
  }
}
