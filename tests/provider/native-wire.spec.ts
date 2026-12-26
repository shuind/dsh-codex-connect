import { zstdDecompressSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  BlockAssembler,
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  codexBaselineModels,
  createOpenAICodexAdapter,
} from '../../src/features/provider/adapter.ts'
import { computeCodexDeltaInput, OPENAI_BETA_RESPONSES_WEBSOCKETS } from '../../src/features/provider/wire/headers.ts'
import { sanitizeSurrogates } from '../../src/features/provider/wire/replay.ts'
import { buildCodexWirePayload } from '../../src/features/provider/wire/request.ts'
import type { CodexWebSocketLike } from '../../src/features/provider/wire/types.ts'
import { OPENAI_CODEX_PROVIDER, type OpenAICodexCredentialStore } from '../../src/platform/auth/store.ts'
import type { OAuthCredential } from '../../src/platform/auth/types.ts'

function fakeJwt(accountId: string): string {
  const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${enc({ alg: 'none' })}.${enc({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })}.sig`
}

function fakeCredentialStore(accountId = 'acc_live_1'): OpenAICodexCredentialStore {
  const cred: OAuthCredential = {
    type: 'oauth',
    access: fakeJwt(accountId),
    refresh: 'ref_tok',
    expires: Date.now() + 3_600_000,
    accountId,
  }
  const captured = {
    read: async () => cred,
    modify: async () => cred,
  }
  return { captureActiveAccount: async () => captured } as unknown as OpenAICodexCredentialStore
}

class MockWebSocket implements CodexWebSocketLike {
  readyState = 0
  readonly sentFrames: Record<string, unknown>[] = []
  readonly closeCalls: Array<{ code?: number; reason?: string }> = []
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
    private readonly onSend: (frame: Record<string, unknown>, socket: MockWebSocket) => void,
    autoOpen = true,
  ) {
    if (autoOpen) {
      queueMicrotask(() => {
        if (this.readyState === 0) {
          this.readyState = 1
          this.emit('open', {})
        }
      })
    }
  }

  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (set === undefined) { set = new Set(); this.listeners.set(type, set) }
    set.add(listener)
  }

  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: 'open' | 'message' | 'error' | 'close', event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }

  emitJson(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) })
  }

  send(data: string): void {
    const parsed = JSON.parse(data) as Record<string, unknown>
    this.sentFrames.push(parsed)
    this.onSend(parsed, this)
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
    })
    this.readyState = 3
  }
}

async function collectStream(stream: AsyncIterable<StreamChunk>): Promise<{ chunks: StreamChunk[]; assembler: BlockAssembler }> {
  const chunks: StreamChunk[] = []
  const assembler = new BlockAssembler()
  for await (const chunk of stream) {
    chunks.push(chunk)
    assembler.push(chunk)
  }
  return { chunks, assembler }
}

function sseResponse(events: Record<string, unknown>[]): Response {
  const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('Native Codex WebSocket pool & continuation', () => {
  it('shares only the observer wire identity, not sockets, replies, request tracking or continuation resets', async () => {
    const parent = SessionId('main')
    const fork = SessionId('observer')
    const sockets: MockWebSocket[] = []
    const adapter = createOpenAICodexAdapter(fakeCredentialStore(), () => undefined, {
      forkParent: id => id === fork ? parent : undefined,
      websocketFactory(url, headers) {
        const socket = new MockWebSocket(url, headers, (_frame, ws) => {
          const role = headers['x-client-request-id']!
          queueMicrotask(() => {
            const item = { type: 'message', id: `msg_${role}`, role: 'assistant', content: [{ type: 'output_text', text: role, annotations: [] }] }
            ws.emitJson({ type: 'response.output_item.done', output_index: 0, item })
            ws.emitJson({ type: 'response.completed', response: { id: `resp_${role}`, status: 'completed', output: [item], usage: { input_tokens: 12, output_tokens: 1 } } })
          })
        })
        sockets.push(socket)
        return socket
      },
    })
    const route = { provider: OPENAI_CODEX_PROVIDER, model: 'gpt-6.3-astra' }
    const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const send = async (sessionId: SessionId, messages: Message[]) => {
      const { assembler } = await collectStream(adapter.stream({ ...route, sessionId, messages }))
      expect(assembler.finish).toEqual({ kind: 'stop' })
      return assembler.message({ ...route, ...(assembler.replayState ? { replayState: assembler.replayState } : {}) })
    }
    try {
      const prompt = user('shared')
      const original = await send(parent, [prompt])
      const branch = [prompt, original, user('private')]
      const privateAnswer = await send(fork, branch)
      expect(sockets).toHaveLength(2)
      expect(sockets[1]!.headers).toMatchObject({ 'session-id': parent, 'thread-id': parent, 'x-client-request-id': fork })
      expect(sockets[1]!.sentFrames[0]).toMatchObject({ prompt_cache_key: parent })
      expect(sockets[1]!.sentFrames[0]).not.toHaveProperty('previous_response_id')
      await Promise.all([send(fork, [...branch, privateAnswer, user('again')]), send(parent, [prompt, original, user('continue')])])
      expect(sockets[0]!.sentFrames[1]?.['previous_response_id']).toBe('resp_main')
      expect(sockets[1]!.sentFrames[1]?.['previous_response_id']).toBe('resp_observer')
      expect(JSON.stringify(sockets[0]!.sentFrames)).not.toContain('private')
      adapter.releaseFork(fork)
      expect(sockets[1]!.readyState).toBe(3)
      expect(sockets[0]!.readyState).toBe(1)
      expect(adapter.getWebSocketStats(fork)).toBeUndefined()
      expect(adapter.getWebSocketStats(parent)?.deltaRequests).toBe(1)
    } finally { adapter.dispose() }
  })

  it('keeps observer cache affinity on SSE fallback without putting the parent in fallback mode', async () => {
    const parent = SessionId('parent')
    const fork = SessionId('child')
    const headers: Headers[] = []
    const payloads: unknown[] = []
    const adapter = createOpenAICodexAdapter(fakeCredentialStore(), () => undefined, {
      forkParent: id => id === fork ? parent : undefined,
      websocketFactory(url, options) {
        const socket = new MockWebSocket(url, options, () => undefined, false)
        queueMicrotask(() => socket.emit('error', { message: 'offline' }))
        return socket
      },
      fetchImpl: (async (_url, options) => {
        headers.push(new Headers(options?.headers))
        payloads.push(JSON.parse(String(options?.body)))
        return sseResponse([
          { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_ok', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } },
          { type: 'response.completed', response: { id: 'resp_ok', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 1 } } },
        ])
      }) as typeof globalThis.fetch,
    })
    const send = (sessionId: SessionId) => collectStream(adapter.stream({
      provider: OPENAI_CODEX_PROVIDER, model: 'gpt-6.3-astra', sessionId,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'query' }], source: { kind: 'user' } })],
    }))
    try {
      await send(fork)
      expect(headers[0]!.get('session-id')).toBe(parent)
      expect(headers[0]!.get('thread-id')).toBe(parent)
      expect(headers[0]!.get('x-client-request-id')).toBe(fork)
      expect(payloads[0]).toMatchObject({ prompt_cache_key: parent })
      expect(adapter.getWebSocketStats(parent)).toBeUndefined()
      expect(adapter.getWebSocketStats(fork)?.sseFallbacks).toBe(1)
      adapter.releaseFork(fork)
      await send(SessionId('ordinary-subagent'))
      expect(headers[1]!.get('session-id')).toBe('ordinary-subagent')
      expect(payloads[1]).toMatchObject({ prompt_cache_key: 'ordinary-subagent' })
    } finally { adapter.dispose() }
  })

  it('preserves valid Unicode and replaces only unpaired UTF-16 surrogates during replay', () => {
    const valid = 'hello \u4e16\u754c \ud83d\ude80'
    expect(sanitizeSurrogates(valid)).toBe(valid)
    expect(sanitizeSurrogates(`\ud800${valid}\udc00\udfff\ud800`)).toBe(`\ufffd${valid}\ufffd\ufffd\ufffd`)
  })

  it('accepts only an ordered, unchanged input and response prefix for delta continuation', async () => {
    const model = codexBaselineModels()[0]!
    const previous = await buildCodexWirePayload({
      model,
      request: {
        provider: model.provider,
        model: model.id,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })],
      },
    })
    const response = { type: 'reasoning', summary: [{ text: 'summary' }], encrypted_content: 'opaque' }
    const tail = { role: 'user', content: 'next' }
    const next = { ...previous, input: structuredClone([...previous.input, response, tail]), max_output_tokens: 99 }
    expect(computeCodexDeltaInput(next, previous, [response])).toEqual([tail])
    expect(computeCodexDeltaInput(previous, previous, [response])).toBeUndefined()
    expect(computeCodexDeltaInput({ ...next, service_tier: 'priority' }, previous, [response])).toBeUndefined()
    expect(computeCodexDeltaInput(next, previous, [{ ...response, summary: [{ text: 'edited' }] }])).toBeUndefined()
    const reordered = { summary: response.summary, type: response.type, encrypted_content: 'opaque' }
    expect(computeCodexDeltaInput(next, previous, [reordered])).toBeUndefined()
    expect(computeCodexDeltaInput({ ...next, input: [tail, response, tail] }, previous, [response])).toBeUndefined()
  })

  it('reuses one WebSocket across turns with previous_response_id delta continuation, disjoint usage, and instant dispose', async () => {
    const sockets: MockWebSocket[] = []
    let turn = 0
    const adapter = createOpenAICodexAdapter(fakeCredentialStore('acc_ws_1'), () => undefined, {
      websocketFactory: (url, headers) => {
        const socket = new MockWebSocket(url, headers, (_frame, ws) => {
          turn += 1
          if (turn === 1) {
            queueMicrotask(() => {
              ws.emitJson({ type: 'response.created', response: { id: 'resp_turn_1', model: 'gpt-6.2-sol' } })
              ws.emitJson({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } })
              ws.emitJson({ type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Thinking...' })
              ws.emitJson({
                type: 'response.output_item.done',
                output_index: 0,
                item: { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Thinking...' }] },
              })
              ws.emitJson({
                type: 'response.output_item.added',
                output_index: 1,
                item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'bash', arguments: '' },
              })
              ws.emitJson({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"cmd":"echo ok"}' })
              ws.emitJson({
                type: 'response.output_item.done',
                output_index: 1,
                item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'bash', arguments: '{"cmd":"echo ok"}' },
              })
              ws.emitJson({
                type: 'response.completed',
                response: {
                  id: 'resp_turn_1',
                  model: 'gpt-6.2-sol',
                  status: 'completed',
                  output: [
                    // encrypted_content delivered only in response.completed.response.output (backfill path)
                    { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_blob_v1', summary: [{ type: 'summary_text', text: 'Thinking...' }] },
                  ],
                  usage: {
                    input_tokens: 1000,
                    input_tokens_details: { cached_tokens: 800 },
                    output_tokens: 120,
                    output_tokens_details: { reasoning_tokens: 40 },
                    total_tokens: 1120,
                  },
                },
              })
            })
          } else {
            queueMicrotask(() => {
              ws.emitJson({ type: 'response.created', response: { id: 'resp_turn_2', model: 'gpt-6.2-sol' } })
              ws.emitJson({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_2', role: 'assistant', phase: 'final_answer' } })
              ws.emitJson({ type: 'response.output_text.delta', output_index: 0, delta: 'DONE' })
              ws.emitJson({
                type: 'response.output_item.done',
                output_index: 0,
                item: { type: 'message', id: 'msg_2', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] },
              })
              ws.emitJson({
                type: 'response.completed',
                response: {
                  id: 'resp_turn_2',
                  status: 'completed',
                  output: [],
                  usage: { input_tokens: 1050, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 5, total_tokens: 1055 },
                },
              })
            })
          }
        })
        sockets.push(socket)
        return socket
      },
    })

    const sessionId = 'sess-ws-reuse' as never
    const tools = [{ name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } }]
    const userMsg = createUserMessage({ content: [{ type: 'text', text: 'Run echo ok' }], source: { kind: 'user' } })

    const first = await collectStream(adapter.stream({
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.2-sol',
      system: 'Be concise.',
      messages: [userMsg],
      tools,
      sessionId,
    }))

    expect(first.assembler.finish).toEqual({ kind: 'tool-calls' })
    expect(first.assembler.usage).toEqual({
      inputTokens: 200,
      cacheReadTokens: 800,
      outputTokens: 120,
      reasoningTokens: 40,
      totalTokens: 1120,
    })
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.url).toBe('wss://chatgpt.com/backend-api/codex/responses')
    expect(sockets[0]!.headers['openai-beta']).toBe(OPENAI_BETA_RESPONSES_WEBSOCKETS)
    expect(sockets[0]!.headers['chatgpt-account-id']).toBe('acc_ws_1')
    expect(sockets[0]!.headers['session-id']).toBe('sess-ws-reuse')
    expect(sockets[0]!.sentFrames[0]).toMatchObject({
      type: 'response.create',
      model: 'gpt-6.2-sol',
      store: false,
      stream: true,
    })
    expect(sockets[0]!.sentFrames[0]!['instructions']).toBeUndefined()
    expect((sockets[0]!.sentFrames[0]!['input'] as unknown[])[0]).toEqual({ role: 'developer', content: 'Be concise.' })

    // Turn 2: feed back the assembled assistant message (with backfilled encrypted_content) + tool result
    const assistantMsg = first.assembler.message({
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.2-sol',
      ...(first.assembler.replayState === undefined ? {} : { replayState: first.assembler.replayState }),
    })
    const toolResult = createToolResultMessage({
      callId: ToolCallId('call_1|fc_1'),
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    })

    const second = await collectStream(adapter.stream({
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.2-sol',
      system: 'Be concise.',
      messages: [userMsg, assistantMsg, toolResult],
      tools,
      sessionId,
    }))

    expect(second.assembler.finish).toEqual({ kind: 'stop' })
    expect(second.assembler.blocks()).toEqual([{ type: 'text', text: 'DONE' }])
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.sentFrames).toHaveLength(2)
    expect(sockets[0]!.sentFrames[1]).toMatchObject({
      type: 'response.create',
      previous_response_id: 'resp_turn_1',
      input: [{ type: 'function_call_output', call_id: 'call_1', output: 'ok' }],
    })
    expect(adapter.getWebSocketStats('sess-ws-reuse')).toMatchObject({
      requests: 2,
      connectionsCreated: 1,
      connectionsReused: 1,
      deltaRequests: 1,
      fullContextRequests: 1,
      sseFallbacks: 0,
    })

    // Instant cleanup on Headless exit
    adapter.dispose()
    expect(sockets[0]!.closeCalls).toEqual([{ code: 1000, reason: 'dispose' }])
  })

  it('rotates on websocket_connection_limit_reached and resets continuation on previous_response_not_found', async () => {
    const sockets: MockWebSocket[] = []
    let attempt = 0
    const adapter = createOpenAICodexAdapter(fakeCredentialStore(), () => undefined, {
      retryBaseDelayMs: 0,
      websocketFactory: (url, headers) => {
        const socket = new MockWebSocket(url, headers, (frame, ws) => {
          attempt += 1
          queueMicrotask(() => {
            if (attempt === 1) {
              ws.emitJson({ type: 'error', error: { code: 'websocket_connection_limit_reached', message: '60m limit reached' } })
            } else if (attempt === 2) {
              ws.emitJson({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_ok', role: 'assistant', content: [{ type: 'output_text', text: 'rotated-ok', annotations: [] }] } })
              ws.emitJson({ type: 'response.completed', response: { id: 'resp_rot', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2 } } })
            } else if (attempt === 3) {
              expect(frame['previous_response_id']).toBe('resp_rot')
              ws.emitJson({ type: 'error', error: { code: 'previous_response_not_found', message: 'response expired' } })
            } else {
              expect(frame['previous_response_id']).toBeUndefined()
              ws.emitJson({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_full', role: 'assistant', content: [{ type: 'output_text', text: 'resent-full', annotations: [] }] } })
              ws.emitJson({ type: 'response.completed', response: { id: 'resp_full', status: 'completed', output: [], usage: { input_tokens: 20, output_tokens: 2 } } })
            }
          })
        })
        sockets.push(socket)
        return socket
      },
    })

    const user1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const res1 = await collectStream(adapter.stream({
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.2-sol',
      messages: [user1],
      sessionId: 'sess-rotate' as never,
    }))
    expect(res1.assembler.finish).toEqual({ kind: 'stop' })
    expect(res1.assembler.blocks()).toEqual([{ type: 'text', text: 'rotated-ok' }])
    expect(sockets).toHaveLength(2)

    const assistant1 = res1.assembler.message({
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.2-sol',
      ...(res1.assembler.replayState === undefined ? {} : { replayState: res1.assembler.replayState }),
    })
    const user2 = createUserMessage({ content: [{ type: 'text', text: 'follow up' }], source: { kind: 'user' } })
    const res2 = await collectStream(adapter.stream({
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.2-sol',
      messages: [user1, assistant1, user2],
      sessionId: 'sess-rotate' as never,
    }))
    expect(res2.assembler.finish).toEqual({ kind: 'stop' })
    expect(res2.assembler.blocks()).toEqual([{ type: 'text', text: 'resent-full' }])
    expect(attempt).toBe(4)
    adapter.dispose()
  })

  it('automatically falls back from WebSocket to zstd-capable HTTP SSE in auto mode and remembers fallback per session', async () => {
    let wsAttempts = 0
    const fetchBodies: Record<string, unknown>[] = []
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const raw = init?.body
      const decoded = raw instanceof Uint8Array && headers.get('content-encoding') === 'zstd'
        ? Buffer.from(zstdDecompressSync(raw)).toString('utf8')
        : String(raw)
      fetchBodies.push(JSON.parse(decoded) as Record<string, unknown>)
      return sseResponse([
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_sse', role: 'assistant', content: [{ type: 'output_text', text: 'from-sse', annotations: [] }] } },
        { type: 'response.completed', response: { id: 'resp_sse', status: 'completed', output: [], usage: { input_tokens: 20, output_tokens: 3 } } },
      ])
    })

    const adapter = createOpenAICodexAdapter(fakeCredentialStore(), () => undefined, {
      retryBaseDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
      websocketFactory: (url, headers) => {
        wsAttempts += 1
        const socket = new MockWebSocket(url, headers, () => undefined, false)
        queueMicrotask(() => { socket.emit('error', { message: 'ECONNREFUSED' }) })
        return socket
      },
    })

    const sessionId = 'sess-fallback' as never
    const req = {
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.2-sol',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'x'.repeat(2048) }], source: { kind: 'user' } })],
      sessionId,
    }
    const first = await collectStream(adapter.stream(req))
    const second = await collectStream(adapter.stream(req))

    expect(first.assembler.blocks()).toEqual([{ type: 'text', text: 'from-sse' }])
    expect(second.assembler.blocks()).toEqual([{ type: 'text', text: 'from-sse' }])
    expect(wsAttempts).toBe(1) // Second turn skips WS directly due to sticky session fallback.
    expect(fetchBodies).toHaveLength(2)
    expect(adapter.getWebSocketStats('sess-fallback')?.sseFallbacks).toBe(1)
    adapter.dispose()
  })

  it.each(['deltas', 'input.done', 'item.done', 'all events'])('assembles one Harness grammar patch over SSE from %s', async mode => {
    const patch = '*** Begin Patch\n*** Add File: a.txt\n+"hello"\\\u4e16\u754c\n*** End Patch'
    const item = { type: 'custom_tool_call', id: 'ct_1', call_id: 'call_1', name: 'apply_patch' }
    const events: Record<string, unknown>[] = []
    if (mode !== 'item.done') {
      events.push({ type: 'response.output_item.added', output_index: 0, item: { ...item, input: '' } })
      for (const delta of [patch.slice(0, 20), patch.slice(20, mode === 'input.done' ? -5 : undefined)]) {
        events.push({ type: 'response.custom_tool_call_input.delta', output_index: 0, delta })
      }
      if (mode === 'input.done' || mode === 'all events') {
        events.push({ type: 'response.custom_tool_call_input.done', output_index: 0, input: patch })
      }
    }
    const finalItem = mode === 'item.done' || mode === 'all events' ? { ...item, input: patch } : item
    events.push(
      { type: 'response.output_item.done', output_index: 0, item: finalItem },
      { type: 'response.completed', response: { id: 'resp_patch', status: 'completed' } },
    )
    const adapter = createOpenAICodexAdapter(fakeCredentialStore(), () => undefined, {
      resolveTransport: () => 'sse',
      fetchImpl: async () => sseResponse(events),
    })
    try {
      const { chunks, assembler } = await collectStream(adapter.stream({
        provider: OPENAI_CODEX_PROVIDER,
        model: 'gpt-6.2-sol',
        messages: [],
        tools: [{ name: 'apply_patch', description: 'patch', parameters: { type: 'object' } }],
      }))
      expect(assembler.finish).toEqual({ kind: 'tool-calls' })
      expect(assembler.blocks()).toEqual([{
        type: 'tool-call', id: 'call_1|ct_1', name: 'apply_patch', arguments: JSON.stringify({ input: patch }),
      }])
      const streamed = chunks.flatMap(chunk => chunk.type === 'tool-call-delta' ? [chunk.argumentsDelta] : []).join('')
      expect(JSON.parse(streamed)).toEqual({ input: patch })
    } finally {
      adapter.dispose()
    }
  })

  it('rejects a final grammar patch that contradicts its streamed input', async () => {
    const item = { type: 'custom_tool_call', call_id: 'call_1', name: 'apply_patch' }
    const adapter = createOpenAICodexAdapter(fakeCredentialStore(), () => undefined, {
      resolveTransport: () => 'sse',
      fetchImpl: async () => sseResponse([
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.custom_tool_call_input.delta', output_index: 0, delta: 'first' },
        { type: 'response.output_item.done', output_index: 0, item: { ...item, input: 'different' } },
      ]),
    })
    try {
      const stream = adapter.stream({ provider: OPENAI_CODEX_PROVIDER, model: 'gpt-6.2-sol', messages: [] })
      await expect(collectStream(stream)).rejects.toMatchObject({ code: 'MALFORMED_RESPONSE' })
    } finally {
      adapter.dispose()
    }
  })

  it('retries pre-output server_overloaded errors cleanly but NEVER retries after partial output chunks', async () => {
    let calls = 0
    const fetchPreOutput = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        return sseResponse([{ type: 'error', error: { code: 'server_overloaded', message: 'busy' } }])
      }
      return sseResponse([
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_retry', role: 'assistant', content: [{ type: 'output_text', text: 'recovered', annotations: [] }] } },
        { type: 'response.completed', response: { id: 'resp_ok', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 2 } } },
      ])
    })

    const adapter1 = createOpenAICodexAdapter(fakeCredentialStore(), () => undefined, {
      resolveTransport: () => 'sse',
      retryBaseDelayMs: 0,
      fetchImpl: fetchPreOutput as unknown as typeof globalThis.fetch,
    })
    const recovered = await collectStream(adapter1.stream({
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.2-sol',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'retry me' }], source: { kind: 'user' } })],
    }))
    expect(calls).toBe(2)
    expect(recovered.assembler.finish).toEqual({ kind: 'stop' })
    expect(recovered.assembler.blocks()).toEqual([{ type: 'text', text: 'recovered' }])

    // Post-output failure MUST NOT retry
    let postOutputCalls = 0
    const fetchPostOutput = vi.fn(async () => {
      postOutputCalls += 1
      return sseResponse([
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_part', role: 'assistant' } },
        { type: 'response.output_text.delta', output_index: 0, delta: 'partial ' },
        { type: 'error', error: { code: 'server_overloaded', message: 'mid-stream failure' } },
      ])
    })
    const adapter2 = createOpenAICodexAdapter(fakeCredentialStore(), () => undefined, {
      resolveTransport: () => 'sse',
      retryBaseDelayMs: 0,
      fetchImpl: fetchPostOutput as unknown as typeof globalThis.fetch,
    })
    const failed = await collectStream(adapter2.stream({
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.2-sol',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'do not duplicate' }], source: { kind: 'user' } })],
    }))
    expect(postOutputCalls).toBe(1)
    expect(failed.assembler.finish).toMatchObject({ kind: 'error', failure: { code: 'SERVER' } })
  })

  it('closes an open WebSocket after an in-band quota error instead of returning it to the pool', async () => {
    const sockets: MockWebSocket[] = []
    let turn = 0
    const adapter = createOpenAICodexAdapter(fakeCredentialStore('acc_quota'), () => undefined, {
      retryBaseDelayMs: 0,
      websocketFactory: (url, headers) => {
        const socket = new MockWebSocket(url, headers, (_frame, ws) => {
          turn += 1
          queueMicrotask(() => {
            if (turn === 1) {
              ws.emitJson({ type: 'error', status: 429, error: { code: 'usage_limit_reached', plan_type: 'team', message: 'limit' } })
            } else {
              ws.emitJson({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_ok', role: 'assistant', content: [{ type: 'output_text', text: 'fresh-ok', annotations: [] }] } })
              ws.emitJson({ type: 'response.completed', response: { id: 'resp_ok', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 2 } } })
            }
          })
        })
        sockets.push(socket)
        return socket
      },
    })
    const req = {
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.3-astra',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
      sessionId: 'sess-quota' as never,
    }
    const first = await collectStream(adapter.stream(req))
    expect(first.assembler.finish).toMatchObject({ kind: 'error', failure: { code: 'QUOTA', status: 429 } })
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.readyState).toBe(3)
    expect(sockets[0]!.closeCalls).toEqual([{ code: 1000, reason: 'error' }])

    const second = await collectStream(adapter.stream(req))
    expect(second.assembler.blocks()).toEqual([{ type: 'text', text: 'fresh-ok' }])
    expect(sockets).toHaveLength(2)
    expect(adapter.getWebSocketStats('sess-quota')).toMatchObject({ connectionsCreated: 2, connectionsReused: 0, websocketFailures: 1 })
    adapter.dispose()
  })

  it('isolates pooled WebSockets by accountKey for distinct users in the same Team workspace', async () => {
    const teamJwt = (userId: string) => {
      const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
      return `${enc({ alg: 'none' })}.${enc({ 'https://api.openai.com/auth': { chatgpt_account_id: 'ws_team_1', chatgpt_user_id: userId } })}.sig`
    }
    let activeUser = 'user_a'
    const store = {
      captureActiveAccount: async () => {
        const cred: OAuthCredential = { type: 'oauth', access: teamJwt(activeUser), refresh: 'ref', expires: Date.now() + 3_600_000, accountId: 'ws_team_1' }
        return { read: async () => cred, modify: async () => cred }
      },
    } as unknown as OpenAICodexCredentialStore
    const sockets: MockWebSocket[] = []
    const adapter = createOpenAICodexAdapter(store, () => undefined, {
      websocketFactory: (url, headers) => {
        const socket = new MockWebSocket(url, headers, (_frame, ws) => {
          queueMicrotask(() => {
            ws.emitJson({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: `msg_${sockets.length}`, role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } })
            ws.emitJson({ type: 'response.completed', response: { id: `resp_${sockets.length}`, status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 1 } } })
          })
        })
        sockets.push(socket)
        return socket
      },
    })
    const req = {
      provider: OPENAI_CODEX_PROVIDER,
      model: 'gpt-6.3-astra',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
      sessionId: 'sess-team' as never,
    }
    await collectStream(adapter.stream(req))
    activeUser = 'user_b'
    await collectStream(adapter.stream(req))
    expect(sockets).toHaveLength(2)
    expect(sockets[0]!.headers['authorization']).toBe(`Bearer ${teamJwt('user_a')}`)
    expect(sockets[1]!.headers['authorization']).toBe(`Bearer ${teamJwt('user_b')}`)
    adapter.dispose()
  })

  it('retireConnections closes idle sockets immediately and retires in-flight sockets after release', async () => {
    const sockets: MockWebSocket[] = []
    let releaseBusy: (() => void) | undefined
    const adapter = createOpenAICodexAdapter(fakeCredentialStore('acc_retire'), () => undefined, {
      websocketFactory: (url, headers) => {
        const socket = new MockWebSocket(url, headers, (_frame, ws) => {
          const finish = () => {
            ws.emitJson({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } })
            ws.emitJson({ type: 'response.completed', response: { id: 'resp', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 1 } } })
          }
          if (headers['session-id'] === 'sess-busy' && releaseBusy === undefined) releaseBusy = finish
          else queueMicrotask(finish)
        })
        sockets.push(socket)
        return socket
      },
    })
    const msg = [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })]
    await collectStream(adapter.stream({ provider: OPENAI_CODEX_PROVIDER, model: 'gpt-6.3-astra', messages: msg, sessionId: 'sess-idle' as never }))
    const busyPromise = collectStream(adapter.stream({ provider: OPENAI_CODEX_PROVIDER, model: 'gpt-6.3-astra', messages: msg, sessionId: 'sess-busy' as never }))
    await vi.waitFor(() => { expect(releaseBusy).toBeDefined() })

    adapter.retireConnections()
    expect(sockets[0]!.closeCalls).toEqual([{ code: 1000, reason: 'account_changed' }])
    expect(sockets[1]!.readyState).toBe(1)

    releaseBusy!()
    const busyResult = await busyPromise
    expect(busyResult.assembler.blocks()).toEqual([{ type: 'text', text: 'ok' }])
    expect(sockets[1]!.readyState).toBe(3)
    await collectStream(adapter.stream({ provider: OPENAI_CODEX_PROVIDER, model: 'gpt-6.3-astra', messages: msg, sessionId: 'sess-busy' as never }))
    expect(sockets).toHaveLength(3)
    adapter.dispose()
  })
})

describe('GPT-6.2 wire invariants & legacy pi-ai v2 replay compatibility', () => {
  it('replays legacy pi-ai v2 encrypted reasoning and preserves/strips fc_ ids by model match', async () => {
    const sol62 = codexBaselineModels().find(entry => entry.id === 'gpt-6.2-sol')!
    const sol61 = codexBaselineModels().find(entry => entry.id === 'gpt-6.1-sol')!

    const legacyAssistant: Message = createAssistantMessage({
      content: [
        { type: 'reasoning', text: 'step' },
        { type: 'text', text: 'calling tool' },
        { type: 'tool-call', id: ToolCallId('call_9|fc_9'), name: 'bash', arguments: '{"cmd":"ls"}' },
      ],
      source: {
        provider: OPENAI_CODEX_PROVIDER,
        model: 'gpt-6.2-sol',
        replayState: {
          response: {
            kind: 'pi-ai',
            version: 2,
            provider: OPENAI_CODEX_PROVIDER,
            model: 'gpt-6.2-sol',
            api: 'openai-codex-responses',
          },
          blocks: [
            { type: 'reasoning', thinkingSignature: JSON.stringify({ type: 'reasoning', id: 'rs_legacy', encrypted_content: 'enc_legacy' }) },
            { type: 'text', textSignature: JSON.stringify({ v: 1, id: 'msg_legacy', phase: 'commentary' }) },
            { type: 'tool-call' },
          ],
        },
      },
    })

    const sameModelPayload = await buildCodexWirePayload({
      model: sol62,
      request: {
        provider: OPENAI_CODEX_PROVIDER,
        model: sol62.id,
        messages: [legacyAssistant],
      },
    })
    expect(sameModelPayload.input).toEqual([
      { type: 'reasoning', id: 'rs_legacy', encrypted_content: 'enc_legacy' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'calling tool', annotations: [] }],
        status: 'completed',
        id: 'msg_legacy',
        phase: 'commentary',
      },
      {
        type: 'function_call',
        id: 'fc_9',
        call_id: 'call_9',
        name: 'bash',
        arguments: '{"cmd":"ls"}',
        status: 'completed',
      },
    ])

    // Cross-model replay drops encrypted reasoning and fc_ id while keeping status: 'completed'.
    const crossModelPayload = await buildCodexWirePayload({
      model: sol61,
      request: {
        provider: OPENAI_CODEX_PROVIDER,
        model: sol61.id,
        messages: [legacyAssistant],
      },
    })
    expect(crossModelPayload.input).toEqual([
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'calling tool', annotations: [] }],
        status: 'completed',
        id: 'msg_legacy',
        phase: 'commentary',
      },
      {
        type: 'function_call',
        call_id: 'call_9',
        name: 'bash',
        arguments: '{"cmd":"ls"}',
        status: 'completed',
      },
    ])
  })

  it('maps gpt-6.3-astra persistent reasoning effort to wire effort disabled and rejects it on older models', async () => {
    const astra63 = codexBaselineModels().find(entry => entry.id === 'gpt-6.3-astra')!
    const sol62 = codexBaselineModels().find(entry => entry.id === 'gpt-6.2-sol')!

    const payload = await buildCodexWirePayload({
      model: astra63,
      reasoningEffort: 'persistent',
      request: {
        provider: OPENAI_CODEX_PROVIDER,
        model: astra63.id,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'persist' }], source: { kind: 'user' } })],
      },
    })
    expect(payload.model).toBe('gpt-6.3-astra')
    expect(payload.reasoning).toEqual({ effort: 'disabled', summary: 'auto' })

    await expect(buildCodexWirePayload({
      model: sol62,
      reasoningEffort: 'persistent',
      request: {
        provider: OPENAI_CODEX_PROVIDER,
        model: sol62.id,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'persist' }], source: { kind: 'user' } })],
      },
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_REASONING_EFFORT' })
  })

  it('includes role developer on initial and incremental additional_tools items', async () => {
    const astra63 = codexBaselineModels().find(entry => entry.id === 'gpt-6.3-astra')!
    const payload = await buildCodexWirePayload({
      model: astra63,
      request: {
        provider: OPENAI_CODEX_PROVIDER,
        model: astra63.id,
        system: 'base prompt',
        tools: [
          { name: 'inspect', description: 'inspect files', parameters: { type: 'object', properties: {} } },
          { name: 'get_goal', description: 'read goal', parameters: { type: 'object', properties: {} }, deferLoading: true },
        ],
        messages: [
          createUserMessage({ content: [{ type: 'text', text: 'status?' }], source: { kind: 'user' } }),
          createDeveloperMessage({ content: [{ type: 'tool-addition', toolName: 'get_goal' }], source: { kind: 'tool-registry' } }),
        ],
      },
    })

    expect(payload.tools).toBeUndefined()
    expect(payload.input[0]).toEqual({
      type: 'additional_tools',
      role: 'developer',
      tools: [
        { type: 'function', name: 'inspect', description: 'inspect files', parameters: { type: 'object', properties: {} }, strict: null },
      ],
    })
    const incremental = payload.input.filter(
      (item): item is Record<string, unknown> => typeof item === 'object' && item !== null && (item as Record<string, unknown>)['type'] === 'additional_tools',
    )
    expect(incremental).toHaveLength(2)
    expect(incremental[1]).toEqual({
      type: 'additional_tools',
      role: 'developer',
      tools: [
        { type: 'function', name: 'get_goal', description: 'read goal', parameters: { type: 'object', properties: {} }, strict: null },
      ],
    })
  })
})
