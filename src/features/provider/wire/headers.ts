/** Codex Responses endpoint URLs, headers, JWT account extraction, and failure classification. */

import { randomUUID } from 'node:crypto'
import {
  attributionHeaders,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  isContextWindowExceededError,
  isQuotaExceededError,
  ProviderRequestId,
  QUOTA_EXCEEDED_CODE,
  type BuiltinLlmFailureCode,
} from '@deepseek-ai/dsh-llm'
import {
  OPENAI_CODEX_PLUGIN_ORIGINATOR,
  readRetryAfterMs,
  safeOpenAICodexRequestId,
} from '../../../platform/http/backend-policy.ts'
import { openOpenAICodexWebSocket } from '../../../platform/http/proxy-transport.ts'
import { CodexWireError, isJsonRecord } from './types.ts'

export const DEFAULT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api'
export const OPENAI_BETA_RESPONSES_WEBSOCKETS = 'responses_websockets=2026-02-06'
export const WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE = 'websocket_connection_limit_reached'
export const PREVIOUS_RESPONSE_NOT_FOUND_CODE = 'previous_response_not_found'
const JWT_AUTH_CLAIM = 'https://api.openai.com/auth'

/** Normalize a Codex base URL to the `/codex/responses` HTTP endpoint. */
export function resolveCodexHttpUrl(baseUrl?: string): string {
  const raw = baseUrl !== undefined && baseUrl.trim().length > 0 ? baseUrl.trim() : DEFAULT_CODEX_BASE_URL
  const normalized = raw.replace(/\/+$/u, '')
  if (normalized.endsWith('/codex/responses')) return normalized
  if (normalized.endsWith('/codex')) return `${normalized}/responses`
  return `${normalized}/codex/responses`
}

/** Normalize a Codex base URL to the `/codex/responses` WebSocket endpoint. */
export function resolveCodexWebSocketUrl(baseUrl?: string): string {
  const url = new URL(resolveCodexHttpUrl(baseUrl))
  if (url.protocol === 'https:') url.protocol = 'wss:'
  else if (url.protocol === 'http:') url.protocol = 'ws:'
  return url.toString()
}

/** Extract `chatgpt_account_id` from a ChatGPT OAuth JWT without leaking token material. */
export function extractOpenAICodexAccountId(access: string): string {
  try {
    const parts = access.split('.')
    if (parts.length !== 3 || parts[1] === undefined) throw new Error('invalid JWT')
    const decoded: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (!isJsonRecord(decoded)) throw new Error('invalid JWT payload')
    const auth = decoded[JWT_AUTH_CLAIM]
    if (!isJsonRecord(auth)) throw new Error('missing auth claim')
    const accountId = auth['chatgpt_account_id']
    if (typeof accountId !== 'string' || accountId.length === 0) throw new Error('missing account id')
    return accountId
  } catch (error: unknown) {
    throw new CodexWireError('OpenAI Codex credential does not contain a usable account id', {
      code: 'INVALID_CREDENTIAL',
      cause: error,
    })
  }
}

function buildBaseHeaders(
  accountId: string,
  access: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(extraHeaders ?? {})) headers.set(key, value)
  for (const [key, value] of Object.entries(attributionHeaders())) headers.set(key, value)
  headers.set('originator', OPENAI_CODEX_PLUGIN_ORIGINATOR)
  headers.set('authorization', `Bearer ${access}`)
  headers.set('chatgpt-account-id', accountId)
  return headers
}

/** Build authenticated HTTP SSE request headers for Codex Responses V2. */
export function buildCodexSseHeaders(options: {
  accountId: string
  access: string
  sessionId?: string
  clientRequestId?: string
  modelId?: string
  extraHeaders?: Readonly<Record<string, string>>
}): Headers {
  const headers = buildBaseHeaders(options.accountId, options.access, options.extraHeaders)
  headers.set('openai-beta', 'responses=experimental')
  headers.set('accept', 'text/event-stream')
  headers.set('content-type', 'application/json')
  const correlationId = options.sessionId ?? options.clientRequestId ?? randomUUID()
  headers.set('x-client-request-id', options.clientRequestId ?? correlationId)
  if (options.sessionId !== undefined) {
    headers.set('session-id', options.sessionId)
    headers.set('thread-id', options.sessionId)
  }
  if (options.modelId !== undefined) {
    headers.set('x-codex-routing-hint', `model=${options.modelId}`)
  }
  return headers
}

/** Build authenticated WebSocket handshake headers matching Codex Responses V2. */
export function buildCodexWebSocketHeaders(options: {
  accountId: string
  access: string
  sessionId?: string
  clientRequestId?: string
  modelId?: string
  extraHeaders?: Readonly<Record<string, string>>
}): Record<string, string> {
  const headers = buildBaseHeaders(options.accountId, options.access, options.extraHeaders)
  headers.delete('accept')
  headers.delete('content-type')
  headers.set('openai-beta', OPENAI_BETA_RESPONSES_WEBSOCKETS)
  const correlationId = options.sessionId ?? options.clientRequestId ?? randomUUID()
  headers.set('session-id', correlationId)
  headers.set('thread-id', correlationId)
  headers.set('x-client-request-id', options.clientRequestId ?? correlationId)
  if (options.modelId !== undefined) {
    headers.set('x-codex-routing-hint', `model=${options.modelId}`)
  }
  const record: Record<string, string> = {}
  headers.forEach((value, key) => { record[key] = value })
  return record
}

/** Convert a Headers instance to a plain lowercase record. */
export function headersToRecord(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {}
  headers.forEach((value, key) => { result[key] = value })
  return result
}

function brandedRequestId(value: unknown): ProviderRequestId | undefined {
  const safe = safeOpenAICodexRequestId(value)
  return safe === undefined ? undefined : ProviderRequestId(safe)
}

function formatUsageLimitMessage(err: Record<string, unknown>, fallback: string): string {
  const plan = typeof err['plan_type'] === 'string' && err['plan_type'].length > 0
    ? ` (${err['plan_type'].toLowerCase()} plan)`
    : ''
  const resetsAt = err['resets_at']
  const mins = typeof resetsAt === 'number' && Number.isFinite(resetsAt)
    ? Math.max(0, Math.round((resetsAt * 1000 - Date.now()) / 60_000))
    : undefined
  const when = mins === undefined ? '' : ` Try again in ~${String(mins)} min.`
  return `You have hit your ChatGPT usage limit${plan}.${when}`.trim() || fallback
}

/** Classify a Codex provider error (HTTP or in-stream WS/SSE) into a structured {@link CodexWireError}. */
export function classifyCodexError(input: {
  message: string
  status?: number
  providerCode?: string
  providerType?: string
  retryAfterMs?: number
  requestId?: string
  rawError?: Record<string, unknown>
  cause?: unknown
}): CodexWireError {
  const codeLower = (input.providerCode ?? '').toLowerCase()
  const typeLower = (input.providerType ?? '').toLowerCase()
  const combined = `${input.providerCode ?? ''} ${input.providerType ?? ''} ${input.message}`
  const status = input.status
  const requestId = brandedRequestId(input.requestId)
  const retryAfterMs = input.retryAfterMs !== undefined && Number.isFinite(input.retryAfterMs) && input.retryAfterMs > 0
    ? input.retryAfterMs
    : undefined

  if (codeLower === WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE) {
    return new CodexWireError(input.message || 'Responses WebSocket connection limit reached', {
      code: 'TRANSPORT',
      providerCode: WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE,
      ...(status === undefined ? {} : { status }),
      ...(requestId === undefined ? {} : { requestId }),
      retryable: true,
      transportFailure: true,
      rotateConnection: true,
      cause: input.cause,
    })
  }
  if (codeLower === PREVIOUS_RESPONSE_NOT_FOUND_CODE || /previous[_ ]response[_ ]not[_ ]found/iu.test(combined)) {
    return new CodexWireError(input.message || 'Previous response was not found', {
      code: 'TRANSPORT',
      providerCode: PREVIOUS_RESPONSE_NOT_FOUND_CODE,
      ...(status === undefined ? {} : { status }),
      ...(requestId === undefined ? {} : { requestId }),
      retryable: true,
      resetContinuation: true,
      cause: input.cause,
    })
  }
  if (status === 401 || status === 403 || codeLower === 'invalid_api_key' || codeLower === 'authentication_error') {
    return new CodexWireError(input.message, {
      code: 'AUTH',
      ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
      ...(status === undefined ? {} : { status }),
      ...(requestId === undefined ? {} : { requestId }),
      cause: input.cause,
    })
  }
  if (isContextWindowExceededError(combined) || codeLower === 'context_length_exceeded') {
    return new CodexWireError(input.message, {
      code: CONTEXT_WINDOW_EXCEEDED_CODE,
      ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
      ...(status === undefined ? {} : { status }),
      ...(requestId === undefined ? {} : { requestId }),
      cause: input.cause,
    })
  }
  if (/usage_limit_reached|usage_not_included/iu.test(codeLower) || isQuotaExceededError(combined)) {
    const friendly = input.rawError !== undefined ? formatUsageLimitMessage(input.rawError, input.message) : input.message
    return new CodexWireError(friendly, {
      code: QUOTA_EXCEEDED_CODE,
      ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
      ...(status === undefined ? {} : { status }),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(requestId === undefined ? {} : { requestId }),
      cause: input.cause,
    })
  }
  if (status === 429 || codeLower === 'rate_limit_exceeded' || /rate.?limit/iu.test(combined)) {
    return new CodexWireError(input.message, {
      code: 'RATE_LIMIT',
      ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
      ...(status === undefined ? {} : { status }),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(requestId === undefined ? {} : { requestId }),
      retryable: true,
      cause: input.cause,
    })
  }
  if (codeLower === 'content_filter' || /content[_ ]filter|content[_ ]policy/iu.test(combined)) {
    return new CodexWireError(input.message, {
      code: 'CONTENT_REFUSED',
      ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
      ...(status === undefined ? {} : { status }),
      ...(requestId === undefined ? {} : { requestId }),
      cause: input.cause,
    })
  }
  if (
    (status !== undefined && status >= 500 && status <= 599)
    || /server_overloaded|overloaded|server_error|internal_error|service_unavailable|bad_gateway/iu.test(combined)
    || typeLower === 'server_error'
  ) {
    return new CodexWireError(input.message, {
      code: 'SERVER',
      ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
      ...(status === undefined ? {} : { status }),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(requestId === undefined ? {} : { requestId }),
      retryable: true,
      cause: input.cause,
    })
  }
  if (status === 400 || status === 413 || status === 422 || typeLower === 'invalid_request_error') {
    return new CodexWireError(input.message, {
      code: 'INVALID_REQUEST',
      ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
      ...(status === undefined ? {} : { status }),
      ...(requestId === undefined ? {} : { requestId }),
      cause: input.cause,
    })
  }
  if (/\btime(?:d)?\s*out\b|timeout/iu.test(input.message)) {
    return new CodexWireError(input.message, {
      code: 'TIMEOUT',
      ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
      ...(requestId === undefined ? {} : { requestId }),
      retryable: true,
      transportFailure: true,
      cause: input.cause,
    })
  }
  const code: BuiltinLlmFailureCode = status !== undefined && status >= 400 && status <= 599
    ? `HTTP_${status}`
    : 'SERVER'
  return new CodexWireError(input.message, {
    code,
    ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
    ...(status === undefined ? {} : { status }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(requestId === undefined ? {} : { requestId }),
    retryable: status === undefined,
    cause: input.cause,
  })
}

/** Parse a non-2xx HTTP response from Codex Responses into a {@link CodexWireError}. */
export async function parseCodexHttpError(response: Response): Promise<CodexWireError> {
  const raw = await response.text().catch(() => '')
  const retryAfterMs = readRetryAfterMs(response.headers)
  const requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? undefined
  let message = raw.trim() || response.statusText || `OpenAI Codex request failed with HTTP ${String(response.status)}`
  let providerCode: string | undefined
  let providerType: string | undefined
  let rawError: Record<string, unknown> | undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isJsonRecord(parsed)) {
      const err = isJsonRecord(parsed['error']) ? parsed['error'] : parsed
      rawError = err
      if (typeof err['message'] === 'string' && err['message'].length > 0) message = err['message']
      if (typeof err['code'] === 'string' && err['code'].length > 0) providerCode = err['code']
      if (typeof err['type'] === 'string' && err['type'].length > 0) providerType = err['type']
    }
  } catch {
    // Keep raw text summary.
  }
  return classifyCodexError({
    message,
    status: response.status,
    ...(providerCode === undefined ? {} : { providerCode }),
    ...(providerType === undefined ? {} : { providerType }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(rawError === undefined ? {} : { rawError }),
  })
}

/** Parse an in-band `error` or `response.failed` event from SSE or WebSocket. */
export function parseCodexStreamErrorEvent(event: Record<string, unknown>): CodexWireError {
  const response = isJsonRecord(event['response']) ? event['response'] : undefined
  const nested = isJsonRecord(event['error'])
    ? event['error']
    : response !== undefined && isJsonRecord(response['error'])
      ? response['error']
      : undefined
  const rawStatus = event['status'] ?? event['status_code']
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
    ? rawStatus
    : undefined
  const providerCode = (typeof nested?.['code'] === 'string' ? nested['code'] : undefined)
    ?? (typeof event['code'] === 'string' ? event['code'] : undefined)
  const providerType = typeof nested?.['type'] === 'string' ? nested['type'] : undefined
  const message = (typeof nested?.['message'] === 'string' && nested['message'].length > 0 ? nested['message'] : undefined)
    ?? (typeof event['message'] === 'string' && event['message'].length > 0 ? event['message'] : undefined)
    ?? (providerCode !== undefined ? `Codex error: ${providerCode}` : 'Codex stream reported an error')
  const requestId = (typeof nested?.['request_id'] === 'string' ? nested['request_id'] : undefined)
    ?? (typeof event['request_id'] === 'string' ? event['request_id'] : undefined)
  const headerSource = isJsonRecord(nested?.['headers']) ? nested['headers']
    : isJsonRecord(event['headers']) ? event['headers'] : undefined
  let retryAfterMs: number | undefined
  if (headerSource !== undefined) {
    const hdrs = new Headers()
    for (const [k, v] of Object.entries(headerSource)) {
      if (typeof v === 'string' || typeof v === 'number') hdrs.set(k, String(v))
    }
    retryAfterMs = readRetryAfterMs(hdrs)
  }
  return classifyCodexError({
    message: message.startsWith('Codex error:') ? message : `Codex error: ${message}`,
    ...(status === undefined ? {} : { status }),
    ...(providerCode === undefined ? {} : { providerCode }),
    ...(providerType === undefined ? {} : { providerType }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(nested === undefined ? {} : { rawError: nested }),
  })
}

const WS_CLOSE_MESSAGE_TOO_BIG = 1009

/** Decode text, ArrayBuffer, typed array, or Blob payloads from a WebSocket message event. */
export async function decodeWsMessageData(data: unknown): Promise<string | undefined> {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
  }
  if (typeof data === 'object' && data !== null && 'arrayBuffer' in data && typeof (data as Blob).arrayBuffer === 'function') {
    return new TextDecoder().decode(new Uint8Array(await (data as Blob).arrayBuffer()))
  }
  return undefined
}

/** Extract a safe detail message from a WebSocket error event. */
export function extractWsErrorDetail(event: unknown, fallback: string): string {
  if (typeof event === 'object' && event !== null) {
    const rec = event as Record<string, unknown>
    if (typeof rec['message'] === 'string' && rec['message'].length > 0) return rec['message']
    if (rec['error'] instanceof Error && rec['error'].message.length > 0) return rec['error'].message
  }
  return fallback
}

/** Convert a WebSocket close event into a structured transport {@link CodexWireError}. */
export function formatWsCloseError(event: unknown, fallbackReason: string): CodexWireError {
  const rec = typeof event === 'object' && event !== null ? event as Record<string, unknown> : {}
  const code = typeof rec['code'] === 'number' ? rec['code'] : undefined
  const reason = typeof rec['reason'] === 'string' && rec['reason'].length > 0
    ? rec['reason']
    : code === WS_CLOSE_MESSAGE_TOO_BIG
      ? 'message too big'
      : fallbackReason
  return new CodexWireError(`WebSocket closed${code === undefined ? '' : ` ${String(code)}`}: ${reason}`, {
    code: 'TRANSPORT',
    retryable: true,
    transportFailure: true,
  })
}

/** Open one native global WebSocket with custom handshake headers (Node 24 Undici), honoring env/OS proxies. */
export function defaultCodexWebSocketFactory(
  url: string,
  headers: Record<string, string>,
): Promise<import('./types.ts').CodexWebSocketLike> {
  const Ctor = globalThis.WebSocket as unknown as (new (target: string, init?: { headers?: Record<string, string> }) => import('./types.ts').CodexWebSocketLike) | undefined
  if (typeof Ctor !== 'function') {
    return Promise.reject(new CodexWireError('WebSocket transport is unavailable in this runtime', {
      code: 'TRANSPORT',
      retryable: true,
      transportFailure: true,
    }))
  }
  return openOpenAICodexWebSocket(() => new Ctor(url, { headers }))
}

function stripInputAndBudget(body: import('./types.ts').CodexWirePayload): Record<string, unknown> {
  const { input: _input, previous_response_id: _prev, max_output_tokens: _max, ...rest } = body
  return rest
}

// Unlike structural JSON equality, keep wire key order significant (notably for
// in-history tool schemas). Avoid serializing the entire prefix, including images.
function sameWireValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
      if (!sameWireValue(left[i], right[i])) return false
    }
    return true
  }
  if (!isJsonRecord(left) || !isJsonRecord(right)) return false
  if (typeof left['toJSON'] === 'function' || typeof right['toJSON'] === 'function') return false
  const keys = Object.keys(left)
  const otherKeys = Object.keys(right)
  return keys.length === otherKeys.length
    && keys.every((key, index) => key === otherKeys[index] && sameWireValue(left[key], right[key]))
}

/** Compute the incremental delta input array when a turn strictly appends to the prior response. */
export function computeCodexDeltaInput(
  fullBody: import('./types.ts').CodexWirePayload,
  lastRequestBody: import('./types.ts').CodexWirePayload,
  lastResponseItems: readonly unknown[],
): unknown[] | undefined {
  const previous = lastRequestBody.input
  const prefixLength = previous.length + lastResponseItems.length
  if (fullBody.input.length < prefixLength) return undefined
  if (!sameWireValue(stripInputAndBudget(fullBody), stripInputAndBudget(lastRequestBody))) return undefined
  for (let i = 0; i < prefixLength; i += 1) {
    const expected = i < previous.length ? previous[i] : lastResponseItems[i - previous.length]
    if (!sameWireValue(fullBody.input[i], expected)) return undefined
  }
  return fullBody.input.slice(prefixLength)
}
