import AppKit

final class InstallerAppDelegate: NSObject, NSApplicationDelegate {
  private var coordinator: InstallerCoordinator?
  private var lock: SingleInstanceLock?

  func applicationDidFinishLaunching(_ notification: Notification) {
    let strings = InstallerStrings()
    let fallbackName = (Bundle.main.infoDictionary?["CFBundleName"] as? String) ?? "Agent Studio"
    let fallbackVersion =
      (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.0.0"

    do {
      let configuration = try InstallerConfiguration.load()
      guard let acquired = SingleInstanceLock.acquire(bundleIdentifier: configuration.bundleIdentifier)
      else {
        presentFailure(.alreadyRunning, strings: strings, name: configuration.productName,
                       version: configuration.version)
        return
      }
      lock = acquired
      let coordinator = InstallerCoordinator(
        strings: strings,
        installer: AppInstaller(configuration: configuration),
        startupFailure: nil,
        productName: configuration.productName,
        version: configuration.version
      )
      self.coordinator = coordinator
      coordinator.show()
    } catch let error as InstallerError {
      presentFailure(error.failure, strings: strings, name: fallbackName, version: fallbackVersion)
    } catch {
      presentFailure(.payloadMissing, strings: strings, name: fallbackName, version: fallbackVersion)
    }
  }

  private func presentFailure(_ failure: InstallerFailure, strings: InstallerStrings,
                              name: String, version: String) {
    let coordinator = InstallerCoordinator(
      strings: strings,
      installer: nil,
      startupFailure: failure,
      productName: name,
      version: version
    )
    self.coordinator = coordinator
    coordinator.show()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let application = NSApplication.shared
let delegate = InstallerAppDelegate()
application.delegate = delegate
application.setActivationPolicy(.regular)
application.run()
