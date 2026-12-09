/** Request-local, bounded diagnostics for Codex WebSocket/SSE failures. Never logs payloads. */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { safeOpenAICodexRequestId } from '../../platform/http/backend-policy.ts'

export interface CodexSafeDiagnostic {
  clientRequestId: string
  transport?: 'websocket' | 'sse'
  httpStatus?: number
  httpRequestId?: string
  sseRequestId?: string
  eventType?: 'error' | 'response.failed'
  errorCode?: string
  errorType?: string
  retryAfterMs?: number
}

interface RequestScope {
  current?: CodexSafeDiagnostic
}

const requestScope = new AsyncLocalStorage<RequestScope>()

function safeErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,79}$/u.test(value) ? value : undefined
}

/** Update the active request-local diagnostic metadata (secret-free). */
export function recordCodexDiagnostic(patch: Partial<CodexSafeDiagnostic> & { clientRequestId?: string }): void {
  const scope = requestScope.getStore()
  if (scope === undefined) return
  if (patch.clientRequestId !== undefined && scope.current?.clientRequestId !== patch.clientRequestId) {
    scope.current = { clientRequestId: patch.clientRequestId }
  }
  const target = scope.current
  if (target === undefined) return
  if (patch.transport !== undefined) target.transport = patch.transport
  if (patch.httpStatus !== undefined) target.httpStatus = patch.httpStatus
  const httpReqId = safeOpenAICodexRequestId(patch.httpRequestId)
  if (httpReqId !== undefined) target.httpRequestId = httpReqId
  const sseReqId = safeOpenAICodexRequestId(patch.sseRequestId)
  if (sseReqId !== undefined) target.sseRequestId = sseReqId
  if (patch.eventType !== undefined) target.eventType = patch.eventType
  const code = safeErrorCode(patch.errorCode)
  if (code !== undefined) target.errorCode = code
  const type = safeErrorCode(patch.errorType)
  if (type !== undefined) target.errorType = type
  if (patch.retryAfterMs !== undefined && Number.isFinite(patch.retryAfterMs) && patch.retryAfterMs >= 0) {
    target.retryAfterMs = patch.retryAfterMs
  }
}

/** Append diagnostics after DSH has classified the error; request ids must not affect classification. */
export function streamWithCodexRequestDiagnostics(
  stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>,
  options: GenerateOptions,
): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      const scope: RequestScope = {}
      const iterator = requestScope.run(scope, () => stream(options)[Symbol.asyncIterator]())
      try {
        while (true) {
          const next = await requestScope.run(scope, () => iterator.next())
          if (next.done) return
          const chunk = next.value
          if (chunk.type === 'finish' && chunk.reason.kind === 'error' && chunk.reason.failure !== undefined && scope.current !== undefined) {
            yield {
              ...chunk,
              reason: {
                ...chunk.reason,
                failure: {
                  ...chunk.reason.failure,
                  message: `${chunk.reason.failure.message}\n[Codex diagnostics: ${JSON.stringify(scope.current)}]`,
                },
              },
            }
          } else {
            yield chunk
          }
        }
      } finally {
        try { await requestScope.run(scope, () => iterator.return?.()) } finally { delete scope.current }
      }
    },
  }
}
