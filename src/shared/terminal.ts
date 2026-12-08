// Safe escape sequence that clears leaked interactive TUI modes (synchronized output,
// alternate screen, mouse tracking, focus reporting, bracketed paste, cursor keys/origin,
// hidden cursor, Kitty keyboard protocol, and SGR attributes) without erasing scrollback.
export const TERMINAL_MODE_RESET =
  '\u001b[?2026l\u001b[?1049l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1016l\u001b[?1004l\u001b[?2004l\u001b[?1l\u001b[?6l\u001b[?7h\u001b[?25h\u001b[>0u\u001b[0m'
