export const SCREEN_PENDING = '终端画面正在刷新'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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
