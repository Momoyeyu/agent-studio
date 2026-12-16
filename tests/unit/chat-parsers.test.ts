import { describe, expect, it } from 'vitest'
import { createClaudeLineParser, parseClaudeLine } from '../../src/kernel/chat-parser-claude.ts'
import { parseCodexLine } from '../../src/kernel/chat-parser-codex.ts'
import { parseGeminiDocument, parseGeminiLine } from '../../src/kernel/chat-parser-gemini.ts'
import {
  cleanCompactSummary,
  extractOversizedLineHint,
  MAX_FIELD_BYTES,
} from '../../src/kernel/chat-parser-utils.ts'

const TS = '2026-12-14T10:00:00.000Z'

describe('Claude transcript parser', () => {
  it('parses user, thinking, assistant, tool_use and tool_result blocks', () => {
    const user = parseClaudeLine(
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: TS,
        message: {
          role: 'user',
          content: [
            { type: 'text', text: '请检查代码' },
            { type: 'image', source: { data: 'SECRET_BASE64_DATA' } },
          ],
        },
      })
    )
    expect(user).toHaveLength(1)
    expect(user[0]).toMatchObject({ kind: 'user', text: '请检查代码\n\n[image]' })
    expect(JSON.stringify(user)).not.toContain('SECRET_BASE64_DATA')

    const assistant = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: TS,
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '先看入口文件' },
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'Edit',
              input: {
                file_path: '/repo/a.ts',
                old_string: 'const x = 1',
                new_string: 'const x = 2',
              },
            },
            { type: 'text', text: '已更新常量' },
          ],
        },
      })
    )
    expect(assistant.map((i) => i.kind)).toEqual(['thinking', 'tool_call', 'assistant'])
    expect(assistant[1]?.tool).toMatchObject({
      name: 'Edit',
      summary: 'Edit /repo/a.ts',
      status: 'running',
    })
    expect(assistant[1]?.tool?.input_excerpt).toContain('- const x = 1')
    expect(assistant[1]?.tool?.input_excerpt).toContain('+ const x = 2')

    const result = parseClaudeLine(
      JSON.stringify({
        type: 'user',
        uuid: 'u2',
        timestamp: TS,
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', is_error: false },
          ],
        },
      })
    )
    expect(result[0]).toMatchObject({
      toolUseId: 'toolu_1',
      isToolResult: true,
      tool: { status: 'done', output_tail: 'ok' },
    })
  })

  it('folds studio envelopes into system items, strips CLI noise, and skips malformed or meta lines', () => {
    const studio = parseClaudeLine(
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: TS,
        message: {
          role: 'user',
          content:
            '<studio-message from="Boss" from_id="n-1" kind="send">请关注构建失败</studio-message>',
        },
      })
    )
    expect(studio[0]).toMatchObject({ kind: 'system' })
    expect(studio[0]?.text).toContain('消息投递（Boss）：请关注构建失败')

    const noise = parseClaudeLine(
      JSON.stringify({
        type: 'user',
        uuid: 'u2',
        timestamp: TS,
        message: { role: 'user', content: '<command-message>compact</command-message>' },
      })
    )
    expect(noise).toEqual([])

    expect(parseClaudeLine('not json')).toEqual([])
    expect(parseClaudeLine('{broken')).toEqual([])
    expect(
      parseClaudeLine(JSON.stringify({ type: 'user', isMeta: true, message: { content: 'hi' } }))
    ).toEqual([])

    const compact = parseClaudeLine(
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'c1', timestamp: TS })
    )
    expect(compact).toEqual([
      {
        sourceId: 'compact:c1',
        kind: 'system',
        created_at: Date.parse(TS),
        text: '',
        divider: { kind: 'compact' },
      },
    ])
  })

  it('pairs compact_boundary with the continuation summary and strips harness meta blocks', () => {
    const parse = createClaudeLineParser()
    const boundary = parse(
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'c-boundary',
        timestamp: TS,
        compactMetadata: { trigger: 'auto', preTokens: 167137 },
      })
    )
    expect(boundary[0]).toMatchObject({ sourceId: 'compact:c-boundary', text: '' })

    expect(
      parse(JSON.stringify({ type: 'attachment', uuid: 'att-1', attachment: { type: 'date' } }))
    ).toEqual([])

    const continuation = parse(
      JSON.stringify({
        type: 'user',
        uuid: 'u-summary',
        timestamp: TS,
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        message: {
          role: 'user',
          content: [
            'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.',
            '',
            '<system-reminder>',
            '<tools-used-before-summary>Bash, Edit, Read</tools-used-before-summary>',
            '</system-reminder>',
            '',
            'Summary:',
            '1. Primary Request and Intent:',
            '   - Ship compact divider',
            '',
            'If you need specific details from before compaction (like exact code snippets), read the full transcript at: /tmp/session.jsonl',
            'Continue the conversation from where it left off without asking the user any further questions.',
            '',
            'The messages after this summary are the most recent messages from before compaction, kept verbatim.',
          ].join('\n'),
        },
      })
    )
    expect(continuation).toHaveLength(1)
    expect(continuation[0]?.sourceId).toBe('compact:c-boundary')
    expect(continuation[0]?.kind).toBe('system')
    expect(continuation[0]?.divider).toEqual({ kind: 'compact' })
    expect(continuation[0]?.text).toBe('1. Primary Request and Intent:\n   - Ship compact divider')

    const nextUser = parse(
      JSON.stringify({ type: 'user', uuid: 'u-next', message: { role: 'user', content: '继续' } })
    )
    expect(nextUser[0]).toMatchObject({ kind: 'user', text: '继续' })
    expect(nextUser[0]?.divider).toBeUndefined()
  })

  it('recognizes continuation summaries by prefix or compact flag and handles microcompact and resume summary', () => {
    const prefixed = parseClaudeLine(
      JSON.stringify({
        type: 'user',
        uuid: 'u-prefix',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'This session is being continued from a previous conversation.\n\nSummary:\n- point A',
            },
          ],
        },
      })
    )
    expect(prefixed[0]).toMatchObject({
      sourceId: 'compact:u-prefix',
      kind: 'system',
      text: '- point A',
      divider: { kind: 'compact' },
    })

    const flagged = parseClaudeLine(
      JSON.stringify({
        type: 'user',
        uuid: 'u-flag',
        compact: true,
        message: { role: 'user', content: '1. Recap\n- point B' },
      })
    )
    expect(flagged[0]).toMatchObject({ kind: 'system', text: '1. Recap\n- point B' })

    const micro = parseClaudeLine(
      JSON.stringify({
        type: 'system',
        subtype: 'microcompact_boundary',
        uuid: 'm1',
        timestamp: TS,
      })
    )
    expect(micro[0]).toMatchObject({ sourceId: 'compact:m1', divider: { kind: 'compact' } })

    const resumed = parseClaudeLine(
      JSON.stringify({ type: 'summary', summary: 'Refactored chat timeline', leafUuid: 'leaf-1' })
    )
    expect(resumed[0]).toMatchObject({
      kind: 'system',
      text: 'Refactored chat timeline',
      divider: { kind: 'summary' },
    })
  })

  it('cleans escaped XML meta blocks without leaking tags into the summary note', () => {
    const cleaned = cleanCompactSummary(
      [
        'This session is being continued from a previous conversation.',
        '&lt;tools-used-before-summary&gt;Read, Bash&lt;/tools-used-before-summary&gt;',
        '<system-reminder>hidden meta</system-reminder>',
        'Summary:',
        '2. Key Details:\n- Uses `SegmentDivider`',
      ].join('\n\n')
    )
    expect(cleaned).toBe('2. Key Details:\n- Uses `SegmentDivider`')
    expect(cleaned).not.toContain('<')
    expect(cleaned).not.toContain('&lt;')
  })

  it('caps oversized text fields at 32KB with truncation metadata', () => {
    const huge = '汉'.repeat(Math.ceil((MAX_FIELD_BYTES + 5000) / 3))
    const parsed = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-big',
        timestamp: TS,
        message: { role: 'assistant', content: [{ type: 'text', text: huge }] },
      })
    )
    expect(parsed[0]?.truncated).toBe(true)
    expect(parsed[0]?.original_bytes).toBe(Buffer.byteLength(huge, 'utf8'))
    expect(Buffer.byteLength(parsed[0]?.text ?? '', 'utf8')).toBeLessThan(MAX_FIELD_BYTES + 64)
  })

  it('turns Claude API error records into standalone inline error items with concise titles', () => {
    const tooLarge = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        uuid: 'api-1',
        timestamp: TS,
        isApiErrorMessage: true,
        message: {
          role: 'assistant',
          model: '<synthetic>',
          stop_reason: null,
          content: [
            {
              type: 'text',
              text: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.2.content.0.image.source.base64: image exceeds 5 MB maximum: 7340032 bytes > 5242880 bytes"}}',
            },
          ],
        },
      })
    )
    expect(tooLarge).toHaveLength(1)
    expect(tooLarge[0]).toMatchObject({
      sourceId: 'error:api-1',
      kind: 'system',
      text: 'API 错误 400 · 图片尺寸或体积超出模型限制',
      error: {
        title: 'API 错误 400 · 图片尺寸或体积超出模型限制',
      },
    })
    expect(tooLarge[0]?.error?.detail).toContain('7340032 bytes')
    expect(tooLarge[0]?.error?.title).not.toContain('{')

    const unsupported = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        uuid: 'api-2',
        message: {
          role: 'assistant',
          model: '<synthetic>',
          content: [
            {
              type: 'text',
              text: 'API Error: 400 {"error":{"message":"this model does not support image input"}}',
            },
          ],
        },
      })
    )
    expect(unsupported[0]?.error?.title).toBe('API 错误 400 · 当前模型或代理不支持图片输入')

    const aborted = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        uuid: 'api-3',
        isApiErrorMessage: true,
        message: {
          role: 'assistant',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'API Error: Request was aborted.' }],
        },
      })
    )
    expect(aborted[0]?.error?.title).toBe('API 错误 · 请求已中止')
  })

  it('surfaces system error records and drops synthetic No response requested placeholders', () => {
    const sys = parseClaudeLine(
      JSON.stringify({
        type: 'system',
        subtype: 'error',
        level: 'error',
        uuid: 'sys-err',
        timestamp: TS,
        content: 'Failed to read image: unsupported image format',
      })
    )
    expect(sys[0]).toMatchObject({
      sourceId: 'error:sys-err',
      kind: 'system',
      error: { title: '错误 · 当前模型或代理不支持图片输入' },
    })

    const nrr = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        uuid: 'nrr-1',
        message: {
          role: 'assistant',
          model: '<synthetic>',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'No response requested.' }],
        },
      })
    )
    expect(nrr).toEqual([])
  })

  it('marks error tool_result blocks and recovers oversized API error lines', () => {
    const failed = parseClaudeLine(
      JSON.stringify({
        type: 'user',
        uuid: 'u-err',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_img',
              is_error: true,
              content: 'Error: Could not process image: invalid PNG header',
            },
          ],
        },
      })
    )
    expect(failed[0]).toMatchObject({
      toolUseId: 'toolu_img',
      isToolResult: true,
      tool: { status: 'error', output_tail: 'Error: Could not process image: invalid PNG header' },
    })

    const oversized = `{"type":"assistant","isApiErrorMessage":true,"uuid":"api-big","message":{"model":"<synthetic>","content":[{"type":"text","text":"API Error: 413 image exceeds 5 MB maximum ${'x'.repeat(600 * 1024)}"}]}}`
    const hint = extractOversizedLineHint(oversized)
    expect(hint).toHaveLength(1)
    expect(hint[0]).toMatchObject({
      sourceId: 'error:api-big',
      kind: 'system',
      error: { title: 'API 错误 413 · 图片尺寸或体积超出模型限制' },
    })
  })
})

describe('Codex transcript parser', () => {
  it('parses response_item records and deduplicates mirrored event_msg records', () => {
    const parse = parseCodexLine()
    const line = (type: string, payload: unknown) =>
      JSON.stringify({ timestamp: TS, type, payload })

    const user1 = parse(
      line('response_item', { type: 'message', role: 'user', content: [{ text: 'hello' }] })
    )
    const user2 = parse(line('event_msg', { type: 'user_message', message: 'hello' }))
    expect(user1).toHaveLength(1)
    expect(user2).toEqual([])

    const call = parse(
      line('response_item', {
        id: 'fc1',
        type: 'function_call',
        call_id: 'call_1',
        name: 'exec',
        arguments: '{"command":"ls"}',
      })
    )
    expect(call[0]?.tool).toMatchObject({ name: 'exec', status: 'running', summary: 'exec ls' })

    const output = parse(
      line('response_item', {
        type: 'function_call_output',
        call_id: 'call_1',
        output: '{"output":"a.ts\\nb.ts"}',
      })
    )
    expect(output[0]).toMatchObject({
      toolUseId: 'call_1',
      isToolResult: true,
      tool: { status: 'done', output_tail: 'a.ts\nb.ts' },
    })

    const shell = parse(
      line('response_item', {
        id: 'sh1',
        type: 'local_shell_call',
        call_id: 'call_2',
        status: 'completed',
        action: { command: ['pnpm', 'test'] },
      })
    )
    expect(shell[0]?.tool).toMatchObject({
      name: 'shell',
      summary: 'shell pnpm test',
      status: 'done',
    })
  })

  it('redacts view_image base64 payloads in function_call_output variants', () => {
    const parse = parseCodexLine()
    const dataUrl = `data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUg'.repeat(64)}`
    const outputs: unknown[] = [
      dataUrl,
      JSON.stringify({
        content: [{ type: 'input_image', image_url: dataUrl }],
      }),
      JSON.stringify({ output: dataUrl }),
      JSON.stringify({
        content: [
          { type: 'input_text', text: 'screenshot captured' },
          { type: 'image', image_url: dataUrl },
        ],
      }),
      [{ type: 'input_image', image_url: dataUrl }],
    ]
    outputs.forEach((output, index) => {
      const items = parse(
        JSON.stringify({
          timestamp: TS,
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: `img_${index}`, output },
        })
      )
      const tail = items[0]?.tool?.output_tail ?? ''
      expect(tail).not.toContain('base64')
      expect(tail).not.toContain('iVBOR')
      expect(tail).toContain('[image]')
    })
  })
})

describe('Gemini transcript parser', () => {
  it('parses session documents and jsonl lines including thoughts and tool calls', () => {
    const doc = JSON.stringify({
      sessionId: '11111111-2222-4333-8444-555555555555',
      messages: [
        { id: 'm1', type: 'user', timestamp: TS, content: '介绍一下项目' },
        {
          id: 'm2',
          type: 'gemini',
          timestamp: TS,
          thoughts: [{ subject: 'Plan', description: '读取 README' }],
          content: '这是一个 Agent 工作台',
          toolCalls: [
            {
              id: 'g1',
              name: 'read_file',
              args: { path: 'README.md' },
              status: 'success',
              resultDisplay: '# Demo',
            },
          ],
        },
      ],
    })
    const items = parseGeminiDocument(doc)
    expect(items.map((i) => i.kind)).toEqual([
      'user',
      'thinking',
      'assistant',
      'tool_call',
      'tool_call',
    ])
    expect(items[3]?.toolUseId).toBe('g1')
    expect(items[4]).toMatchObject({
      toolUseId: 'g1',
      isToolResult: true,
      tool: { status: 'done', output_tail: '# Demo' },
    })

    const lineItems = parseGeminiLine(
      JSON.stringify({ id: 'e1', type: 'error', timestamp: TS, content: 'rate limited' })
    )
    expect(lineItems[0]).toMatchObject({ kind: 'system', text: '错误：rate limited' })
  })
})

describe('oversized line fallback', () => {
  it('extracts tool_use_id hint from a >512KB line without parsing the full JSON', () => {
    const line = `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_big","content":"${'x'.repeat(600 * 1024)}"}]}}`
    const hints = extractOversizedLineHint(line)
    expect(hints).toHaveLength(1)
    expect(hints[0]).toMatchObject({ toolUseId: 'toolu_big', isToolResult: true, truncated: true })
  })
})
