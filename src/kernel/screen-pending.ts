export const SCREEN_PENDING = '终端画面正在刷新'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Continuous redraws (paste echo, spinners, Codex frames) keep the headless screen "pending", and
// reading it flushes fresh chunks itself. Re-sync a few times; if still pending, judge the rendered
// content only when the last parse barrier completed (every byte flushed before the read was
// parsed). A barrier timeout keeps the screen blocked.
export const readGuardedScreen = async <
  S extends { blocker: string | null; contentBlocker: string | null },
>(
  sync: (() => Promise<unknown>) | undefined,
  read: () => S
): Promise<S> => {
  let synced = (await sync?.()) !== false
  let state = read()
  for (let i = 0; i < 4 && state.blocker === SCREEN_PENDING; i += 1) {
    await sleep(20)
    synced = (await sync?.()) !== false
    state = read()
  }
  return state.blocker === SCREEN_PENDING && synced
    ? { ...state, blocker: state.contentBlocker }
    : state
}
