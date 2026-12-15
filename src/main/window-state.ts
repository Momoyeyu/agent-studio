export interface MainWindowFocusState {
  focused: boolean
  visible: boolean
}

export const mainWindowFocusState: MainWindowFocusState = {
  focused: true,
  visible: true,
}

export const isMainWindowUnfocused = (): boolean =>
  !mainWindowFocusState.focused || !mainWindowFocusState.visible
