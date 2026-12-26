/** Native OpenAI Codex LlmAdapter with persistent WebSocket pooling and automatic SSE fallback. */

import type { AttachmentStore, ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  resolveRetryPolicy,
  type ContentBlock,
  type GenerateOptions,
  type LlmImageRequestPricing,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type RetryPolicyConfig,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import { OpenAICodexRequestAuthError } from '../../shared/auth.ts'
import { imageSelectionHandleText } from '../../shared/images/contract.ts'
import {
  isValidOpenAICodexContextBudget,
  openAICodexContextLimit,
  type OpenAICodexModelCatalogEntry,
  type OpenAICodexReasoningEffort,
} from '../../shared/models.ts'
import { readOpenAICodexRequestAuth } from '../../platform/auth/oauth-client.ts'
import { OPENAI_CODEX_PROVIDER, type OpenAICodexCredentialStore } from '../../platform/auth/store.ts'
import type { OpenAICodexBackendRequests } from '../../platform/http/backend-request.ts'
import {
  getNativeCompactionScope,
  streamNativeCompactionWithFallback,
  streamWithNativeCompactionScope,
} from '../compaction/index.ts'
import { createOpenAICodexImageRequestPricing } from '../images/inputs/pricing.ts'
import {
  codexBaselineModels,
  OPENAI_CODEX_TRANSPORT,
} from './model-catalog.ts'
import { recordCodexDiagnostic, streamWithCodexRequestDiagnostics } from './request-diagnostics.ts'
import type { FastModeRegistry } from './speed/fast-mode.ts'
import { streamCodexResponses } from './wire/client.ts'
import {
  buildCodexWirePayload,
  codexRequestImageTarget,
  resolveCodexReasoningEffort,
  supportedCodexEfforts,
  type CodexImageBudget,
} from './wire/request.ts'
import type {
  CodexModelSpec,
  CodexTransportMode,
  CodexWebSocketFactory,
  CodexWebSocketStats,
  CodexWireHooks,
} from './wire/types.ts'
import { CodexWebSocketPool } from './wire/websocket.ts'

export {
  codexBaselineModels,
  OPENAI_CODEX_ASTRA_MODEL_ID,
  OPENAI_CODEX_TRANSPORT,
  openAICodexModelCatalog,
  withOpenAICodexModels,
} from './model-catalog.ts'

export const OPENAI_CODEX_STREAM_IDLE_TIMEOUT_MS = 300_000
export const OPENAI_CODEX_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024
export const OPENAI_CODEX_MAX_REQUEST_IMAGES = 50
export const OPENAI_CODEX_IMAGE_OFFLOAD_COUNT_QUANTUM = 10
export const OPENAI_CODEX_REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048
export const OPENAI_CODEX_REQUEST_IMAGE_MAX_BYTES = 1024 * 1024

const PROVIDER_METADATA = Object.freeze({
  displayName: 'OpenAI Codex',
})

const CODEX_IMAGE_BUDGET: CodexImageBudget = Object.freeze({
  maxPixels: OPENAI_CODEX_REQUEST_IMAGE_PIXEL_BUDGET,
  maxBytes: OPENAI_CODEX_REQUEST_IMAGE_MAX_BYTES,
  maxRequestImageBytes: OPENAI_CODEX_MAX_REQUEST_IMAGE_BYTES,
  maxRequestImages: OPENAI_CODEX_MAX_REQUEST_IMAGES,
  imageOffloadCountQuantum: OPENAI_CODEX_IMAGE_OFFLOAD_COUNT_QUANTUM,
})

export interface OpenAICodexAdapterOptions {
  forkParent?: (id: SessionId) => SessionId | undefined
  fastMode?: FastModeRegistry | undefined
  visibleModelIds?: (() => readonly string[] | undefined) | undefined
  contextWindowOverrides?: (() => Readonly<Record<string, number>> | undefined) | undefined
  nativeCompactionEnabled?: (() => boolean) | undefined
  backendRequests?: OpenAICodexBackendRequests | undefined
  imageEditingEnabled?: (() => boolean) | undefined
  retryPolicyConfig?: RetryPolicyConfig | undefined
  resolveReasoningEffort?: (() => OpenAICodexReasoningEffort | undefined) | undefined
  resolveTransport?: (() => CodexTransportMode | undefined) | undefined
  streamIdleTimeoutMs?: number | undefined
  wsIdleTtlMs?: number | undefined
  wsMaxAgeMs?: number | undefined
  wsConnectTimeoutMs?: number | undefined
  maxPreOutputRetries?: number | undefined
  retryBaseDelayMs?: number | undefined
  fetchImpl?: typeof globalThis.fetch | undefined
  websocketFactory?: CodexWebSocketFactory | undefined
  hooks?: CodexWireHooks | undefined
}

interface AdapterSnapshot {
  readonly models: readonly CodexModelSpec[]
  readonly modelsById: ReadonlyMap<string, CodexModelSpec>
  readonly reasoningEffort: OpenAICodexReasoningEffort | undefined
  readonly transport: CodexTransportMode
  readonly retryPolicy: ResolvedRetryPolicy
}

/** Replace the advertised context window for configured model ids without mutating the source list. */
export function withOpenAICodexContextWindowOverrides(
  models: readonly CodexModelSpec[],
  overrides: Readonly<Record<string, number>>,
): CodexModelSpec[] {
  assertOpenAICodexContextWindowOverrides(overrides, models)
  return models.map(model => {
    const contextWindow = overrides[model.id]
    return contextWindow === undefined ? model : { ...model, contextWindow }
  })
}

/** Reject unknown ids and out-of-range budgets before accepting settings or requests. */
export function assertOpenAICodexContextWindowOverrides(
  overrides: Readonly<Record<string, number | null>> | undefined,
  catalog: readonly Pick<OpenAICodexModelCatalogEntry, 'id' | 'contextWindow'>[],
): void {
  const models = new Map(catalog.map(model => [model.id, model]))
  for (const [id, budget] of Object.entries(overrides ?? {})) {
    const model = models.get(id)
    if (model === undefined) throw new TypeError(`OpenAI Codex contextWindowOverrides contains unknown model id "${id}"`)
    const { maxContextWindow } = openAICodexContextLimit(id, model.contextWindow)
    if (budget !== null && !isValidOpenAICodexContextBudget(budget, maxContextWindow)) {
      throw new TypeError(`OpenAI Codex contextWindowOverrides for "${id}" must be an integer from 1 to ${maxContextWindow} tokens; use null to restore the catalog default`)
    }
  }
}

/** Add stable selection handles next to request images without mutating durable messages. */
export function withOpenAICodexImageSelectionHandles(options: GenerateOptions): GenerateOptions {
  let changed = false
  const messages = options.messages.map(message => {
    let imageIndex = 0
    let contentChanged = false
    const content: ContentBlock[] = []
    for (const block of message.content) {
      content.push(block)
      if (block.type !== 'image') continue
      imageIndex += 1
      content.push({ type: 'text', text: imageSelectionHandleText(imageIndex, block.attachment) })
      contentChanged = true
    }
    if (!contentChanged) return message
    changed = true
    return { ...message, content }
  })
  return changed ? { ...options, messages } : options
}

function capitalizeEffort(effort: string): string {
  return effort.length === 0 ? effort : `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`
}

function mapAuthError(error: unknown): never {
  if (error instanceof OpenAICodexRequestAuthError) {
    if (error.code === 'MISSING_CREDENTIAL') {
      throw new LlmError('OpenAI Codex is not signed in. Sign in with ChatGPT OAuth first.', 'MISSING_CREDENTIAL', { cause: error })
    }
    if (error.code === 'ABORTED') {
      throw new LlmError('OpenAI Codex request aborted during authentication', 'ABORTED', { cause: error })
    }
    throw new LlmError(error.message, 'AUTH', { cause: error })
  }
  throw error
}

async function* withIdleWatchdog(
  source: AsyncIterable<StreamChunk>,
  idleTimeoutMs: number,
  onTimeout: () => void,
): AsyncGenerator<StreamChunk> {
  const iterator = source[Symbol.asyncIterator]()
  let exhausted = false
  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const next = idleTimeoutMs > 0
        ? await new Promise<IteratorResult<StreamChunk>>((resolve, reject) => {
          timer = setTimeout(() => {
            onTimeout()
            reject(new LlmError(`OpenAI Codex stream idle timeout after ${String(idleTimeoutMs)}ms`, 'TIMEOUT'))
          }, idleTimeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
          iterator.next().then(
            value => { if (timer !== undefined) clearTimeout(timer); resolve(value) },
            reason => { if (timer !== undefined) clearTimeout(timer); reject(reason) },
          )
        })
        : await iterator.next()
      if (next.done) {
        exhausted = true
        return
      }
      yield next.value
    }
  } finally {
    if (!exhausted) {
      onTimeout()
      void iterator.return?.().catch(() => undefined)
    }
  }
}

/** Self-contained native OpenAI Codex adapter implementing DSH's {@link LlmAdapter} seam directly. */
export class OpenAICodexAdapter extends LlmAdapter {
  private readonly baselineModels: readonly CodexModelSpec[]
  private readonly retryPolicy: ResolvedRetryPolicy
  private readonly pool: CodexWebSocketPool
  private readonly streamIdleTimeoutMs: number
  private snapshot: AdapterSnapshot | undefined
  private previousOverrides: Readonly<Record<string, number>> | undefined
  private previousEffort: OpenAICodexReasoningEffort | undefined
  private previousTransport: CodexTransportMode | undefined

  constructor(
    private readonly credentials: OpenAICodexCredentialStore,
    private readonly resolveAttachments: () => AttachmentStore | undefined,
    private readonly options: OpenAICodexAdapterOptions = {},
  ) {
    super()
    if (options.retryPolicyConfig === null) {
      throw new TypeError('dsh-codex-connect retryPolicy must be an object or omitted')
    }
    this.retryPolicy = resolveRetryPolicy(options.retryPolicyConfig, 'dsh-codex-connect retryPolicy')
    this.baselineModels = codexBaselineModels()
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? OPENAI_CODEX_STREAM_IDLE_TIMEOUT_MS
    this.pool = new CodexWebSocketPool({
      ...(options.wsIdleTtlMs === undefined ? {} : { idleTtlMs: options.wsIdleTtlMs }),
      ...(options.wsMaxAgeMs === undefined ? {} : { maxAgeMs: options.wsMaxAgeMs }),
      ...(options.wsConnectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.wsConnectTimeoutMs }),
      ...(options.websocketFactory === undefined ? {} : { websocketFactory: options.websocketFactory }),
    })
  }

  /** Release every cached WebSocket and timer immediately so Headless processes exit cleanly. */
  dispose(): void {
    this.pool.dispose()
  }

  /** Close idle pooled WebSockets and retire busy ones on release (e.g. after account changes). */
  retireConnections(): void {
    this.pool.retireSessions()
  }

  /** Retire only the observer's connection, cache of continuations, and transport statistics. */
  releaseFork(id: SessionId): void { this.pool.releaseFork(id) }

  /** Return per-session WebSocket transport counters for telemetry and verification. */
  getWebSocketStats(sessionId: string): CodexWebSocketStats | undefined {
    return this.pool.getStats(sessionId)
  }

  private current(): AdapterSnapshot {
    const overrides = this.options.contextWindowOverrides?.()
    const reasoningEffort = this.options.resolveReasoningEffort?.()
    const transport = this.options.resolveTransport?.() ?? OPENAI_CODEX_TRANSPORT
    if (
      this.snapshot === undefined
      || this.previousEffort !== reasoningEffort
      || this.previousTransport !== transport
      || !deepEqualJson(this.previousOverrides, overrides)
    ) {
      const models = overrides === undefined
        ? this.baselineModels
        : withOpenAICodexContextWindowOverrides(this.baselineModels, overrides)
      this.previousEffort = reasoningEffort
      this.previousTransport = transport
      this.previousOverrides = overrides === undefined ? undefined : { ...overrides }
      this.snapshot = {
        models,
        modelsById: new Map(models.map(model => [model.id, model])),
        reasoningEffort,
        transport,
        retryPolicy: this.retryPolicy,
      }
    }
    return this.snapshot
  }

  private assertProvider(provider: string): void {
    if (provider !== OPENAI_CODEX_PROVIDER) {
      throw new LlmError(`OpenAI Codex adapter does not own provider "${provider}"`, 'NO_ADAPTER')
    }
  }

  private modelOf(snapshot: AdapterSnapshot, provider: string, modelId: string): CodexModelSpec {
    this.assertProvider(provider)
    const model = snapshot.modelsById.get(modelId)
    if (model === undefined) {
      throw new LlmError(`OpenAI Codex provider "${provider}" has no configured model "${modelId}"`, 'UNKNOWN_MODEL')
    }
    return model
  }

  private describeModel(snapshot: AdapterSnapshot, provider: string, modelId: string): LlmResolvedModelInfo {
    const model = this.modelOf(snapshot, provider, modelId)
    const supported = supportedCodexEfforts(model)
    const defaultEffort = snapshot.reasoningEffort !== undefined && supported.includes(snapshot.reasoningEffort)
      ? snapshot.reasoningEffort
      : undefined
    return {
      provider,
      id: model.id,
      name: model.name,
      inputModalities: [...model.input],
      context: { contextWindow: model.contextWindow },
      ...(model.reasoning && supported.length > 0
        ? {
            reasoning: {
              efforts: supported.map(level => ({ id: ReasoningEffortId(level), name: capitalizeEffort(level) })),
              ...(defaultEffort === undefined ? {} : { defaultEffort: ReasoningEffortId(defaultEffort) }),
            },
          }
        : {}),
      ...(model.compat?.supportsMidConvoSystemMessages === true ? { systemPromptUpdate: 'in-history' as const } : {}),
      ...(model.compat?.supportsAdditionalTools === true ? { toolUpdate: 'in-history' as const } : {}),
    }
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: provider === OPENAI_CODEX_PROVIDER ? PROVIDER_METADATA.displayName : provider }
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return provider === OPENAI_CODEX_PROVIDER ? this.retryPolicy : undefined
  }

  override imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined {
    if (provider !== OPENAI_CODEX_PROVIDER) return undefined
    const spec = this.current().modelsById.get(model)
    return spec === undefined ? undefined : createOpenAICodexImageRequestPricing(spec.input.includes('image'), CODEX_IMAGE_BUDGET.maxPixels)
  }

  override imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef): ImageRequestTarget {
    this.modelOf(this.current(), provider, model)
    return codexRequestImageTarget(image, CODEX_IMAGE_BUDGET)
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    this.assertProvider(provider)
    const snapshot = this.current()
    const catalog: LlmModelInfo[] = snapshot.models.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: [...model.input],
    }))
    const configured = this.options.visibleModelIds?.()
    if (configured === undefined) return catalog
    const visible = new Set(configured)
    return catalog.filter(model => visible.has(model.id))
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return this.describeModel(this.current(), provider, model)
  }

  override async prepareCall(provider: string, model: string, _signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const snapshot = this.current()
    return {
      model: this.describeModel(snapshot, provider, model),
      stream: req => this.streamPrepared(req, snapshot),
    }
  }

  override stream(requestOptions: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamPrepared(requestOptions, this.current())
  }

  private streamPrepared(requestOptions: GenerateOptions, snapshot: AdapterSnapshot): AsyncIterable<StreamChunk> {
    const projected = this.options.imageEditingEnabled?.() === true
      ? withOpenAICodexImageSelectionHandles(requestOptions)
      : requestOptions
    return streamWithCodexRequestDiagnostics(
      next => streamWithNativeCompactionScope(
        scopedRequest => this.runStream(scopedRequest, snapshot),
        next,
        this.options.nativeCompactionEnabled?.() === true,
      ),
      projected,
    )
  }

  private async *runStream(request: GenerateOptions, snapshot: AdapterSnapshot): AsyncGenerator<StreamChunk> {
    const model = this.modelOf(snapshot, request.provider, request.model)
    if (request.stop !== undefined) {
      throw new LlmError('OpenAI Codex does not support GenerateOptions.stop', 'UNSUPPORTED_OPTION')
    }
    const requestedEffort = (request.reasoningEffort as OpenAICodexReasoningEffort | undefined) ?? snapshot.reasoningEffort
    const providerEffort = resolveCodexReasoningEffort(model, requestedEffort)
    const sessionId = request.sessionId === undefined ? undefined : String(request.sessionId)
    const speedMode = this.options.fastMode?.isEnabled(sessionId) === true ? 'fast' : 'standard'

    let auth: { access: string; accountId: string; accountKey: string }
    try {
      auth = await readOpenAICodexRequestAuth(this.credentials, request.signal)
    } catch (error: unknown) {
      mapAuthError(error)
    }

    const consumer = new AbortController()
    const signal = request.signal === undefined
      ? consumer.signal
      : AbortSignal.any([request.signal, consumer.signal])
    const attachments = this.resolveAttachments()
    const scope = getNativeCompactionScope()

    const runOrdinary = async function* (self: OpenAICodexAdapter): AsyncGenerator<StreamChunk> {
      const parentId = request.sessionId === undefined ? undefined : self.options.forkParent?.(request.sessionId)
      const payload = await buildCodexWirePayload({
        model,
        request: parentId === undefined ? request : { ...request, sessionId: parentId },
        ...(requestedEffort === undefined ? {} : { reasoningEffort: requestedEffort }),
        speedMode,
        ...(scope === undefined ? {} : { compactionScope: scope }),
        ...(attachments === undefined ? {} : { attachments }),
        imageBudget: CODEX_IMAGE_BUDGET,
        signal,
      })
      yield* streamCodexResponses({
        model,
        payload,
        credentials: auth,
        transport: snapshot.transport,
        pool: self.pool,
        ...(parentId === undefined ? {} : { wireSessionId: parentId }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(typeof providerEffort === 'string' ? { providerThinkingLevel: providerEffort } : {}),
        signal,
        idleTimeoutMs: self.streamIdleTimeoutMs,
        ...(self.options.maxPreOutputRetries === undefined ? {} : { maxPreOutputRetries: self.options.maxPreOutputRetries }),
        ...(self.options.retryBaseDelayMs === undefined ? {} : { retryBaseDelayMs: self.options.retryBaseDelayMs }),
        ...(self.options.fetchImpl === undefined ? {} : { fetchImpl: self.options.fetchImpl }),
        ...(self.options.backendRequests === undefined ? {} : { backendRequests: self.options.backendRequests }),
        ...(self.options.hooks === undefined ? {} : { hooks: self.options.hooks }),
        onDiagnosticMeta: meta => recordCodexDiagnostic(meta),
      })
    }

    const inner: AsyncIterable<StreamChunk> = scope?.useNativeCompaction === true
      ? streamNativeCompactionWithFallback(
          {
            model,
            request,
            credentials: auth,
            scope,
            ...(requestedEffort === undefined ? {} : { reasoningEffort: requestedEffort }),
            speedMode,
            ...(attachments === undefined ? {} : { attachments }),
            imageBudget: CODEX_IMAGE_BUDGET,
            signal,
            timeoutMs: this.streamIdleTimeoutMs,
            ...(this.options.fetchImpl === undefined ? {} : { fetchImpl: this.options.fetchImpl }),
            ...(this.options.backendRequests === undefined ? {} : { backendRequests: this.options.backendRequests }),
            ...(this.options.hooks === undefined ? {} : { hooks: this.options.hooks }),
          },
          () => runOrdinary(this),
        )
      : runOrdinary(this)

    try {
      yield* withIdleWatchdog(inner, this.streamIdleTimeoutMs, () => {
        consumer.abort(new DOMException('OpenAI Codex stream consumer stopped', 'AbortError'))
      })
    } finally {
      consumer.abort(new DOMException('OpenAI Codex stream consumer finished', 'AbortError'))
    }
  }
}

/** Create the native Codex subscription adapter for DSH 0.2.2-rc.x. */
export function createOpenAICodexAdapter(
  credentials: OpenAICodexCredentialStore,
  resolveAttachments: () => AttachmentStore | undefined,
  options: OpenAICodexAdapterOptions = {},
): OpenAICodexAdapter {
  return new OpenAICodexAdapter(credentials, resolveAttachments, options)
}
