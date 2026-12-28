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

## SenseVoiceSmall (offline voice input)

- **Project**: SenseVoiceSmall (`https://huggingface.co/FunAudioLLM/SenseVoiceSmall`, `https://modelscope.cn/models/iic/SenseVoiceSmall`)
- **Authors**: FunAudioLLM / FunASR, Alibaba Group
- **Bundled form**: sherpa-onnx ONNX INT8 conversion (`https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`, revision `2365baeacb507f821a0c8120fcee3d484dba7a07`): `model.int8.onnx` (SHA-256 `c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51`) and `tokens.txt` (SHA-256 `f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc`)
- **License**: FunASR Model Open Source License Agreement v1.1, Copyright (C) 2023 Alibaba Group, with the SenseVoiceSmall commercial-use clarification (`https://github.com/QwenAudio/SenseVoice/blob/995f3f014d60436dd3f0272b1cad4daa6a46d35c/MODEL_LICENSE.md`). Commercial use, modification, and redistribution of converted or quantized weights inside installers are permitted; attribution and retention of the SenseVoiceSmall name are required (§2.2). The full bilingual clarification text ships in the bundle at `runtime/voice/sensevoice/MODEL_LICENSE.md`.

Required attribution notice (§2.2):

> SenseVoiceSmall by FunAudioLLM / FunASR, Alibaba Group. [Original model](https://huggingface.co/FunAudioLLM/SenseVoiceSmall) · [FunASR Model License v1.1 and SenseVoiceSmall clarification](https://github.com/QwenAudio/SenseVoice/blob/main/MODEL_LICENSE.md)

### License text

```text
FunASR Model Open Source License Agreement

Version: 1.1
Terms revised on 2024-11-20. This date does not set an expiration date for the license.

Copyright (C) 2023 Alibaba Group. All rights reserved.

Thank you for choosing the FunASR open-source model. The FunASR open-source model includes a range of free and open industrial models for you to use, modify, share, and learn from.

To ensure better community collaboration, we have established the following agreement, and we hope you will read and comply with its terms.
Definitions

In this agreement, [FunASR Software] refers to FunASR open-source model weights and their derivatives, including finetuned models; [You] refers to individuals or organizations using, modifying, sharing, and learning from [FunASR Software].

2 License and Restrictions

2.1 License

You are free to use, copy, modify, and share [FunASR Software] under the terms of this agreement.

2.2 Restrictions

When using, copying, modifying, and sharing [FunASR Software], you must attribute the source and author information and retain relevant model names in [FunASR Software].

3 Responsibility and Risk

[FunASR Software] is provided for reference and learning purposes only, and Alibaba Group assumes no responsibility for any direct or indirect losses resulting from your use or modification of [FunASR Software]. You should assume all risks associated with using and modifying [FunASR Software].

4 Community Conduct Guidelines

4.1 Encouraged Behavior

The community welcomes developers and users to engage in discussions about [FunASR Software]. Participants are encouraged to interact in a friendly, polite, and respectful manner to foster constructive discussion and collaboration.

4.2 Prohibited Behavior

Individual or organizational users shall not engage in unjustified denigration, malicious smearing, or baseless insults against [FunASR Software]. Such behavior is considered a violation of the spirit of community cooperation. If a user is found to be engaging in the prohibited behavior mentioned above, it will be considered an automatic forfeiture of all licenses under this agreement.

5 Termination

If you violate any terms of this agreement, your license will automatically terminate, and you must cease using, copying, modifying, and sharing [FunASR Software].

6 Revisions

This agreement may be updated and revised occasionally. The revised agreement will be published in the official repository of [FunASR Software] and will take effect automatically. Continuing to use, copy, modify, and share [FunASR Software] indicates your acceptance of the revised agreement.

7 Miscellaneous

This agreement is governed by the laws of [Country/Region]. If any provision is deemed illegal, invalid, or unenforceable, that provision shall be considered severed from this agreement, and the remaining provisions shall continue to be valid and binding.

If you have any questions or comments regarding this agreement, please contact us.

Copyright © 2023 Alibaba Group. All rights reserved.
```
