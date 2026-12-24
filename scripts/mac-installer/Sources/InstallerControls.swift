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

/// Tinted notice card used for the "app is running" and error states. Sizes itself from the
/// wrapped height of its copy so longer English strings never clip inside a fixed frame.
final class NoticeCardView: NSView {
  static let cardWidth: CGFloat = 336
  private static let horizontalInset: CGFloat = 18
  private static let verticalInset: CGFloat = 14
  private static let titleToBodyGap: CGFloat = 5
  private static let bodyToHintGap: CGFloat = 5

  private let tint: NSColor
  private let titleLabel: NSTextField
  private let bodyLabel: NSTextField
  private let hintLabel: NSTextField
  private(set) var contentHeight: CGFloat = 0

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
    super.init(frame: NSRect(x: 0, y: 0, width: Self.cardWidth, height: 82))
    wantsLayer = true
    layer?.cornerRadius = 11
    layer?.backgroundColor = tint.withAlphaComponent(0.09).cgColor
    layer?.borderColor = tint.withAlphaComponent(0.3).cgColor
    layer?.borderWidth = 1
    for field in [titleLabel, bodyLabel, hintLabel] {
      field.cell?.usesSingleLineMode = false
      field.cell?.wraps = true
      addSubview(field)
    }
    update(title: title, body: body, hint: hint)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is unsupported") }

  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    super.draw(dirtyRect)
    tint.setFill()
    NSBezierPath(ovalIn: NSRect(x: 14, y: Self.verticalInset + 4, width: 8, height: 8)).fill()
  }

  func update(title: String, body: String, hint: String) {
    titleLabel.stringValue = title
    bodyLabel.stringValue = body
    hintLabel.stringValue = hint
    hintLabel.isHidden = hint.isEmpty

    let textWidth = Self.cardWidth - Self.horizontalInset * 2
    let titleHeight = Self.wrappedHeight(of: titleLabel, width: textWidth - 12)
    let bodyHeight = Self.wrappedHeight(of: bodyLabel, width: textWidth)
    let hintHeight = hint.isEmpty ? 0 : Self.wrappedHeight(of: hintLabel, width: textWidth)

    var y = Self.verticalInset
    titleLabel.frame = NSRect(x: Self.horizontalInset + 12, y: y, width: textWidth - 12, height: titleHeight)
    y += titleHeight + Self.titleToBodyGap
    bodyLabel.frame = NSRect(x: Self.horizontalInset, y: y, width: textWidth, height: bodyHeight)
    y += bodyHeight
    if hintHeight > 0 {
      y += Self.bodyToHintGap
      hintLabel.frame = NSRect(x: Self.horizontalInset, y: y, width: textWidth, height: hintHeight)
      y += hintHeight
    }
    contentHeight = y + Self.verticalInset
    setFrameSize(NSSize(width: Self.cardWidth, height: contentHeight))
  }

  /// Measures with the cell's own metrics rather than `NSString.boundingRect`: `.usesFontLeading`
  /// under-reports a two-line 10.5pt label by 2pt (24 vs 26), which makes AppKit drop line 2.
  private static func wrappedHeight(of field: NSTextField, width: CGFloat) -> CGFloat {
    guard !field.stringValue.isEmpty, let cell = field.cell else { return 0 }
    let bounds = NSRect(x: 0, y: 0, width: width, height: 10_000)
    return ceil(cell.cellSize(forBounds: bounds).height)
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
