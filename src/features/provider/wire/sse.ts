/** HTTP SSE transport with zstd request compression and bounded frame parsing for Codex Responses. */

import { zstdCompressSync } from 'node:zlib'
import type { OpenAICodexBackendRequests } from '../../../platform/http/backend-request.ts'
import { createOpenAICodexProxiedFetch } from '../../../platform/http/proxy-transport.ts'
import { buildCodexSseHeaders, headersToRecord, parseCodexHttpError, resolveCodexHttpUrl } from './headers.ts'
import { CodexWireError, isJsonRecord, type CodexModelSpec, type CodexRequestCredentials, type CodexWireHooks, type CodexWirePayload } from './types.ts'

const MIN_ZSTD_BYTES = 1024
const MAX_SSE_EVENT_BYTES = 16 * 1024 * 1024

export interface CodexSseStreamOptions {
  readonly model: CodexModelSpec
  readonly payload: CodexWirePayload
  readonly credentials: CodexRequestCredentials
  readonly sessionId?: string
  readonly wireSessionId?: string
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof globalThis.fetch
  readonly backendRequests?: OpenAICodexBackendRequests
  readonly hooks?: CodexWireHooks
  readonly onDiagnosticMeta?: (meta: { clientRequestId: string; httpStatus?: number; httpRequestId?: string; retryAfterMs?: number }) => void
}

function maybeCompressJson(json: string): { body: string | Uint8Array; compressed: boolean } {
  if (Buffer.byteLength(json, 'utf8') < MIN_ZSTD_BYTES) {
    return { body: json, compressed: false }
  }
  try {
    const raw = Buffer.from(json, 'utf8')
    const compressed = zstdCompressSync(raw)
    if (compressed.byteLength < raw.byteLength) {
      return { body: new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength), compressed: true }
    }
  } catch {
    // Fall back to uncompressed JSON when zstd is unavailable.
  }
  return { body: json, compressed: false }
}

/** Parse an HTTP `text/event-stream` response body into decoded JSON event objects. */
export async function* parseCodexSseEvents(
  response: Response,
  signal?: AbortSignal,
): AsyncGenerator<Record<string, unknown>> {
  if (response.body === null) {
    throw new CodexWireError('OpenAI Codex SSE response had no body', {
      code: 'STREAM_CLOSED',
      retryable: true,
      transportFailure: true,
    })
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let eventBytes = 0

  const decodeFrame = (rawFrame: string): Record<string, unknown> | undefined => {
    const dataLines: string[] = []
    for (const line of rawFrame.split(/\r?\n/u)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /u, ''))
      }
    }
    if (dataLines.length === 0) return undefined
    const data = dataLines.join('\n').trim()
    if (data.length === 0 || data === '[DONE]') return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch (error: unknown) {
      throw new CodexWireError('OpenAI Codex SSE stream delivered invalid JSON', {
        code: 'MALFORMED_RESPONSE',
        cause: error,
      })
    }
    return isJsonRecord(parsed) ? parsed : undefined
  }

  try {
    while (true) {
      if (signal?.aborted) {
        throw new CodexWireError('OpenAI Codex SSE request aborted', { code: 'ABORTED', cause: signal.reason })
      }
      const { done, value } = await reader.read()
      if (value !== undefined) {
        eventBytes += value.byteLength
        if (eventBytes > MAX_SSE_EVENT_BYTES) {
          throw new CodexWireError('OpenAI Codex SSE event exceeded maximum buffered size', { code: 'MALFORMED_RESPONSE' })
        }
        buffer += decoder.decode(value, { stream: !done })
      } else if (done) {
        buffer += decoder.decode()
      }
      while (true) {
        const separator = /\r?\n\r?\n/u.exec(buffer)
        if (separator === null) break
        const frame = buffer.slice(0, separator.index)
        buffer = buffer.slice(separator.index + separator[0].length)
        eventBytes = Buffer.byteLength(buffer, 'utf8')
        const event = decodeFrame(frame)
        if (event !== undefined) yield event
      }
      if (done) break
    }
    if (buffer.trim().length > 0) {
      const trailing = decodeFrame(buffer)
      if (trailing !== undefined) yield trailing
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    try { reader.releaseLock() } catch { /* already released */ }
  }
}

/** Issue one HTTP SSE request to Codex Responses V2 and yield its decoded events. */
export async function* streamCodexSseEvents(options: CodexSseStreamOptions): AsyncGenerator<Record<string, unknown>> {
  const url = resolveCodexHttpUrl(options.model.baseUrl)
  const headers = buildCodexSseHeaders({
    accountId: options.credentials.accountId,
    access: options.credentials.access,
    ...(options.sessionId === undefined ? {} : {
      sessionId: options.wireSessionId ?? options.sessionId, clientRequestId: options.sessionId,
    }),
    modelId: options.model.id,
    ...(options.extraHeaders === undefined ? {} : { extraHeaders: options.extraHeaders }),
  })
  const json = JSON.stringify(options.payload)
  const { body, compressed } = maybeCompressJson(json)
  if (compressed) headers.set('content-encoding', 'zstd')

  const baseFetch = options.fetchImpl ?? createOpenAICodexProxiedFetch()
  const fetchFn = options.backendRequests === undefined
    ? baseFetch
    : options.backendRequests.wrapFetch({
      lane: 'model',
      responseFormat: 'sse',
      identity: 'preserve',
      fetch: baseFetch,
      onAttempt(meta) { options.onDiagnosticMeta?.({ clientRequestId: meta.clientRequestId }) },
      onResponse(meta) { options.onDiagnosticMeta?.(meta) },
    })

  let response: Response
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers,
      body: body as BodyInit,
      redirect: 'error',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch (error: unknown) {
    if (options.signal?.aborted) {
      throw new CodexWireError('OpenAI Codex SSE request aborted', { code: 'ABORTED', cause: error })
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new CodexWireError(`OpenAI Codex SSE transport failed: ${detail}`, {
      code: 'TRANSPORT',
      retryable: true,
      transportFailure: true,
      cause: error,
    })
  }

  await options.hooks?.onResponse?.({
    status: response.status,
    headers: headersToRecord(response.headers),
    transport: 'sse',
  }, options.model)

  if (!response.ok) {
    throw await parseCodexHttpError(response)
  }

  yield* parseCodexSseEvents(response, options.signal)
}
