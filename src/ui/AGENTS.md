# AGENTS.md — `@agent-studio/ui` Design System Contract

`src/ui/` is the clean-room, MIT-licensed internal React component library for Agent Studio.

## Rules

1. **Compose `@/ui` primitives**: Screens in `src/renderer/src/` must compose `@/ui` primitives (`Button`, `IconButton`, `Input`, `Select`, `Field`, `Combobox`, `SegmentedControl`, `Modal`, `ConfirmDialog`, `Switch`, `Tooltip`, `useToast`, `TreeItem`, `StatusDot`, menu primitives) instead of writing raw ad-hoc `<button>`, `<input>`, `<select>`, `<dialog>`, `window.alert()`, or `window.confirm()`.
2. **Semantic tokens only**: Zero raw hex colors in `src/renderer/src/` components (narrow exception: CLI brand accent dots in `icons.tsx`). Always reference semantic `--as-*` tokens (directly or via the Tailwind v4 `@theme inline` mappings in `tokens.css`).
3. **Light & Dark parity**: Every new token or component must define and verify both Dark (`:root`, default) and Light (`[data-theme="light"]`) appearances, including contrast, hairlines, fills, and elevation shadows.
4. **Clean-room & iconography**: Never copy proprietary code, CSS, or product logos. Use monochrome `lucide-react` icons (`strokeWidth={1.75}`) or original geometric marks.
5. **Accessibility & focus safety**: Preserve keyboard navigation (`Arrow*`/`Enter`/`Escape`/`Tab`), `aria-*` semantics, visible `:focus-visible` rings, reduced-motion safety, and Radix `onCloseAutoFocus` handling (e.g. preventing focus steal when triggering inline rename from a `ContextMenu`).
6. **Process boundary**: `src/ui/` is renderer-only React + CSS. Import only pure types from `src/shared/`; never import `electron`, `node:*`, `@tauri-apps/api`, host bridges, or kernel code. Register new exports in `src/ui/index.ts` and keep `@source "../../ui";` active in `src/renderer/src/index.css` so Tailwind v4 scans classes used here.

## Approved Native-Control Exceptions

Rule 1 (`Compose @/ui primitives`) remains required for all renderer screens. Only these four native-control exceptions are approved:

- **`PresetPicker`** (`src/renderer/src/components/dialogs/PresetPicker.tsx`): native roving radio controls for keyboard focus movement and `radio` semantics.
- **`ChatImageMentionPopup`** (`src/renderer/src/components/chat/ChatImageMentionPopup.tsx`): native `role="option"` items inside the mention listbox.
- **`SkillInstallPathsPanel`** (`src/renderer/src/components/settings/SkillInstallPathsPanel.tsx`): approved compact 28px actions.
- **`TauriWindowControls`** (`src/renderer/src/components/TauriWindowControls.tsx`): native window caption behaviors.

## Scale & Ergonomics

- **Base typography**: `14px` root font size with `1.45` line height; xterm terminal `14px` / `1.45` with `12px 10px 10px 16px` padding.
- **True-pixel spacing**: `--spacing: 4px` is pinned in `@theme inline` (`tokens.css`) so Tailwind spacing utilities (`h-10`, `p-6`, `gap-2.5`, etc.) resolve to exact pixels rather than scaling with the `14px` root `rem`.
- **Corner radii**: `--as-radius-xs: 7px`, `sm: 9px`, `md: 11px`, `lg: 15px`, `xl: 18px` (use `rounded-as-*` or `var(--as-radius-*)`).
- **Pointer targets**:
  - `Button`: `sm` 32px (`h-8 px-3.5 text-[13px]`), `md` 40px (`h-10 px-4 text-[14px]`), `lg` 44px (`h-11 px-5 text-[15px]`).
  - `IconButton`: `sm` 32×32px, `md` 36×36px (default), `lg` 40×40px.
  - `Input` / `Select` / `Combobox`: 40px (`h-10 px-3.5 text-[14px]`); `Textarea`: `min-h-[88px]`.
  - `SegmentedControl`: `min-h-[38px]`; `<= 3` options use an equal-width grid, `>= 4` options wrap as full-label pills (never truncate permission modes).
  - `TreeItem`: 36px rows (`h-9`), `18px` indent step, `24×24px` expand hit area.
  - `Menu` items: `min-h-[34px]`; `Modal`: `max-w-[520px]` default with `p-6`; `Toast`: `280–400px`.
