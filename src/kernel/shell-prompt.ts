export const YES_NO_PROMPT_RE =
  /(?:\((?:y\/n|Y\/n|y\/N|Y\/N)\)|\[(?:y\/n|Y\/n|y\/N|Y\/N)\])\s*:?\s*$/i

const POSIX_SHELL_PROMPT_RE = /(?:^|[\w~/\])\s])[$#]\s*$/
const ZSH_PERCENT_PROMPT_RE = /(?:^|[\s~/\])])%\s*$/
const PATH_SHELL_PROMPT_RE =
  /^(?:\[[^\]\n]{1,40}\]\s*|PS\s+)?(?:[➜➤]\s+)?(?:[\w.-]+@[\w.-]+(?::|\s)|~(?=[/\s])|\/[\w.-]+(?:\/[\w.-]+)*\/?|[A-Za-z]:\\)[^\n]{0,120}?(?:[❯›➜λ$#%✗>])\s*$/

export const isShellPromptLine = (line: string): boolean =>
  (POSIX_SHELL_PROMPT_RE.test(line) ||
    (ZSH_PERCENT_PROMPT_RE.test(line) && !/\d%\s*$/.test(line)) ||
    PATH_SHELL_PROMPT_RE.test(line)) &&
  !YES_NO_PROMPT_RE.test(line) &&
  !/[?？]\s*$/.test(line)
