import AppKit

// AppKit layout regression tests for the installer window. Compile with InstallerCore.swift,
// InstallerTheme.swift, InstallerControls.swift, InstallerView.swift, and Localization.swift.
// Guards against clipped multi-line copy (measuring with cell metrics, never boundingRect),
// buttons overflowing their pills, cards escaping the action area, and unflipped containers
// inverting the vertical order.

private var failures: [String] = []

private func expect(_ condition: Bool, _ message: String) {
  if !condition { failures.append(message) }
}

private func makeStrings(resourcesPath: String, locale: InstallerLocale) -> InstallerStrings {
  let bundle = Bundle(path: resourcesPath) ?? .main
  let strings = InstallerStrings(bundle: bundle, preferredLanguages: [locale.rawValue])
  expect(strings.locale == locale, "expected locale \(locale.rawValue), got \(strings.locale.rawValue)")
  return strings
}

private func allStates() -> [(String, InstallerViewState)] {
  var states: [(String, InstallerViewState)] = [
    ("ready.fresh", .ready(.freshInstall, installedVersion: nil)),
    ("ready.upgrade", .ready(.upgrade(from: "0.9.0"), installedVersion: "0.9.0")),
    ("ready.reinstall", .ready(.reinstall(version: "0.9.2"), installedVersion: "0.9.2")),
    ("ready.downgrade", .ready(.downgrade(from: "0.10.0"), installedVersion: "0.10.0")),
    ("installing", .installing(fraction: 0.42)),
    ("blocked", .blockedByRunningApp),
    ("done", .done),
  ]
  for failure in InstallerFailure.allCases {
    states.append(("failed.\(failure.rawValue)", .failed(failure)))
  }
  return states
}

/// Collects every visible descendant of `view`, skipping hidden labels (e.g. an unused hint).
private func visibleDescendants(of view: NSView) -> [NSView] {
  var result: [NSView] = []
  for child in view.subviews where !child.isHidden {
    result.append(child)
    result.append(contentsOf: visibleDescendants(of: child))
  }
  return result
}

private func assertLabelsUnclipped(in view: InstallerView, context: String) {
  let labels = visibleDescendants(of: view).compactMap { $0 as? NSTextField }
  expect(!labels.isEmpty, "\(context): expected at least one visible label")
  for label in labels where !label.stringValue.isEmpty {
    guard let cell = label.cell else {
      expect(false, "\(context): label '\(label.stringValue)' has no cell")
      continue
    }
    let probe = NSRect(x: 0, y: 0, width: label.frame.width, height: 10_000)
    let needed = cell.cellSize(forBounds: probe)
    expect(
      needed.height <= label.frame.height + 0.5,
      """
      \(context): label '\(label.stringValue)' clips vertically \
      (needs \(needed.height)pt, frame is \(label.frame.height)pt)
      """
    )
    if cell.wraps == false || cell.usesSingleLineMode {
      expect(
        needed.width <= label.frame.width + 0.5,
        """
        \(context): single-line label '\(label.stringValue)' clips horizontally \
        (needs \(needed.width)pt, frame is \(label.frame.width)pt)
        """
      )
    }
  }
}

private func assertButtonsFit(in view: InstallerView, context: String) {
  let buttons = visibleDescendants(of: view).compactMap { $0 as? PillButton }
  for button in buttons {
    let font = NSFont.systemFont(ofSize: 13.5, weight: .semibold)
    let width = NSAttributedString(string: button.title, attributes: [.font: font]).size().width
    expect(
      width <= button.frame.width - 16,
      "\(context): button '\(button.title)' overflows its \(button.frame.width)pt pill (\(width)pt)"
    )
  }
}

private func assertActionAreaOrdered(in view: InstallerView, context: String) {
  let container = view.actionContainer
  expect(container.isFlipped, "\(context): actionContainer must be flipped to match InstallerView")
  let children = container.subviews
  expect(!children.isEmpty, "\(context): actionContainer has no subviews")
  for child in children {
    expect(
      child.frame.minY >= -0.5 && child.frame.maxY <= container.bounds.height + 0.5,
      "\(context): subview \(type(of: child)) y=\(child.frame.minY)..\(child.frame.maxY) "
        + "escapes actionContainer height \(container.bounds.height)"
    )
    expect(
      child.frame.minX >= -0.5 && child.frame.maxX <= container.bounds.width + 0.5,
      "\(context): subview \(type(of: child)) x=\(child.frame.minX)..\(child.frame.maxX) "
        + "escapes actionContainer width \(container.bounds.width)"
    )
  }
  guard let card = children.compactMap({ $0 as? NoticeCardView }).first else { return }
  let buttons = children.compactMap { $0 as? PillButton }
  expect(!buttons.isEmpty, "\(context): notice card rendered without any action button")
  for button in buttons {
    expect(
      button.frame.minY >= card.frame.maxY,
      "\(context): button '\(button.title)' (y=\(button.frame.minY)) overlaps or sits above "
        + "notice card (bottom=\(card.frame.maxY))"
    )
  }
}

private func assertLabelsInsideCard(_ card: NoticeCardView, context: String) {
  for case let label as NSTextField in card.subviews where !label.isHidden {
    expect(
      label.frame.maxY <= card.contentHeight + 0.5,
      "\(context): card label '\(label.stringValue)' extends past contentHeight \(card.contentHeight)"
    )
  }
}

private func runLayoutMatrix(resourcesPath: String) {
  for locale in InstallerLocale.allCases {
    let strings = makeStrings(resourcesPath: resourcesPath, locale: locale)
    expect(
      strings.text("running.body", "Agent Studio Beta") != "running.body",
      "\(locale.rawValue): Localizable.strings failed to load from \(resourcesPath)"
    )
    for productName in ["Agent Studio", "Agent Studio Beta"] {
      let view = InstallerView(strings: strings, productName: productName, version: "0.9.2", icon: nil)
      for (name, state) in allStates() {
        let context = "\(locale.rawValue)/\(productName)/\(name)"
        view.render(state)
        view.layoutSubtreeIfNeeded()
        assertLabelsUnclipped(in: view, context: context)
        assertButtonsFit(in: view, context: context)
        assertActionAreaOrdered(in: view, context: context)
        if let card = view.actionContainer.subviews.compactMap({ $0 as? NoticeCardView }).first {
          assertLabelsInsideCard(card, context: context)
        }
      }
    }
  }
}

/// Regression guard for the two-line English `running.body` string that clipped at 498f210.
private func testRunningBodyWrapsWithoutClipping(resourcesPath: String) {
  let strings = makeStrings(resourcesPath: resourcesPath, locale: .en)
  let card = NoticeCardView(
    tint: InstallerTheme.amber,
    titleColor: InstallerTheme.amberTitle,
    title: strings.text("running.title", "Agent Studio Beta"),
    body: strings.text("running.body", "Agent Studio Beta"),
    hint: strings.text("running.hint")
  )
  let bodyField = card.subviews.compactMap { $0 as? NSTextField }.first {
    $0.stringValue == strings.text("running.body", "Agent Studio Beta")
  }
  guard let bodyField, let cell = bodyField.cell else {
    expect(false, "running.body label not found in NoticeCardView")
    return
  }
  let singleLine = cell.cellSize(forBounds: NSRect(x: 0, y: 0, width: 10_000, height: 10_000))
  let wrapped = cell.cellSize(
    forBounds: NSRect(x: 0, y: 0, width: bodyField.frame.width, height: 10_000)
  )
  expect(
    singleLine.width > bodyField.frame.width,
    "expected en running.body to require wrapping at \(bodyField.frame.width)pt"
  )
  expect(
    bodyField.frame.height >= wrapped.height,
    "en running.body frame \(bodyField.frame.height)pt < required \(wrapped.height)pt"
  )
}

/// Verifies the confirm sheets: Return must never trigger a downgrade, and the downgrade
/// button must be visually distinct (`hasDestructiveAction`).
private func testConfirmAlertButtons(resourcesPath: String) {
  for locale in InstallerLocale.allCases {
    let strings = makeStrings(resourcesPath: resourcesPath, locale: locale)
    let cancelTitle = strings.text("action.cancel")
    let context = locale.rawValue

    for decision in [InstallDecision.freshInstall, .upgrade(from: "0.9.0")] {
      let sheet = InstallerCoordinator.makeConfirmAlert(
        for: decision, strings: strings, productName: "Agent Studio Beta", version: "0.9.2"
      )
      expect(sheet == nil, "\(context): \(decision) must not present a confirm sheet")
    }

    guard
      let reinstall = InstallerCoordinator.makeConfirmAlert(
        for: .reinstall(version: "0.9.2"),
        strings: strings,
        productName: "Agent Studio Beta",
        version: "0.9.2"
      )
    else {
      expect(false, "\(context): reinstall must present a confirm sheet")
      return
    }
    expect(reinstall.alert.buttons.count == 2, "\(context): reinstall sheet needs 2 buttons")
    expect(
      reinstall.alert.buttons.first?.keyEquivalent == "\r",
      "\(context): reinstall confirm button must be the Return default"
    )
    expect(
      reinstall.alert.buttons.last?.title == cancelTitle,
      "\(context): reinstall second button must be Cancel"
    )
    expect(
      reinstall.confirmedResponse == .alertFirstButtonReturn,
      "\(context): reinstall must treat the first button as confirmation"
    )

    guard
      let downgrade = InstallerCoordinator.makeConfirmAlert(
        for: .downgrade(from: "0.10.0"),
        strings: strings,
        productName: "Agent Studio Beta",
        version: "0.9.2"
      )
    else {
      expect(false, "\(context): downgrade must present a confirm sheet")
      return
    }
    let buttons = downgrade.alert.buttons
    expect(buttons.count == 2, "\(context): downgrade sheet needs 2 buttons")
    guard buttons.count == 2 else { continue }
    expect(
      buttons[0].title == cancelTitle,
      "\(context): downgrade rightmost/default button must be Cancel, got '\(buttons[0].title)'"
    )
    expect(
      buttons[0].keyEquivalent == "\r",
      "\(context): Return must map to Cancel on the downgrade sheet"
    )
    expect(
      buttons[1].keyEquivalent.isEmpty,
      "\(context): downgrade button must not be bound to Return"
    )
    expect(
      buttons[1].hasDestructiveAction,
      "\(context): downgrade button must set hasDestructiveAction"
    )
    expect(
      downgrade.confirmedResponse == .alertSecondButtonReturn,
      "\(context): downgrade must only confirm on the second (destructive) button"
    )
  }
}

@main
enum InstallerLayoutTestRunner {
  static func main() {
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.prohibited)
    let resourcesPath = CommandLine.arguments.count > 1
      ? CommandLine.arguments[1]
      : "scripts/mac-installer/Resources"
    runLayoutMatrix(resourcesPath: resourcesPath)
    testRunningBodyWrapsWithoutClipping(resourcesPath: resourcesPath)
    testConfirmAlertButtons(resourcesPath: resourcesPath)
    if failures.isEmpty {
      print("InstallerLayoutTests: all assertions passed")
      exit(0)
    }
    for failure in failures { FileHandle.standardError.write(Data(("FAIL: " + failure + "\n").utf8)) }
    exit(1)
  }
}
