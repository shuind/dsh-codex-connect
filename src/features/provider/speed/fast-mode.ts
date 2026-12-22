/** Process-local, per-session OpenAI Codex Fast Mode state. */

/** Maximum number of enabled sessions retained by one plugin instance. */
export const OPENAI_CODEX_FAST_MODE_MAX_SESSIONS = 256
/** Maximum UTF-16 code units accepted for an opaque DSH session id. */
export const OPENAI_CODEX_FAST_MODE_MAX_SESSION_ID_LENGTH = 256

/**
 * Validate the opaque session identity used by the Fast Mode registry.
 *
 * The registry deliberately does not interpret or normalize session ids.  It
 * only rejects values that cannot safely serve as a bounded map key.
 */
export function isFastModeSessionId(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= OPENAI_CODEX_FAST_MODE_MAX_SESSION_ID_LENGTH
}

/**
 * In-memory Fast Mode registry.  When no dynamic default is attached, entries
 * are positive-only (disabling removes the key).  With a dynamic default,
 * explicit per-session overrides (`true` or `false`) are retained in a bounded
 * LRU map while untouched sessions inherit the default.
 */
export class FastModeRegistry {
  private readonly sessionStates = new Map<string, boolean>()

  constructor(
    private readonly maxSessions = OPENAI_CODEX_FAST_MODE_MAX_SESSIONS,
    private readonly defaultEnabled?: () => boolean,
  ) {
    if (!Number.isSafeInteger(maxSessions) || maxSessions < 1 || maxSessions > OPENAI_CODEX_FAST_MODE_MAX_SESSIONS) {
      throw new RangeError('Fast Mode registry capacity is out of bounds')
    }
  }

  /** Whether untouched sessions inherit a live default instead of always starting off. */
  get hasDefaultProvider(): boolean {
    return this.defaultEnabled !== undefined
  }

  /** Number of explicit session entries currently retained. */
  get size(): number {
    return this.sessionStates.size
  }

  /** Whether one session has an explicit per-session override in this process. */
  hasExplicit(sessionId: unknown): boolean {
    return isFastModeSessionId(sessionId) && this.sessionStates.has(sessionId)
  }

  /** Read one session without exposing the map or any credential state. */
  isEnabled(sessionId: unknown): boolean {
    if (!isFastModeSessionId(sessionId)) return false
    const explicit = this.sessionStates.get(sessionId)
    if (explicit === undefined) return this.defaultEnabled?.() === true
    // Touch the key so repeated active sessions are retained before eviction.
    this.sessionStates.delete(sessionId)
    this.sessionStates.set(sessionId, explicit)
    return explicit
  }

  /** Alias useful to callers that model this as a boolean setting. */
  get(sessionId: unknown): boolean {
    return this.isEnabled(sessionId)
  }

  /** Enable or disable exactly one opaque session id. */
  set(sessionId: unknown, enabled: boolean): void {
    if (!isFastModeSessionId(sessionId)) throw new TypeError('Invalid Fast Mode session id')
    if (typeof enabled !== 'boolean') throw new TypeError('Fast Mode enabled must be boolean')
    if (this.defaultEnabled === undefined && !enabled) {
      this.sessionStates.delete(sessionId)
      return
    }
    this.sessionStates.delete(sessionId)
    while (this.sessionStates.size >= this.maxSessions) {
      const oldest = this.sessionStates.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.sessionStates.delete(oldest)
    }
    this.sessionStates.set(sessionId, enabled)
  }

  /** Explicitly named alias for callers that avoid boolean-setting verbs. */
  setEnabled(sessionId: unknown, enabled: boolean): void {
    this.set(sessionId, enabled)
  }

  /** Forget one session's explicit override. */
  delete(sessionId: unknown): void {
    if (!isFastModeSessionId(sessionId)) return
    this.sessionStates.delete(sessionId)
  }

  /** Remove all process-local state during an explicit lifecycle teardown. */
  clear(): void {
    this.sessionStates.clear()
  }
}

/** Descriptive alias retained for integrations that namespace plugin state. */
export { FastModeRegistry as OpenAICodexFastModeRegistry }
