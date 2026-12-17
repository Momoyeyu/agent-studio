# Third-Party Notices

Agent Studio is licensed under the MIT License (see `LICENSE`). Portions of the
chat timeline, tool-folding, and composer experience are adapted from or informed
by the third-party open-source project listed below.

## Orca

- **Project**: Orca (`https://github.com/stablyai/orca`)
- **Reference revision**: `adb9c07ac18ca776bc5a3d770238f93c6b6accd2`
- **License**: MIT License, Copyright (c) 2026 Lovecast Inc.

### Adapted / derived files

| Agent Studio file | Orca source | Nature of use |
| --- | --- | --- |
| `src/renderer/src/components/chat/chat-tool-meta.ts` | `src/shared/native-chat/tools/native-chat-tool-icon.ts`, `native-chat-tool-run-sentence.ts`, `native-chat-tool-run-header.ts` | Tool-name → category/glyph classification and run-sentence summarization adapted to Agent Studio's `ChatToolCallInfo` contract and Chinese UI copy |
| `src/renderer/src/components/chat/chat-disclosure.ts` | `src/renderer/src/components/native-chat/messages/disclosure/native-chat-disclosure-store.ts` | Bounded, keyed disclosure-state store kept outside row components |
| `src/renderer/src/components/chat/chat-turns.ts` | `src/shared/native-chat/transcript/folding/native-chat-work-run.ts`, `src/shared/native-chat/tools/native-chat-tool-fold.ts` | Turn/work-run grouping and stable entry keys adapted to Agent Studio's `ChatTimelineItem` stream |
| `src/renderer/src/components/chat/chat-scroll.ts` | `src/renderer/src/components/native-chat/viewport/scroll/native-chat-autoscroll.ts` | Stick-to-bottom follow geometry, programmatic-scroll vs. reader-scroll discrimination, and reader gesture classification adapted into a framework-free controller |
| `src/renderer/src/components/chat/use-chat-stick-to-bottom.ts` | `src/renderer/src/components/native-chat/viewport/scroll/native-chat-reader-scroll-input.ts` | Reader scroll input handlers (nested-scroller gesture routing, editable-target guard) adapted to Agent Studio's chat viewport hook |

### License text

```text
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
