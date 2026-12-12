/** Native wire request builder and retry loop for Responses V2 compaction. */

import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { GenerateOptions, ImageAttachmentAccessResolver } from '@deepseek-ai/dsh-llm'
import type { OpenAICodexReasoningEffort, OpenAICodexSpeedMode } from '../../shared/models.ts'
import { prepareOpenAICodexBackendHeaders, readRetryAfterMs } from '../../platform/http/backend-policy.ts'
import type { OpenAICodexBackendRequests } from '../../platform/http/backend-request.ts'
import { createOpenAICodexProxiedFetch } from '../../platform/http/proxy-transport.ts'
import { buildCodexSseHeaders } from '../provider/wire/headers.ts'
import { buildCodexWirePayload, type CodexImageBudget } from '../provider/wire/request.ts'
import type { CodexModelSpec, CodexRequestCredentials, CodexWireHooks } from '../provider/wire/types.ts'
import {
  OPENAI_CODEX_NATIVE_COMPACTION_URL,
  retainedNativeCompactionInput,
  type NativeCompactionScope,
} from './checkpoint.ts'
import { parseCompactResponse, type CompactResponse } from './sse-parser.ts'

const MAX_NATIVE_COMPACTION_RETRIES = 2

export interface NativeCompactionRequestOptions {
  readonly model: CodexModelSpec
  readonly request: GenerateOptions
  readonly credentials: CodexRequestCredentials
  readonly scope: NativeCompactionScope
  readonly reasoningEffort?: OpenAICodexReasoningEffort
  readonly speedMode?: OpenAICodexSpeedMode
  readonly attachments?: AttachmentStore
  readonly resolveImageAccess?: ImageAttachmentAccessResolver
  readonly imageBudget?: CodexImageBudget
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly maxRetries?: number
  readonly fetchImpl?: typeof globalThis.fetch
  readonly backendRequests?: OpenAICodexBackendRequests
  readonly hooks?: CodexWireHooks
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
  if (timeoutMs === undefined || timeoutMs <= 0) return signal
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

function retryDelayMs(response: Response, attempt: number): number {
  const retry = readRetryAfterMs(response.headers)
  return retry !== undefined && Number.isFinite(retry) ? retry : Math.min(4_000, 500 * 2 ** attempt)
}

function retryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504
}

async function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (signal === undefined) {
      const timer = setTimeout(resolve, delay)
      if (typeof timer.unref === 'function') timer.unref()
      return
    }
    if (signal.aborted) { reject(signal.reason); return }
    const onAbort = (): void => { clearTimeout(timeout); reject(signal.reason) }
    const timeout = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, delay)
    if (typeof timeout.unref === 'function') timeout.unref()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Issue a native Responses V2 compaction call with `compaction_trigger` and bounded retries. */
export async function requestNativeCompaction(options: NativeCompactionRequestOptions): Promise<CompactResponse> {
  const { model, request, credentials, scope } = options
  if (request.messages.length === 0) {
    throw new Error('OpenAI Codex native compaction request has no summarization instruction to remove')
  }
  const strippedRequest: GenerateOptions = {
    ...request,
    messages: request.messages.slice(0, -1),
  }
  let payload = await buildCodexWirePayload({
    model,
    request: strippedRequest,
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
    ...(options.speedMode === undefined ? {} : { speedMode: options.speedMode }),
    compactionScope: scope,
    ...(options.attachments === undefined ? {} : { attachments: options.attachments }),
    ...(options.resolveImageAccess === undefined ? {} : { resolveImageAccess: options.resolveImageAccess }),
    ...(options.imageBudget === undefined ? {} : { imageBudget: options.imageBudget }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const retained = retainedNativeCompactionInput(payload.input)
  payload = {
    ...payload,
    input: [...payload.input, { type: 'compaction_trigger' }],
  }
  if (options.hooks?.onPayload !== undefined) {
    const replaced = await options.hooks.onPayload(payload, model)
    if (replaced !== undefined) payload = replaced
  }

  const headers = buildCodexSseHeaders({
    accountId: credentials.accountId,
    access: credentials.access,
    ...(request.sessionId === undefined ? {} : { sessionId: String(request.sessionId) }),
    modelId: model.id,
  })
  const baseFetch = options.fetchImpl ?? createOpenAICodexProxiedFetch()
  const fetchFn = options.backendRequests === undefined
    ? baseFetch
    : options.backendRequests.wrapFetch({ lane: 'model', responseFormat: 'sse', identity: 'plugin', fetch: baseFetch })

  const maxRetries = Math.min(MAX_NATIVE_COMPACTION_RETRIES, Math.max(0, options.maxRetries ?? MAX_NATIVE_COMPACTION_RETRIES))
  let lastError: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let response: Response
    try {
      const signal = requestSignal(options.signal, options.timeoutMs)
      const preparedHeaders = prepareOpenAICodexBackendHeaders(headers, 'plugin').headers
      response = await fetchFn(OPENAI_CODEX_NATIVE_COMPACTION_URL, {
        method: 'POST',
        headers: preparedHeaders,
        redirect: 'error',
        body: JSON.stringify(payload),
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error: unknown) {
      if (options.signal?.aborted === true || attempt === maxRetries) throw error
      lastError = error
      await waitForRetry(Math.min(4_000, 500 * 2 ** attempt), options.signal)
      continue
    }
    if (response.ok) return parseCompactResponse(response, retained)
    const error = new Error(`OpenAI Codex native compaction request failed with HTTP ${String(response.status)}`)
    await response.body?.cancel()
    if (!retryableStatus(response.status) || attempt === maxRetries) throw error
    lastError = error
    await waitForRetry(retryDelayMs(response, attempt), options.signal)
  }
  throw lastError instanceof Error ? lastError : new Error('OpenAI Codex native compaction request failed')
}
