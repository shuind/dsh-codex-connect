/** Unified resilient Codex Responses client: WebSocket pooling -> pre-output retries -> automatic SSE fallback. */

import { LlmError, type LlmFailure, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { OpenAICodexBackendRequests } from '../../../platform/http/backend-request.ts'
import { translateCodexEvents } from './events.ts'
import { streamCodexSseEvents } from './sse.ts'
import {
  CodexWireError,
  type CodexModelSpec,
  type CodexRequestCredentials,
  type CodexTransportMode,
  type CodexWireHooks,
  type CodexWirePayload,
} from './types.ts'
import type { CodexWebSocketPool } from './websocket.ts'

const DEFAULT_PRE_OUTPUT_RETRIES = 2
const BASE_RETRY_DELAY_MS = 500
const MAX_RETRY_DELAY_MS = 10_000
const MAX_HONORED_RETRY_AFTER_MS = 30_000

export interface StreamCodexResponsesOptions {
  readonly model: CodexModelSpec
  readonly payload: CodexWirePayload
  readonly credentials: CodexRequestCredentials
  readonly transport: CodexTransportMode
  readonly pool: CodexWebSocketPool
  readonly sessionId?: string
  /** Cache affinity only. Pool, diagnostics, retries and fallback always belong to sessionId. */
  readonly wireSessionId?: string
  readonly providerThinkingLevel?: string
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly idleTimeoutMs?: number
  readonly maxPreOutputRetries?: number
  readonly retryBaseDelayMs?: number
  readonly fetchImpl?: typeof globalThis.fetch
  readonly backendRequests?: OpenAICodexBackendRequests
  readonly hooks?: CodexWireHooks
  readonly onDiagnosticMeta?: (meta: {
    clientRequestId?: string
    transport?: 'websocket' | 'sse'
    httpStatus?: number
    httpRequestId?: string
    retryAfterMs?: number
    errorCode?: string
  }) => void
}

async function waitRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) return
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return }
    const onAbort = (): void => { clearTimeout(timer); reject(signal?.reason) }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    if (typeof timer.unref === 'function') timer.unref()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function computeRetryDelay(error: CodexWireError, attempt: number, baseDelayMs: number): number {
  if (error.retryAfterMs !== undefined && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
    return Math.min(error.retryAfterMs, MAX_HONORED_RETRY_AFTER_MS)
  }
  return Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** attempt)
}

function toLlmFailure(error: unknown): LlmFailure {
  if (error instanceof CodexWireError) {
    return {
      message: error.message,
      code: error.code,
      ...(error.status === undefined ? {} : { status: error.status }),
      ...(error.retryAfterMs === undefined ? {} : { providerRetryAfterMs: error.retryAfterMs }),
      ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    }
  }
  if (error instanceof LlmError) return error.failure
  return {
    message: error instanceof Error ? error.message : String(error),
    code: 'TRANSPORT',
  }
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (error instanceof CodexWireError && error.code === 'ABORTED') return true
  return error instanceof Error && error.name === 'AbortError'
}

/**
 * Stream one Codex Responses V2 turn as DSH {@link StreamChunk}s.
 *
 * Guarantees:
 * - Never retries or switches transports after the first output chunk has been emitted.
 * - Retries transient pre-output failures (`server_overloaded`, 429/5xx, WS rotation, missing continuation).
 * - Automatically falls back from WebSocket to HTTP SSE in `'auto'` mode on connect/frame errors.
 */
export async function* streamCodexResponses(options: StreamCodexResponsesOptions): AsyncGenerator<StreamChunk> {
  const {
    model, credentials, transport, pool, sessionId,
    providerThinkingLevel, extraHeaders, signal, idleTimeoutMs,
    fetchImpl, backendRequests, hooks, onDiagnosticMeta,
  } = options
  const maxRetries = options.maxPreOutputRetries ?? DEFAULT_PRE_OUTPUT_RETRIES
  const baseDelayMs = options.retryBaseDelayMs ?? BASE_RETRY_DELAY_MS

  let payload = options.payload
  if (hooks?.onPayload !== undefined) {
    const replaced = await hooks.onPayload(payload, model)
    if (replaced !== undefined) payload = replaced
  }

  let emittedAnyChunk = false
  const canTryWs = transport !== 'sse' && !pool.isSseFallbackActive(sessionId)

  if (canTryWs) {
    let rotatedOnce = false
    let resetContinuationOnce = false
    let retryAttempt = 0
    let fellBackToSse = false

    while (true) {
      let handle: Awaited<ReturnType<CodexWebSocketPool['startTurn']>> | undefined
      try {
        onDiagnosticMeta?.({ transport: 'websocket', ...(sessionId === undefined ? {} : { clientRequestId: sessionId }) })
        handle = await pool.startTurn({
          model,
          payload,
          credentials,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(options.wireSessionId === undefined ? {} : { wireSessionId: options.wireSessionId }),
          ...(extraHeaders === undefined ? {} : { extraHeaders }),
          useDeltaContinuation: !resetContinuationOnce,
          ...(signal === undefined ? {} : { signal }),
          ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
        })

        const chunks = translateCodexEvents(handle.events, {
          model,
          ...(providerThinkingLevel === undefined ? {} : { providerThinkingLevel }),
          ...(hooks?.onProviderStreamEvent === undefined
            ? {}
            : { onEvent: event => hooks.onProviderStreamEvent!(event, model) }),
          onCompleted: turn => {
            handle?.commitContinuation(turn.responseId, turn.wireItems)
          },
        })

        for await (const chunk of chunks) {
          emittedAnyChunk = true
          yield chunk
        }
        return
      } catch (error: unknown) {
        handle?.fail()
        if (isAbortError(error, signal)) {
          yield {
            type: 'finish',
            reason: { kind: 'aborted', failure: { message: 'OpenAI Codex request aborted', code: 'ABORTED' } },
          }
          return
        }
        if (emittedAnyChunk) {
          // Never retry after streaming partial output to the caller.
          if (error instanceof LlmError && error.code === 'MALFORMED_RESPONSE') throw error
          yield { type: 'finish', reason: { kind: 'error', failure: toLlmFailure(error) } }
          return
        }
        if (error instanceof CodexWireError) {
          if (error.rotateConnection && !rotatedOnce) {
            rotatedOnce = true
            pool.closeSession(sessionId)
            continue
          }
          if (error.resetContinuation && !resetContinuationOnce) {
            resetContinuationOnce = true
            pool.clearContinuation(sessionId, credentials.accountKey ?? credentials.accountId)
            continue
          }
          if (error.transportFailure && transport === 'auto') {
            pool.markSseFallback(sessionId, error.message)
            fellBackToSse = true
            break
          }
          if (error.retryable && retryAttempt < maxRetries && (error.retryAfterMs ?? 0) <= MAX_HONORED_RETRY_AFTER_MS) {
            const delay = computeRetryDelay(error, retryAttempt, baseDelayMs)
            retryAttempt += 1
            await waitRetry(delay, signal)
            continue
          }
        }
        if (error instanceof LlmError && error.code === 'MALFORMED_RESPONSE') throw error
        yield { type: 'finish', reason: { kind: 'error', failure: toLlmFailure(error) } }
        return
      }
    }

    if (!fellBackToSse) return
  }

  // HTTP SSE path (primary when transport === 'sse', or automatic fallback from WebSocket).
  let retryAttempt = 0
  while (true) {
    try {
      onDiagnosticMeta?.({ transport: 'sse' })
      const events = streamCodexSseEvents({
        model,
        payload,
        credentials,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(options.wireSessionId === undefined ? {} : { wireSessionId: options.wireSessionId }),
        ...(extraHeaders === undefined ? {} : { extraHeaders }),
        ...(signal === undefined ? {} : { signal }),
        ...(fetchImpl === undefined ? {} : { fetchImpl }),
        ...(backendRequests === undefined ? {} : { backendRequests }),
        ...(hooks === undefined ? {} : { hooks }),
        ...(onDiagnosticMeta === undefined ? {} : { onDiagnosticMeta }),
      })
      const chunks = translateCodexEvents(events, {
        model,
        ...(providerThinkingLevel === undefined ? {} : { providerThinkingLevel }),
        ...(hooks?.onProviderStreamEvent === undefined
          ? {}
          : { onEvent: event => hooks.onProviderStreamEvent!(event, model) }),
      })
      for await (const chunk of chunks) {
        emittedAnyChunk = true
        yield chunk
      }
      return
    } catch (error: unknown) {
      if (isAbortError(error, signal)) {
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { message: 'OpenAI Codex request aborted', code: 'ABORTED' } },
        }
        return
      }
      if (!emittedAnyChunk && error instanceof CodexWireError && error.retryable && retryAttempt < maxRetries
        && (error.retryAfterMs ?? 0) <= MAX_HONORED_RETRY_AFTER_MS) {
        const delay = computeRetryDelay(error, retryAttempt, baseDelayMs)
        retryAttempt += 1
        await waitRetry(delay, signal)
        continue
      }
      if (error instanceof LlmError && error.code === 'MALFORMED_RESPONSE') throw error
      yield { type: 'finish', reason: { kind: 'error', failure: toLlmFailure(error) } }
      return
    }
  }
}
