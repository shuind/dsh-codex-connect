/** Core types for the native OpenAI Codex Responses V2 wire client. */

import type { BuiltinLlmFailureCode, ModelModality, ProviderRequestId } from '@deepseek-ai/dsh-llm'
import type { OpenAICodexReasoningEffort } from '../../../shared/models.ts'

/** Transport preference for Codex Responses calls. */
export type CodexTransportMode = 'auto' | 'websocket' | 'sse'

/** Model capability metadata owned natively by Codex Connect. */
export interface CodexModelCompat {
  readonly supportsStrictMode?: boolean
  readonly supportsOpenAIGrammarTools?: boolean
  readonly supportsAdditionalTools?: boolean
  readonly supportsToolSearch?: boolean
  readonly supportsMidConvoSystemMessages?: boolean
  readonly supportsMidConvoEffort?: boolean
  readonly supportsMaxOutputTokens?: boolean
  readonly supportsAudioInput?: boolean
}

/** One model entry in the native Codex catalog. */
export interface CodexModelSpec {
  readonly id: string
  readonly name: string
  readonly provider: string
  readonly baseUrl: string
  readonly reasoning: boolean
  readonly input: readonly ModelModality[]
  readonly contextWindow: number
  readonly maxTokens: number
  readonly thinkingLevelMap?: Readonly<Partial<Record<OpenAICodexReasoningEffort, string | null>>>
  readonly compat?: CodexModelCompat
}

/** Normalized Responses V2 request body sent over WebSocket or HTTP SSE. */
export interface CodexWirePayload {
  model: string
  store: false
  stream: true
  input: unknown[]
  text: { verbosity: 'low' | 'medium' | 'high' }
  include: string[]
  tool_choice: string | Record<string, unknown>
  parallel_tool_calls: boolean
  prompt_cache_key?: string
  tools?: unknown[]
  reasoning?: { effort: string; summary?: 'auto' | 'concise' | 'detailed' }
  service_tier?: string
  max_output_tokens?: number
  temperature?: number
  previous_response_id?: string
  [key: string]: unknown
}

/** Resolved OAuth bearer token and account identity for one request. */
export interface CodexRequestCredentials {
  readonly access: string
  readonly accountId: string
  readonly accountKey?: string
}

/** Optional payload/response observer hooks used by diagnostics and tests. */
export interface CodexWireHooks {
  readonly onPayload?: (payload: CodexWirePayload, model: CodexModelSpec) => CodexWirePayload | undefined | void | Promise<CodexWirePayload | undefined | void>
  readonly onResponse?: (meta: { status: number; headers: Record<string, string>; transport: 'websocket' | 'sse' }, model: CodexModelSpec) => void | Promise<void>
  readonly onProviderStreamEvent?: (event: Record<string, unknown>, model: CodexModelSpec) => void | Promise<void>
}

/** Minimal WebSocket interface compatible with Node 24 Undici WebSocket and mock test sockets. */
export interface CodexWebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void
}

/** Factory signature for opening one authenticated Codex WebSocket. */
export type CodexWebSocketFactory = (
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
) => Promise<CodexWebSocketLike> | CodexWebSocketLike

/** Per-session WebSocket transport counters for telemetry and tests. */
export interface CodexWebSocketStats {
  requests: number
  connectionsCreated: number
  connectionsReused: number
  deltaRequests: number
  fullContextRequests: number
  websocketFailures: number
  sseFallbacks: number
  lastPreviousResponseId?: string
  lastInputItems: number
  lastDeltaInputItems?: number
  lastError?: string
}

/** Options accepted by {@link CodexWireError}. */
export interface CodexWireErrorOptions extends ErrorOptions {
  readonly code: BuiltinLlmFailureCode
  readonly providerCode?: string
  readonly status?: number
  readonly retryAfterMs?: number
  readonly requestId?: ProviderRequestId
  readonly retryable?: boolean
  readonly transportFailure?: boolean
  readonly resetContinuation?: boolean
  readonly rotateConnection?: boolean
}

/** Structured wire/protocol failure mapped directly to DSH {@link BuiltinLlmFailureCode}. */
export class CodexWireError extends Error {
  readonly code: BuiltinLlmFailureCode
  readonly providerCode?: string
  readonly status?: number
  readonly retryAfterMs?: number
  readonly requestId?: ProviderRequestId
  readonly retryable: boolean
  readonly transportFailure: boolean
  readonly resetContinuation: boolean
  readonly rotateConnection: boolean

  constructor(message: string, options: CodexWireErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'CodexWireError'
    this.code = options.code
    if (options.providerCode !== undefined) this.providerCode = options.providerCode
    if (options.status !== undefined) this.status = options.status
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs
    if (options.requestId !== undefined) this.requestId = options.requestId
    this.retryable = options.retryable ?? false
    this.transportFailure = options.transportFailure ?? false
    this.resetContinuation = options.resetContinuation ?? false
    this.rotateConnection = options.rotateConnection ?? false
  }
}

/** Narrow unknown JSON value to a plain object record. */
export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
