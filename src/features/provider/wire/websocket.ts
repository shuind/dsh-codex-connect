/** Persistent Codex Responses WebSocket pool with incremental continuation and instant dispose. */

import {
  buildCodexWebSocketHeaders,
  computeCodexDeltaInput,
  decodeWsMessageData,
  defaultCodexWebSocketFactory,
  extractWsErrorDetail,
  formatWsCloseError,
  resolveCodexWebSocketUrl,
} from './headers.ts'
import {
  CodexWireError,
  isJsonRecord,
  type CodexModelSpec,
  type CodexRequestCredentials,
  type CodexWebSocketFactory,
  type CodexWebSocketLike,
  type CodexWebSocketStats,
  type CodexWirePayload,
} from './types.ts'

export const CODEX_WS_IDLE_TTL_MS = 5 * 60 * 1000
export const CODEX_WS_MAX_AGE_MS = 45 * 60 * 1000
export const CODEX_WS_CONNECT_TIMEOUT_MS = 15_000
const WS_OPEN_STATE = 1

interface ContinuationState {
  readonly lastRequestBody: CodexWirePayload
  readonly lastResponseId: string
  readonly lastResponseItems: readonly unknown[]
}

interface PoolEntry {
  readonly socket: CodexWebSocketLike
  readonly createdAt: number
  busy: boolean
  retired?: boolean | undefined
  idleTimer?: ReturnType<typeof setTimeout> | undefined
  continuation?: ContinuationState | undefined
}

export interface CodexWebSocketPoolOptions {
  readonly idleTtlMs?: number
  readonly maxAgeMs?: number
  readonly connectTimeoutMs?: number
  readonly websocketFactory?: CodexWebSocketFactory
}

export interface CodexWebSocketTurnOptions {
  readonly model: CodexModelSpec
  readonly payload: CodexWirePayload
  readonly credentials: CodexRequestCredentials
  readonly sessionId?: string
  readonly wireSessionId?: string
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly useDeltaContinuation?: boolean
  readonly signal?: AbortSignal
  readonly idleTimeoutMs?: number
}

export interface CodexWebSocketTurnHandle {
  readonly events: AsyncIterable<Record<string, unknown>>
  readonly reused: boolean
  readonly usedDelta: boolean
  commitContinuation(responseId: string | undefined, wireItems: readonly unknown[]): void
  fail(): void
}

function closeSilently(socket: CodexWebSocketLike, code = 1000, reason = 'done'): void {
  try { socket.close(code, reason) } catch { /* ignore close race */ }
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer.unref === 'function') timer.unref()
}

/** Session-scoped WebSocket connection pool owned by one {@link OpenAICodexAdapter} instance. */
export class CodexWebSocketPool {
  private readonly entries = new Map<string, Map<string, PoolEntry>>()
  private readonly sseFallbackSessions = new Set<string>()
  private readonly statsMap = new Map<string, CodexWebSocketStats>()
  private readonly idleTtlMs: number
  private readonly maxAgeMs: number
  private readonly connectTimeoutMs: number
  private readonly websocketFactory: CodexWebSocketFactory
  private disposed = false

  constructor(options: CodexWebSocketPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? CODEX_WS_IDLE_TTL_MS
    this.maxAgeMs = options.maxAgeMs ?? CODEX_WS_MAX_AGE_MS
    this.connectTimeoutMs = options.connectTimeoutMs ?? CODEX_WS_CONNECT_TIMEOUT_MS
    this.websocketFactory = options.websocketFactory ?? defaultCodexWebSocketFactory
  }

  isSseFallbackActive(sessionId: string | undefined): boolean {
    return sessionId !== undefined && this.sseFallbackSessions.has(sessionId)
  }

  markSseFallback(sessionId: string | undefined, reason?: string): void {
    if (sessionId === undefined) return
    this.sseFallbackSessions.add(sessionId)
    const stats = this.ensureStats(sessionId)
    stats.sseFallbacks += 1
    if (reason !== undefined) stats.lastError = reason
  }

  getStats(sessionId: string): CodexWebSocketStats | undefined {
    const stats = this.statsMap.get(sessionId)
    return stats === undefined ? undefined : { ...stats }
  }

  clearContinuation(sessionId: string | undefined, accountId?: string): void {
    if (sessionId === undefined) return
    const perAccount = this.entries.get(sessionId)
    if (perAccount === undefined) return
    if (accountId !== undefined) {
      const entry = perAccount.get(accountId)
      if (entry !== undefined) entry.continuation = undefined
      return
    }
    for (const entry of perAccount.values()) entry.continuation = undefined
  }

  private closeEntry(entry: PoolEntry, reason = 'dispose'): void {
    if (entry.idleTimer !== undefined) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined }
    entry.retired = true
    entry.continuation = undefined
    closeSilently(entry.socket, 1000, reason)
  }

  closeSession(sessionId?: string): void {
    const groups = sessionId === undefined ? this.entries.values() : [this.entries.get(sessionId)].filter(v => v !== undefined)
    for (const perAccount of groups) for (const entry of perAccount.values()) this.closeEntry(entry)
    if (sessionId === undefined) this.entries.clear()
    else this.entries.delete(sessionId)
  }

  releaseFork(sessionId: string): void {
    this.closeSession(sessionId)
    this.sseFallbackSessions.delete(sessionId)
    this.statsMap.delete(sessionId)
  }

  /** Detach all pooled sockets, closing idle ones immediately and retiring busy ones on release. */
  retireSessions(): void {
    for (const perAccount of this.entries.values()) {
      for (const entry of perAccount.values()) {
        entry.retired = true
        entry.continuation = undefined
        if (!entry.busy) this.closeEntry(entry, 'account_changed')
      }
    }
    this.entries.clear()
  }

  /** Immediately release every cached WebSocket and timer so Headless processes exit cleanly. */
  dispose(): void {
    this.disposed = true
    this.closeSession()
    this.sseFallbackSessions.clear()
  }

  private ensureStats(sessionId: string): CodexWebSocketStats {
    let stats = this.statsMap.get(sessionId)
    if (stats === undefined) {
      stats = {
        requests: 0, connectionsCreated: 0, connectionsReused: 0,
        deltaRequests: 0, fullContextRequests: 0, websocketFailures: 0,
        sseFallbacks: 0, lastInputItems: 0,
      }
      this.statsMap.set(sessionId, stats)
    }
    return stats
  }

  private removeEntry(sessionId: string, accountId: string, entry: PoolEntry): void {
    if (entry.idleTimer !== undefined) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined }
    const perAccount = this.entries.get(sessionId)
    if (perAccount?.get(accountId) === entry) {
      perAccount.delete(accountId)
      if (perAccount.size === 0) this.entries.delete(sessionId)
    }
  }

  private scheduleIdleExpiry(sessionId: string, accountId: string, entry: PoolEntry): void {
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer)
    const timer = setTimeout(() => {
      if (entry.busy) return
      closeSilently(entry.socket, 1000, 'idle_timeout')
      this.removeEntry(sessionId, accountId, entry)
    }, this.idleTtlMs)
    // Critical for Headless one-shot processes: an idle cleanup timer must never hold the event loop.
    unrefTimer(timer)
    entry.idleTimer = timer
  }

  private openSocket(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<CodexWebSocketLike> {
    if (this.disposed) return Promise.reject(new CodexWireError('OpenAI Codex WebSocket pool was disposed', { code: 'ABORTED' }))
    if (signal?.aborted) return Promise.reject(new CodexWireError('OpenAI Codex WebSocket connect aborted', { code: 'ABORTED', cause: signal.reason }))
    let created: Promise<CodexWebSocketLike> | CodexWebSocketLike
    try {
      created = this.websocketFactory(url, headers, signal)
    } catch (error: unknown) {
      return Promise.reject(error)
    }
    const attach = (socket: CodexWebSocketLike): Promise<CodexWebSocketLike> => {
      if (socket.readyState === WS_OPEN_STATE) return Promise.resolve(socket)
      return new Promise<CodexWebSocketLike>((resolve, reject) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const cleanup = (): void => {
          if (timer !== undefined) { clearTimeout(timer); timer = undefined }
          socket.removeEventListener('open', onOpen)
          socket.removeEventListener('error', onError)
          socket.removeEventListener('close', onClose)
          signal?.removeEventListener('abort', onAbort)
        }
        const fail = (error: CodexWireError, closeReason?: string): void => {
          if (settled) return
          settled = true
          cleanup()
          if (closeReason !== undefined) closeSilently(socket, 1000, closeReason)
          reject(error)
        }
        const onOpen = (): void => { if (!settled) { settled = true; cleanup(); resolve(socket) } }
        const onError = (event: unknown): void => {
          fail(new CodexWireError(`WebSocket connect error: ${extractWsErrorDetail(event, 'handshake failed')}`, {
            code: 'TRANSPORT', retryable: true, transportFailure: true,
          }))
        }
        const onClose = (event: unknown): void => { fail(formatWsCloseError(event, 'closed during connect')) }
        const onAbort = (): void => {
          fail(new CodexWireError('OpenAI Codex WebSocket connect aborted', { code: 'ABORTED', cause: signal?.reason }), 'aborted')
        }
        socket.addEventListener('open', onOpen)
        socket.addEventListener('error', onError)
        socket.addEventListener('close', onClose)
        signal?.addEventListener('abort', onAbort, { once: true })
        if (this.connectTimeoutMs > 0) {
          timer = setTimeout(() => {
            fail(new CodexWireError(`WebSocket connect timed out after ${String(this.connectTimeoutMs)}ms`, {
              code: 'TIMEOUT', retryable: true, transportFailure: true,
            }), 'connect_timeout')
          }, this.connectTimeoutMs)
          unrefTimer(timer)
        }
        if (signal?.aborted) onAbort()
      })
    }
    return typeof (created as Promise<CodexWebSocketLike>).then === 'function'
      ? (created as Promise<CodexWebSocketLike>).then(attach)
      : attach(created as CodexWebSocketLike)
  }

  private async acquireSocket(url: string, headers: Record<string, string>, sessionId: string | undefined, accountId: string, signal?: AbortSignal): Promise<{ socket: CodexWebSocketLike; pooledEntry?: PoolEntry; reused: boolean }> {
    if (sessionId === undefined) return { socket: await this.openSocket(url, headers, signal), reused: false }
    let perAccount = this.entries.get(sessionId)
    const existing = perAccount?.get(accountId)
    if (existing !== undefined) {
      if (existing.idleTimer !== undefined) { clearTimeout(existing.idleTimer); existing.idleTimer = undefined }
      const expired = Date.now() - existing.createdAt >= this.maxAgeMs
      if (!existing.busy && !existing.retired && !expired && existing.socket.readyState === WS_OPEN_STATE) {
        existing.busy = true
        return { socket: existing.socket, pooledEntry: existing, reused: true }
      }
      if (existing.busy) {
        return { socket: await this.openSocket(url, headers, signal), reused: false }
      }
      closeSilently(existing.socket, 1000, expired ? 'connection_age_limit' : 'stale')
      this.removeEntry(sessionId, accountId, existing)
    }
    const socket = await this.openSocket(url, headers, signal)
    const fresh: PoolEntry = { socket, createdAt: Date.now(), busy: true }
    perAccount = this.entries.get(sessionId) ?? new Map<string, PoolEntry>()
    this.entries.set(sessionId, perAccount)
    perAccount.set(accountId, fresh)
    return { socket, pooledEntry: fresh, reused: false }
  }

  /** Acquire a pooled (or one-shot) WebSocket and dispatch one `response.create` frame. */
  async startTurn(options: CodexWebSocketTurnOptions): Promise<CodexWebSocketTurnHandle> {
    const url = resolveCodexWebSocketUrl(options.model.baseUrl)
    const headers = buildCodexWebSocketHeaders({
      accountId: options.credentials.accountId,
      access: options.credentials.access,
      ...(options.sessionId === undefined ? {} : {
        sessionId: options.wireSessionId ?? options.sessionId, clientRequestId: options.sessionId,
      }),
      modelId: options.model.id,
      ...(options.extraHeaders === undefined ? {} : { extraHeaders: options.extraHeaders }),
    })
    const { sessionId } = options
    const accountKey = options.credentials.accountKey ?? options.credentials.accountId
    const { socket, pooledEntry, reused } = await this.acquireSocket(url, headers, sessionId, accountKey, options.signal)

    const useDelta = options.useDeltaContinuation !== false && pooledEntry !== undefined
    let wirePayload: CodexWirePayload = options.payload
    let usedDelta = false
    if (useDelta && pooledEntry?.continuation !== undefined) {
      const delta = computeCodexDeltaInput(
        options.payload,
        pooledEntry.continuation.lastRequestBody,
        pooledEntry.continuation.lastResponseItems,
      )
      if (delta !== undefined) {
        wirePayload = { ...options.payload, previous_response_id: pooledEntry.continuation.lastResponseId, input: delta }
        usedDelta = true
      } else {
        pooledEntry.continuation = undefined
      }
    }

    if (sessionId !== undefined) {
      const stats = this.ensureStats(sessionId)
      stats.requests += 1
      if (reused) stats.connectionsReused += 1
      else stats.connectionsCreated += 1
      stats.lastInputItems = wirePayload.input.length
      if (usedDelta && wirePayload.previous_response_id !== undefined) {
        stats.deltaRequests += 1
        stats.lastDeltaInputItems = wirePayload.input.length
        stats.lastPreviousResponseId = wirePayload.previous_response_id
      } else {
        stats.fullContextRequests += 1
        delete stats.lastDeltaInputItems
        delete stats.lastPreviousResponseId
      }
    }

    let released = false
    let discarded = false
    let failed = false
    const markFailed = (): void => {
      if (failed) return
      failed = true
      if (sessionId !== undefined) this.ensureStats(sessionId).websocketFailures += 1
    }
    const discard = (): void => {
      if (discarded) return
      discarded = true
      if (pooledEntry === undefined || sessionId === undefined) { closeSilently(socket); return }
      this.closeEntry(pooledEntry, 'error')
      this.removeEntry(sessionId, accountKey, pooledEntry)
    }
    const release = (completed: boolean): void => {
      if (released) return
      released = true
      if (!completed || failed || this.disposed || pooledEntry === undefined || sessionId === undefined || pooledEntry.retired || pooledEntry.socket.readyState !== WS_OPEN_STATE) { discard(); return }
      pooledEntry.busy = false
      this.scheduleIdleExpiry(sessionId, accountKey, pooledEntry)
    }

    // Attach message/error/close listeners BEFORE sending so early frames can never be dropped.
    const stream = this.attachTurnListener(socket, options.signal, options.idleTimeoutMs, completed => {
      if (!completed) markFailed()
      release(completed)
    })

    try {
      socket.send(JSON.stringify({ type: 'response.create', ...wirePayload }))
    } catch (error: unknown) {
      markFailed()
      if (pooledEntry !== undefined) pooledEntry.continuation = undefined
      stream.detach()
      release(false)
      const detail = error instanceof Error ? error.message : String(error)
      throw new CodexWireError(`WebSocket send failed: ${detail}`, {
        code: 'TRANSPORT', retryable: true, transportFailure: true, cause: error,
      })
    }

    return {
      events: stream.events,
      reused,
      usedDelta,
      commitContinuation(responseId, wireItems) {
        if (useDelta && pooledEntry !== undefined && !pooledEntry.retired && responseId !== undefined && responseId.length > 0) {
          pooledEntry.continuation = { lastRequestBody: options.payload, lastResponseId: responseId, lastResponseItems: wireItems }
        }
      },
      fail() {
        markFailed()
        if (pooledEntry !== undefined) pooledEntry.continuation = undefined
        stream.detach()
        if (!released || !pooledEntry?.busy) discard()
      },
    }
  }

  private attachTurnListener(socket: CodexWebSocketLike, signal: AbortSignal | undefined, idleTimeoutMs: number | undefined, onDone: (completed: boolean) => void): { events: AsyncGenerator<Record<string, unknown>>; detach(): void } {
    const queue: Record<string, unknown>[] = []
    let wake: (() => void) | undefined
    let closed = false
    let sawCompletion = false
    let detached = false
    let failure: CodexWireError | undefined
    const notify = (): void => { const fn = wake; wake = undefined; fn?.() }

    const onMessage = (event: unknown): void => {
      void (async () => {
        try {
          const data = typeof event === 'object' && event !== null && 'data' in event ? (event as { data: unknown }).data : undefined
          const text = await decodeWsMessageData(data)
          if (text === undefined || text.length === 0) return
          const parsed: unknown = JSON.parse(text)
          if (!isJsonRecord(parsed)) return
          const type = typeof parsed['type'] === 'string' ? parsed['type'] : ''
          if (type === 'response.completed' || type === 'response.done' || type === 'response.incomplete') {
            sawCompletion = true
            closed = true
          } else if (type === 'response.failed' || type === 'error') {
            closed = true
          }
          queue.push(parsed)
          notify()
        } catch (error: unknown) {
          failure = new CodexWireError('OpenAI Codex WebSocket delivered invalid JSON', { code: 'MALFORMED_RESPONSE', cause: error })
          closed = true
          notify()
        }
      })()
    }
    const onError = (event: unknown): void => {
      failure ??= new CodexWireError(`WebSocket error: ${extractWsErrorDetail(event, 'transport error')}`, {
        code: 'TRANSPORT', retryable: true, transportFailure: true,
      })
      closed = true
      notify()
    }
    const onClose = (event: unknown): void => {
      if (!sawCompletion && failure === undefined) failure = formatWsCloseError(event, 'closed unexpectedly')
      closed = true
      notify()
    }
    const onAbort = (): void => {
      failure = new CodexWireError('OpenAI Codex WebSocket request aborted', { code: 'ABORTED', cause: signal?.reason })
      closed = true
      closeSilently(socket, 1000, 'aborted')
      notify()
    }

    const detach = (): void => {
      if (detached) return
      detached = true
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('error', onError)
      socket.removeEventListener('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }

    socket.addEventListener('message', onMessage)
    socket.addEventListener('error', onError)
    socket.addEventListener('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })

    async function* drain(): AsyncGenerator<Record<string, unknown>> {
      try {
        while (true) {
          if (signal?.aborted) throw new CodexWireError('OpenAI Codex WebSocket request aborted', { code: 'ABORTED', cause: signal.reason })
          if (queue.length > 0) { yield queue.shift()!; continue }
          if (closed) break
          await new Promise<void>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined
            wake = () => { if (timer !== undefined) clearTimeout(timer); resolve() }
            if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
              timer = setTimeout(() => {
                wake = undefined
                failure = new CodexWireError(`WebSocket idle timeout after ${String(idleTimeoutMs)}ms`, {
                  code: 'TIMEOUT', retryable: true, transportFailure: true,
                })
                closed = true
                closeSilently(socket, 1000, 'idle_timeout')
                reject(failure)
              }, idleTimeoutMs)
              unrefTimer(timer)
            }
          })
        }
        if (failure !== undefined) throw failure
        if (!sawCompletion) {
          throw new CodexWireError('OpenAI Codex WebSocket closed before response.completed', {
            code: 'STREAM_CLOSED', retryable: true, transportFailure: true,
          })
        }
      } finally {
        detach()
        onDone(sawCompletion)
      }
    }

    return { events: drain(), detach }
  }
}
