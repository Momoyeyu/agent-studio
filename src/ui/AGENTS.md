# AGENTS.md — `@agent-studio/ui` Design System Contract

`src/ui/` is the clean-room, MIT-licensed internal React component library for Agent Studio.

## Rules

1. **Compose `@/ui` primitives**: Screens in `src/renderer/src/` must compose `@/ui` primitives (`Button`, `IconButton`, `Input`, `Select`, `Field`, `Combobox`, `SegmentedControl`, `Modal`, `ConfirmDialog`, `Switch`, `Tooltip`, `useToast`, `TreeItem`, `StatusDot`, menu primitives) instead of writing raw ad-hoc `<button>`, `<input>`, `<select>`, `<dialog>`, `window.alert()`, or `window.confirm()`.
2. **Semantic tokens only**: Zero raw hex colors in `src/renderer/src/` components (narrow exception: CLI brand accent dots in `icons.tsx`). Always reference semantic `--as-*` tokens (directly or via the Tailwind v4 `@theme inline` mappings in `tokens.css`).
3. **Light & Dark parity**: Every new token or component must define and verify both Dark (`:root`, default) and Light (`[data-theme="light"]`) appearances, including contrast, hairlines, fills, and elevation shadows.
4. **Clean-room & iconography**: Never copy proprietary code, CSS, or product logos. Use monochrome `lucide-react` icons (`strokeWidth={1.75}`) or original geometric marks.
5. **Accessibility & focus safety**: Preserve keyboard navigation (`Arrow*`/`Enter`/`Escape`/`Tab`), `aria-*` semantics, visible `:focus-visible` rings, reduced-motion safety, and Radix `onCloseAutoFocus` handling (e.g. preventing focus steal when triggering inline rename from a `ContextMenu`).
6. **Process boundary**: `src/ui/` is renderer-only React + CSS. Import only pure types from `src/shared/`; never import `electron`, `node:*`, preload bridges, or kernel code. Register new exports in `src/ui/index.ts` and keep `@source "../../ui";` active in `src/renderer/src/index.css` so Tailwind v4 scans classes used here.
