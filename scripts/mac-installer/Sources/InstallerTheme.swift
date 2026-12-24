import AppKit

/// Palette and geometry shared with the DMG background plate. Coordinates are top-left origin
/// (`isFlipped == true`) on a 440x500pt window so they match the design spec 1:1.
enum InstallerTheme {
  static let windowSize = NSSize(width: 440, height: 500)

  static func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(
      srgbRed: CGFloat((hex >> 16) & 0xFF) / 255,
      green: CGFloat((hex >> 8) & 0xFF) / 255,
      blue: CGFloat(hex & 0xFF) / 255,
      alpha: alpha
    )
  }

  static let textPrimary = color(0xFFFFFF, 0.96)
  static let textBody = color(0xE2E8F0, 0.92)
  static let textMuted = color(0x94A3B8, 0.9)
  static let textFaint = color(0x64748B, 0.85)
  static let percent = color(0x93C5FD, 0.9)
  static let amber = color(0xF59E0B)
  static let amberTitle = color(0xFDE68A)
  static let danger = color(0xEF4444)
  static let dangerTitle = color(0xFCA5A5)

  static func accentGradient() -> NSGradient {
    NSGradient(colors: [color(0x3B82F6), color(0x2563EB)]) ?? NSGradient()
  }

  static func progressGradient() -> NSGradient {
    NSGradient(colorsAndLocations:
      (color(0x38BDF8), 0.0),
      (color(0x3B82F6), 0.6),
      (color(0x2DD4BF), 1.0)
    ) ?? NSGradient()
  }

  static func label(_ text: String, size: CGFloat, weight: NSFont.Weight, color: NSColor,
                    mono: Bool = false, alignment: NSTextAlignment = .center) -> NSTextField {
    let field = NSTextField(labelWithString: text)
    field.font = mono
      ? NSFont.monospacedSystemFont(ofSize: size, weight: weight)
      : NSFont.systemFont(ofSize: size, weight: weight)
    field.textColor = color
    field.alignment = alignment
    field.lineBreakMode = .byWordWrapping
    field.maximumNumberOfLines = 0
    field.backgroundColor = .clear
    field.isBezeled = false
    field.isEditable = false
    field.isSelectable = false
    return field
  }
}

/// Paints the dark-glass backdrop: navy gradient, faint isometric hierarchy grid, luminous
/// pedestal glow and the isometric plinth the app icon sits on.
final class BackdropView: NSView {
  override var isFlipped: Bool { true }

  private static let isoPattern: NSColor = {
    let tile = NSImage(size: NSSize(width: 44, height: 25))
    tile.lockFocus()
    let path = NSBezierPath()
    path.move(to: NSPoint(x: 0, y: 12.5))
    path.line(to: NSPoint(x: 22, y: 0))
    path.line(to: NSPoint(x: 44, y: 12.5))
    path.line(to: NSPoint(x: 22, y: 25))
    path.close()
    path.move(to: NSPoint(x: 22, y: 0))
    path.line(to: NSPoint(x: 22, y: 25))
    InstallerTheme.color(0xB5D5FF, 0.045).setStroke()
    path.lineWidth = 1
    path.stroke()
    tile.unlockFocus()
    return NSColor(patternImage: tile)
  }()

  override func draw(_ dirtyRect: NSRect) {
    let gradient = NSGradient(colorsAndLocations:
      (InstallerTheme.color(0x151C32), 0.0),
      (InstallerTheme.color(0x0D111F), 0.5),
      (InstallerTheme.color(0x131A34), 1.0)
    )
    gradient?.draw(in: bounds, angle: 49)
    Self.isoPattern.setFill()
    bounds.fill()
    drawGlow()
    drawPlinth()
    drawDivider()
  }

  private func drawGlow() {
    guard let context = NSGraphicsContext.current?.cgContext else { return }
    context.saveGState()
    context.translateBy(x: 220, y: 212)
    context.scaleBy(x: 1, y: 26.0 / 114.0)
    let colors = [
      InstallerTheme.color(0x4F8CFF, 0.30).cgColor,
      InstallerTheme.color(0x4F8CFF, 0.0).cgColor,
    ] as CFArray
    if let radial = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1]) {
      context.drawRadialGradient(
        radial,
        startCenter: .zero,
        startRadius: 0,
        endCenter: .zero,
        endRadius: 114,
        options: []
      )
    }
    context.restoreGState()
  }

  private func drawPlinth() {
    let left = NSBezierPath()
    left.move(to: NSPoint(x: 126, y: 201))
    left.line(to: NSPoint(x: 220, y: 230))
    left.line(to: NSPoint(x: 220, y: 236))
    left.line(to: NSPoint(x: 126, y: 207))
    left.close()
    InstallerTheme.color(0x0E1428, 0.9).setFill()
    left.fill()

    let right = NSBezierPath()
    right.move(to: NSPoint(x: 314, y: 201))
    right.line(to: NSPoint(x: 220, y: 230))
    right.line(to: NSPoint(x: 220, y: 236))
    right.line(to: NSPoint(x: 314, y: 207))
    right.close()
    InstallerTheme.color(0x141C38, 0.9).setFill()
    right.fill()

    let top = NSBezierPath()
    top.move(to: NSPoint(x: 220, y: 172))
    top.line(to: NSPoint(x: 314, y: 201))
    top.line(to: NSPoint(x: 220, y: 230))
    top.line(to: NSPoint(x: 126, y: 201))
    top.close()
    InstallerTheme.color(0x1A2244, 0.9).setFill()
    top.fill()
    let rim = NSGradient(colors: [
      InstallerTheme.color(0x9BF3FF),
      InstallerTheme.color(0x5FB4FF),
      InstallerTheme.color(0x4ED7CA),
    ])
    top.lineWidth = 1
    rim?.draw(in: top, angle: 0)
  }

  private func drawDivider() {
    InstallerTheme.color(0xFFFFFF, 0.07).setFill()
    NSRect(x: 60, y: 314, width: 320, height: 1).fill()
  }
}

/// Rounded pill button with hover/press feedback, keyboard focus ring and Return support.
final class PillButton: NSButton {
  enum Style { case primary, secondary }

  private let styleKind: Style
  private var isHovered = false
  private var hoverArea: NSTrackingArea?

  init(title: String, style: Style, target: AnyObject?, action: Selector) {
    self.styleKind = style
    super.init(frame: .zero)
    self.title = title
    self.isBordered = false
    self.target = target
    self.action = action
    self.focusRingType = .exterior
    self.setAccessibilityRole(.button)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is unsupported") }

  override var acceptsFirstResponder: Bool { isEnabled }
  override var focusRingMaskBounds: NSRect { bounds }
  override func drawFocusRingMask() { NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill() }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let hoverArea { removeTrackingArea(hoverArea) }
    let area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self)
    addTrackingArea(area)
    hoverArea = area
  }

  override func mouseEntered(with event: NSEvent) { isHovered = true; needsDisplay = true }
  override func mouseExited(with event: NSEvent) { isHovered = false; needsDisplay = true }

  override func draw(_ dirtyRect: NSRect) {
    let radius = bounds.height / 2
    let pill = NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius)
    let pressed = isHighlighted
    switch styleKind {
    case .primary:
      InstallerTheme.accentGradient().draw(in: pill, angle: -20)
      InstallerTheme.color(0xFFFFFF, pressed ? 0.22 : (isHovered ? 0.12 : 0)).setFill()
      pill.fill()
      InstallerTheme.color(0xBFE3FF, isHovered ? 0.55 : 0.38).setStroke()
      pill.lineWidth = 1
      pill.stroke()
    case .secondary:
      InstallerTheme.color(0xFFFFFF, pressed ? 0.16 : (isHovered ? 0.12 : 0.08)).setFill()
      pill.fill()
      InstallerTheme.color(0xFFFFFF, isHovered ? 0.28 : 0.15).setStroke()
      pill.lineWidth = 1
      pill.stroke()
    }
    let attributes: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 13.5, weight: styleKind == .primary ? .semibold : .medium),
      .foregroundColor: isEnabled
        ? (styleKind == .primary ? NSColor.white : InstallerTheme.textBody)
        : InstallerTheme.textFaint,
    ]
    let text = NSAttributedString(string: title, attributes: attributes)
    let size = text.size()
    text.draw(at: NSPoint(x: (bounds.width - size.width) / 2, y: (bounds.height - size.height) / 2))
  }
}
