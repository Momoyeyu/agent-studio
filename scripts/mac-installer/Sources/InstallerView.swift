import AppKit

/// Visual states of the installer window.
enum InstallerViewState: Equatable {
  case ready(InstallDecision, installedVersion: String?)
  case installing(fraction: Double)
  case blockedByRunningApp
  case done
  case failed(InstallerFailure)
}

/// Top-left origin container matching `InstallerView.isFlipped`; a plain `NSView` would lay the
/// action area out bottom-up and invert every card, button, and hint.
private final class FlippedContainerView: NSView {
  override var isFlipped: Bool { true }
}

/// Lays out the fixed 440x500pt installer canvas and swaps only the action area per state.
final class InstallerView: NSView {
  var onPrimaryAction: (() -> Void)?
  var onSecondaryAction: (() -> Void)?

  private let strings: InstallerStrings
  private let productName: String
  private let titleLabel: NSTextField
  private let subtitleLabel: NSTextField
  let actionContainer: NSView = FlippedContainerView(frame: NSRect(x: 0, y: 320, width: 440, height: 145))
  private var progressBar: GradientProgressBar?
  private var percentLabel: NSTextField?
  private(set) var primaryButton: PillButton?

  init(strings: InstallerStrings, productName: String, version: String, icon: NSImage?) {
    self.strings = strings
    self.productName = productName
    self.titleLabel = InstallerTheme.label(
      strings.text("ready.title", productName),
      size: 21,
      weight: .bold,
      color: InstallerTheme.textPrimary
    )
    self.subtitleLabel = InstallerTheme.label(
      "",
      size: 11.5,
      weight: .regular,
      color: InstallerTheme.textMuted
    )
    super.init(frame: NSRect(origin: .zero, size: InstallerTheme.windowSize))
    wantsLayer = true

    let backdrop = BackdropView(frame: bounds)
    backdrop.autoresizingMask = [.width, .height]
    addSubview(backdrop)

    let iconView = NSImageView(frame: NSRect(x: 164, y: 81, width: 112, height: 112))
    iconView.image = icon
    iconView.imageScaling = .scaleProportionallyUpOrDown
    addSubview(iconView)

    titleLabel.frame = NSRect(x: 30, y: 248, width: 380, height: 27)
    subtitleLabel.frame = NSRect(x: 30, y: 278, width: 380, height: 16)
    addSubview(titleLabel)
    addSubview(subtitleLabel)

    actionContainer.wantsLayer = true
    addSubview(actionContainer)

    let footer = InstallerTheme.label(
      "\(productName) · v\(version)",
      size: 9.5,
      weight: .regular,
      color: InstallerTheme.textFaint
    )
    footer.frame = NSRect(x: 30, y: 466, width: 380, height: 13)
    addSubview(footer)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is unsupported") }

  override var isFlipped: Bool { true }

  func render(_ state: InstallerViewState) {
    actionContainer.subviews.forEach { $0.removeFromSuperview() }
    progressBar = nil
    percentLabel = nil
    primaryButton = nil
    switch state {
    case let .ready(decision, installedVersion):
      renderReady(decision: decision, installedVersion: installedVersion)
    case let .installing(fraction):
      renderInstalling(fraction: fraction)
    case .blockedByRunningApp:
      renderBlocked()
    case .done:
      renderDone()
    case let .failed(failure):
      renderFailed(failure)
    }
  }

  func updateProgress(_ fraction: Double) {
    let clamped = min(max(fraction, 0), 1)
    progressBar?.fraction = clamped
    percentLabel?.stringValue = "\(Int((clamped * 100).rounded()))%"
  }

  private func setHeader(title: String, subtitle: String) {
    titleLabel.stringValue = title
    subtitleLabel.stringValue = subtitle
  }

  private func makeButton(_ title: String, style: PillButton.Style, frame: NSRect,
                          isPrimary: Bool) -> PillButton {
    let selector = isPrimary ? #selector(handlePrimary) : #selector(handleSecondary)
    let button = PillButton(title: title, style: style, target: self, action: selector)
    button.frame = frame
    if isPrimary { primaryButton = button }
    actionContainer.addSubview(button)
    return button
  }

  @objc private func handlePrimary() { onPrimaryAction?() }
  @objc private func handleSecondary() { onSecondaryAction?() }

  private func renderReady(decision: InstallDecision, installedVersion: String?) {
    setHeader(
      title: strings.text("ready.title", productName),
      subtitle: subtitleText(decision: decision, installedVersion: installedVersion)
    )
    _ = makeButton(
      strings.text("ready.install"),
      style: .primary,
      frame: NSRect(x: 122, y: 18, width: 196, height: 38),
      isPrimary: true
    )
    let hint = InstallerTheme.label(
      strings.text("ready.hint"),
      size: 10,
      weight: .regular,
      color: InstallerTheme.textMuted
    )
    hint.frame = NSRect(x: 30, y: 66, width: 380, height: 14)
    actionContainer.addSubview(hint)
  }

  private func subtitleText(decision: InstallDecision, installedVersion: String?) -> String {
    switch decision {
    case .freshInstall:
      return strings.text("ready.subtitle.fresh")
    case let .upgrade(from):
      return strings.text("ready.subtitle.upgrade", from)
    case let .reinstall(version):
      return strings.text("ready.subtitle.reinstall", installedVersion ?? version)
    case let .downgrade(from):
      return strings.text("ready.subtitle.downgrade", from)
    }
  }

  private func renderInstalling(fraction: Double) {
    setHeader(title: strings.text("ready.title", productName), subtitle: "")
    let bar = GradientProgressBar(frame: NSRect(x: 80, y: 34, width: 280, height: 7))
    bar.fraction = fraction
    actionContainer.addSubview(bar)
    progressBar = bar

    let status = InstallerTheme.label(
      strings.text("installing.status"),
      size: 11.5,
      weight: .regular,
      color: InstallerTheme.textBody
    )
    status.frame = NSRect(x: 30, y: 52, width: 380, height: 16)
    actionContainer.addSubview(status)

    let percent = InstallerTheme.label(
      "\(Int((fraction * 100).rounded()))%",
      size: 10.5,
      weight: .medium,
      color: InstallerTheme.percent,
      mono: true
    )
    percent.frame = NSRect(x: 30, y: 71, width: 380, height: 15)
    actionContainer.addSubview(percent)
    percentLabel = percent
  }

  private func renderBlocked() {
    setHeader(title: strings.text("ready.title", productName), subtitle: "")
    let card = NoticeCardView(
      tint: InstallerTheme.amber,
      titleColor: InstallerTheme.amberTitle,
      title: strings.text("running.title", productName),
      body: strings.text("running.body", productName),
      hint: strings.text("running.hint")
    )
    layoutNotice(card, secondaryTitle: strings.text("action.cancel"),
                 primaryTitle: strings.text("action.continue"))
  }

  private func renderDone() {
    setHeader(title: strings.text("done.title"), subtitle: "")
    let badge = DoneBadgeView(frame: NSRect(x: 202, y: 4, width: 36, height: 36))
    actionContainer.addSubview(badge)
    let installed = InstallerTheme.label(
      strings.text("done.body"),
      size: 12,
      weight: .medium,
      color: InstallerTheme.textBody
    )
    installed.frame = NSRect(x: 30, y: 52, width: 380, height: 16)
    actionContainer.addSubview(installed)
    let opening = InstallerTheme.label(
      strings.text("done.opening", productName),
      size: 10.5,
      weight: .regular,
      color: InstallerTheme.textMuted
    )
    opening.frame = NSRect(x: 30, y: 71, width: 380, height: 15)
    actionContainer.addSubview(opening)
  }

  private func renderFailed(_ failure: InstallerFailure) {
    setHeader(title: strings.text("error.title"), subtitle: "")
    let card = NoticeCardView(
      tint: InstallerTheme.danger,
      titleColor: InstallerTheme.dangerTitle,
      title: strings.text("error.heading"),
      body: strings.text(failure.rawValue, productName),
      hint: ""
    )
    let canRetry = failure != .alreadyRunning && failure != .payloadMissing
    layoutNotice(
      card,
      secondaryTitle: strings.text("action.close"),
      primaryTitle: canRetry ? strings.text("action.retry") : nil
    )
  }

  /// Centers a notice card and its button row vertically inside `actionContainer` so taller
  /// wrapped cards (e.g. two-line English copy) never collide with the buttons. Pill widths
  /// follow their titles so longer labels keep symmetric padding and a lone button stays centered.
  private func layoutNotice(_ card: NoticeCardView, secondaryTitle: String, primaryTitle: String?) {
    let gap: CGFloat = 12
    let buttonGap: CGFloat = 10
    let buttonHeight: CGFloat = 33
    let totalHeight = card.contentHeight + gap + buttonHeight
    let top = max(0, (actionContainer.bounds.height - totalHeight) / 2)
    card.frame = NSRect(
      x: (actionContainer.bounds.width - NoticeCardView.cardWidth) / 2,
      y: top,
      width: NoticeCardView.cardWidth,
      height: card.contentHeight
    )
    actionContainer.addSubview(card)

    let secondaryWidth = Self.pillWidth(for: secondaryTitle, minimum: 100)
    let primaryWidth = primaryTitle.map { Self.pillWidth(for: $0, minimum: 114) } ?? 0
    let rowWidth = secondaryWidth + (primaryTitle == nil ? 0 : buttonGap + primaryWidth)
    var x = (actionContainer.bounds.width - rowWidth) / 2
    let buttonY = top + card.contentHeight + gap
    _ = makeButton(
      secondaryTitle,
      style: .secondary,
      frame: NSRect(x: x, y: buttonY, width: secondaryWidth, height: buttonHeight),
      isPrimary: false
    )
    guard let primaryTitle else { return }
    x += secondaryWidth + buttonGap
    _ = makeButton(
      primaryTitle,
      style: .primary,
      frame: NSRect(x: x, y: buttonY, width: primaryWidth, height: buttonHeight),
      isPrimary: true
    )
  }

  private static func pillWidth(for title: String, minimum: CGFloat) -> CGFloat {
    let font = NSFont.systemFont(ofSize: 13.5, weight: .semibold)
    let textWidth = NSAttributedString(string: title, attributes: [.font: font]).size().width
    return max(minimum, ceil(textWidth) + 32)
  }
}
