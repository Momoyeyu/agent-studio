export const TRUST_BLOCKER_RE =
  /Do you trust|trust this (?:folder|directory|workspace|project)|trust the files in this|one you trust|Quick safety check|Trust and continue|Yes,\s*I trust/i
export const MIGRATION_BLOCKER_RE =
  /Model migration available|is retiring|migrate to (?:the )?(?:new|latest) model/i
export const PERMISSION_BLOCKER_RE =
  /Do you want to (?:proceed|allow|run|execute|make this edit|create|delete|write|modify|update|install)|Would you like to (?:run|execute|allow|proceed|apply|grant)|(?:Run|Allow|Approve|Execute) this (?:command|tool|action)\b|Allow (?:command|execution of|tool use|once|always)|Yes,\s*(?:and\s*)?(?:don'?t ask again|allow all)|Approval required|Permission required|Requesting permission|needs? your approval|requires? approval|Press enter to confirm or esc to cancel/i
export const QUESTION_STRONG_RE =
  /Enter to select\s*[·•]\s*↑\/↓ to navigate|\bSubmit answers\b|\bQuestion \d+ of \d+\b|\bSelect an option\b/i
export const QUESTION_CUE_RE =
  /\bEnter to select\b|\bType something\.?(?:\s*[│┃])?\s*$|\bAskUserQuestion\b/i
export const PICKER_BLOCKER_RE =
  /(?:↑↓|↑\/↓)\s*(?:to\s*)?(?:navigate|select|move)\b.*(?:Enter|enter|↵|⏎)\s*(?:to\s*)?(?:select|confirm|choose|submit)|(?:Press\s+)?Enter to (?:confirm|select|continue)|(?:^|[\s(·•|│┃])[↵⏎]\s*(?:to\s*)?(?:confirm|select|submit)\b/i
export const ESC_TO_CANCEL_RE = /(?:^|[\s(·•|│┃])(?:Press\s+)?Esc to cancel(?:$|[\s)·•|│┃,;])/i
export const STATUS_MODEL_BAR_RE = /\b(?:auto|default|fast|plan)\s*[·•|]\s*\S/i
export const LOGIN_BLOCKER_RE =
  /\b(?:Log in to|Sign in to|Sign in with|Login with|Log in with|Select (?:a )?login method|Choose (?:a )?login method|Select login|Enter your API key|Paste your API key|API usage billing|device code|Authenticate with|Authentication required|Login required)\b|(?:^|[│┃]\s*)(?:Log in|Sign in)\s*[?:.]?\s*$/i
export const IDLE_HINT_RE =
  /\?\s+for shortcuts|shift\+tab to cycle|@\s*:\s*mention files|ctrl\+p\s+commands|Type your message|Ask anything|\d+%\s+context left/i
export const ESC_INTERRUPT_RE =
  /(?:^|[\s(·•|│┃])(?:(?:esc|escape|ctrl\s*\+\s*c)\s+(?:again\s+)?to\s+interrupt|(?:esc|ctrl\s*\+\s*c)\s+interrupt)(?:$|[\s)·•|│┃,;])/i
export const BARE_INPUT_PROMPT_RE =
  /^\s*(?:[│┃]\s*)?(?:[❯›]\s*|>\s*(?:Auto mode\b.*|Mode:.*|Type (?:your )?message.*|Ask anything.*)?|[│┃]\s*[>❯›]\s*(?:Type a message|Type your message|Ask anything)?\s*[│┃]\s*)$/
export const COMPOSER_LINE_RE = /^\s*(?:[│┃]\s*)?(?:✨\s*)?[>❯›]\s+\S/
export const COMPOSER_PROMPT_LINE_RE = /^\s*(?:[│┃]\s*)?(?:✨\s*)?[>❯›](?:\s|$)/
export const BOXED_COMPOSER_LINE_RE = /^\s*[│┃]\s*[>❯›]/
export const HORIZONTAL_RULE_RE = /^\s*[─━]{4,}\s*$/
export const PRIMARY_OPTION_CURSOR_RE = /^\s*(?:[│┃]\s*)?[❯›➤]\s+\S/
export const BULLET_OPTION_CURSOR_RE = /^\s*(?:[│┃]\s*)?[●◉▸▶]\s+\S/
// Numbered rows are never tool-activity lines, so the bullet cursors (▶/▸) Kimi uses are safe here.
export const NUMBERED_CURSOR_RE = /^\s*(?:[│┃]\s*)?[❯›➤▸▶]\s+\d+[.)]\s+\S/
export const BOX_TOP_BORDER_RE = /^\s*[╭┌]([─━]{2,}(?:\s+[↑↓]\s+\d+\s+more\s+[─━]*)?)[╮┐]\s*$/
export const BOX_BOTTOM_BORDER_RE = /^\s*[╰└]([─━]{2,})[╯┘]\s*$/
export const HORIZONTAL_BOX_BORDER_RE = /^\s*(?:[╭╰┌└][─━]{2,}[╮╯┐┘])\s*$/
export const BOX_BORDER_RE = /^\s*(?:[╭╰┌└][─━]{2,}[╮╯┐┘]|[│┃].*[│┃])\s*$/
export const TIP_OR_TOOL_SUBLINE_RE = /^\s*(?:[│┃]\s*)?[└├⎿↳]\s/
export const MENU_OPTION_TEXT_RE =
  /^(?:Yes\b|No\b|Option\b|Other\b|Continue\b|Cancel\b|Allow\b|Accept\b|Decline\b|Approve\b|Reject\b|Deny\b|Skip\b|Trust\b|Type something|Sign in\b|Log in\b)/i
export const STUDIO_MESSAGE_BOUNDARY_RE = /<\/?studio-message\b/i
export const TOOL_ACTIVITY_LINE_RE =
  /^\s*(?:[│┃]\s*)?[●○◉◦▸▶]\s+(?:Ran|Called|Read|Reading|Edited|Edit|Wrote|Write|Writing|Checked|Explored|Searched|Search|Running|Thought|Thinking|Worked|Using|Bash|Glob|Grep|Task|WebFetch|WebSearch|Updated|Created|Deleted|Listed|Found)(?:\b|\()/i
export const OPTION_LIKE_LINE_RE =
  /^\s*(?:[│┃]\s*)?(?:[❯›➤●◉▸▶]\s+)?(?:\d+[.)]\s+\S|(?:Yes\b|No\b|Option\b|Other\b|Continue\b|Cancel\b|Skip\b|Allow\b|Accept\b|Decline\b|Approve\b|Reject\b|Deny\b|Update\b|Trust\b|Switch\b|Exit\b|Quit\b|Type something|Sign in\b|Log in\b|Use\b))/i

export const INTERRUPT_HINT_RE =
  /(?:^|[\s(·•|│┃,])(?:(?:press\s+)?(?:esc|escape|ctrl\s*\+\s*c)\s+(?:again\s+)?(?:to\s+)?(?:interrupt|cancel|stop|abort)|(?:esc|ctrl\s*\+\s*c)\s+interrupt)(?:$|[\s)·•|│┃,;])/i
export const CANCEL_HINT_RE =
  /(?:^|[\s(·•|│┃])(?:Esc|Escape)\s+(?:to\s+)?(?:cancel|exit|close|dismiss|clear|(?:go\s+)?back)(?:$|[\s)·•|│┃,;])/i
