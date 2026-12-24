import AppKit

/// Rounded gradient progress bar matching the DMG pedestal accent colors.
final class GradientProgressBar: NSView {
  var fraction: Double = 0 {
    didSet { needsDisplay = true }
  }

  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    let radius = bounds.height / 2
    let track = NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius)
    InstallerTheme.color(0xFFFFFF, 0.08).setFill()
    track.fill()
    let clamped = min(max(fraction, 0), 1)
    guard clamped > 0 else { return }
    let fillWidth = max(bounds.height, bounds.width * CGFloat(clamped))
    let fill = NSBezierPath(
      roundedRect: NSRect(x: 0, y: 0, width: fillWidth, height: bounds.height),
      xRadius: radius,
      yRadius: radius
    )
    InstallerTheme.progressGradient().draw(in: fill, angle: 0)
  }
}

/// Tinted notice card used for the "app is running" and error states.
final class NoticeCardView: NSView {
  private let tint: NSColor
  private let titleLabel: NSTextField
  private let bodyLabel: NSTextField
  private let hintLabel: NSTextField

  init(tint: NSColor, titleColor: NSColor, title: String, body: String, hint: String) {
    self.tint = tint
    self.titleLabel = InstallerTheme.label(
      title, size: 12.5, weight: .semibold, color: titleColor, alignment: .left
    )
    self.bodyLabel = InstallerTheme.label(
      body, size: 10.5, weight: .regular, color: InstallerTheme.textBody, alignment: .left
    )
    self.hintLabel = InstallerTheme.label(
      hint, size: 10.5, weight: .regular, color: InstallerTheme.textMuted, alignment: .left
    )
    super.init(frame: NSRect(x: 0, y: 0, width: 336, height: 82))
    wantsLayer = true
    layer?.cornerRadius = 11
    layer?.backgroundColor = tint.withAlphaComponent(0.09).cgColor
    layer?.borderColor = tint.withAlphaComponent(0.3).cgColor
    layer?.borderWidth = 1
    addSubview(titleLabel)
    addSubview(bodyLabel)
    addSubview(hintLabel)
    titleLabel.frame = NSRect(x: 30, y: 14, width: 294, height: 17)
    bodyLabel.frame = NSRect(x: 18, y: 36, width: 306, height: 15)
    hintLabel.frame = NSRect(x: 18, y: 54, width: 306, height: 15)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is unsupported") }

  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    super.draw(dirtyRect)
    tint.setFill()
    NSBezierPath(ovalIn: NSRect(x: 14, y: 18, width: 8, height: 8)).fill()
  }

  func update(title: String, body: String, hint: String) {
    titleLabel.stringValue = title
    bodyLabel.stringValue = body
    hintLabel.stringValue = hint
    hintLabel.isHidden = hint.isEmpty
  }
}

/// Green completion badge with a drawn checkmark.
final class DoneBadgeView: NSView {
  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    let ring = NSBezierPath(ovalIn: bounds.insetBy(dx: 1, dy: 1))
    InstallerTheme.color(0x22C55E, 0.14).setFill()
    ring.fill()
    InstallerTheme.color(0x4ADE80, 0.6).setStroke()
    ring.lineWidth = 1.5
    ring.stroke()

    let check = NSBezierPath()
    check.move(to: NSPoint(x: bounds.midX - 7.5, y: bounds.midY))
    check.line(to: NSPoint(x: bounds.midX - 2, y: bounds.midY + 6))
    check.line(to: NSPoint(x: bounds.midX + 8, y: bounds.midY - 4.5))
    check.lineCapStyle = .round
    check.lineJoinStyle = .round
    check.lineWidth = 2.5
    InstallerTheme.color(0x86EFAC).setStroke()
    check.stroke()
  }
}
