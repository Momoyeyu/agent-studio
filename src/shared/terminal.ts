// Safe escape sequence that clears leaked interactive TUI modes (synchronized output,
// alternate screen, mouse tracking, focus reporting, bracketed paste, cursor keys/origin,
// hidden cursor, scroll margins, Kitty keyboard protocol, and SGR attributes) without erasing scrollback.
export const TERMINAL_MODE_RESET =
  '\u001b[?2026l\u001b[?1049l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1016l\u001b[?1004l\u001b[?2004l\u001b[?1l\u001b[?6l\u001b[?7h\u001b[?25h\u001b[r\u001b[<u\u001b[=0;1u\u001b[0m'

// Full clean-screen reset emitted whenever a fresh PTY session starts on a node (e.g. CLI switch
// or restart), aligning the live renderer viewport with the brand-new headless terminal at (1, 1).
export const TERMINAL_SESSION_RESET = `${TERMINAL_MODE_RESET}\u001b[2J\u001b[3J\u001b[H`
