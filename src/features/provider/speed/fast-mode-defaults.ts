/** Snapshot independent subagent defaults and persist sticky top-level Fast Mode choices. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionStore } from '@deepseek-ai/dsh-session'
import type { SettingsForms } from '@deepseek-ai/dsh-settings'
import type { OpenAICodexSpeedMode } from '../../../shared/models.ts'
import { OPENAI_CODEX_SETTINGS_NAMESPACE } from '../../../shared/settings.ts'
import type { OpenAICodexSettingsConfig } from '../../../shared/settings.ts'
import { FastModeRegistry, isFastModeSessionId } from './fast-mode.ts'

export type FastModeDefaults = Pick<OpenAICodexSettingsConfig, 'enableNewSessionFastMode' | 'enableNewSubagentFastMode'>
  & Partial<Pick<OpenAICodexSettingsConfig, 'newSessionSpeedMode' | 'newSubagentSpeedMode'>>

/** Resolve the effective Standard/Fast default for top-level or subagent conversations. */
export function resolveOpenAICodexSpeedDefault(
  defaults: FastModeDefaults,
  origin: 'top-level' | 'subagent',
): OpenAICodexSpeedMode {
  const explicit = origin === 'subagent' ? defaults.newSubagentSpeedMode : defaults.newSessionSpeedMode
  if (explicit !== undefined) return explicit
  return (origin === 'subagent' ? defaults.enableNewSubagentFastMode : defaults.enableNewSessionFastMode)
    ? 'fast'
    : 'standard'
}

export interface TopLevelSpeedPreference {
  /** Current sticky top-level Fast Mode preference (in-memory or persisted settings). */
  readonly isFast: () => boolean
  /** Whether a self-initiated settings mutation is currently writing Fast Mode. */
  readonly isPersisting: () => boolean
  /** Re-sync from external volatile config edits (such as manual YAML changes). */
  readonly syncFromConfig: () => void
  /** Remember and persist a top-level Composer selection; subagent sessions stay isolated. */
  readonly rememberSelection: (sessionId: string, mode: OpenAICodexSpeedMode) => Promise<void>
}

function isSubagentSession(ctx: Context, sessionId: string): boolean {
  const sessions = ctx.get('sessions') as Partial<SessionStore> | undefined
  return sessions?.get?.(SessionId(sessionId))?.header.origin === 'subagent'
}

function resolveSettingsNamespace(ctx: Context, settings: SettingsForms): string | undefined {
  const descriptors = settings.describe()
  if (descriptors.some(entry => entry.ns === OPENAI_CODEX_SETTINGS_NAMESPACE)) {
    return OPENAI_CODEX_SETTINGS_NAMESPACE
  }
  const entryId = (ctx.fiber as { entry?: { options?: { id?: unknown } } } | undefined)?.entry?.options?.id
  if (typeof entryId === 'string' && descriptors.some(entry => entry.ns === entryId)) {
    return entryId
  }
  return undefined
}

/**
 * Maintain the sticky top-level Fast Mode preference: composer toggles apply
 * immediately to untouched and new top-level conversations and persist to Host
 * settings so the choice survives restarts.
 */
export function createTopLevelSpeedPreference(
  ctx: Context,
  readSettings: () => FastModeDefaults,
  onDefaultChanged?: () => void,
): TopLevelSpeedPreference {
  const readConfiguredFast = (): boolean => resolveOpenAICodexSpeedDefault(readSettings(), 'top-level') === 'fast'
  let lastConfiguredFast = readConfiguredFast()
  let stickyFast: boolean | undefined
  let pendingPersist: boolean | undefined
  let persistInFlight: Promise<void> | undefined
  let persisting = false

  const flushPersist = async (): Promise<void> => {
    while (pendingPersist !== undefined) {
      const target = pendingPersist
      pendingPersist = undefined
      const current = readSettings()
      if (current.enableNewSessionFastMode === target && current.newSessionSpeedMode === undefined) {
        lastConfiguredFast = target
        if (pendingPersist === undefined && stickyFast === target) stickyFast = undefined
        continue
      }
      const settings = ctx.get('settings')
      if (settings === undefined || !settings.writable) continue
      const ns = resolveSettingsNamespace(ctx, settings)
      if (ns === undefined) continue
      persisting = true
      try {
        await settings.mutate(ns, [
          { op: 'set', path: ['newSessionSpeedMode'], value: null },
          { op: 'set', path: ['enableNewSessionFastMode'], value: target },
        ])
        lastConfiguredFast = target
        if (pendingPersist === undefined && stickyFast === target) stickyFast = undefined
      } catch (error: unknown) {
        ctx.logger.warn('dsh-codex-connect: failed to persist Fast Mode preference')
        ctx.logger.warn(error)
      } finally {
        persisting = false
      }
    }
  }

  return {
    isFast: () => stickyFast ?? readConfiguredFast(),
    isPersisting: () => persisting,
    syncFromConfig: () => {
      if (persisting) return
      const configured = readConfiguredFast()
      if (configured !== lastConfiguredFast) {
        lastConfiguredFast = configured
        stickyFast = undefined
        onDefaultChanged?.()
      }
    },
    rememberSelection: async (sessionId, mode) => {
      if (!isFastModeSessionId(sessionId) || isSubagentSession(ctx, sessionId)) return
      const enabled = mode === 'fast'
      const previous = stickyFast ?? readConfiguredFast()
      stickyFast = enabled
      if (enabled !== previous) onDefaultChanged?.()
      pendingPersist = enabled
      if (persistInFlight === undefined) {
        persistInFlight = flushPersist().finally(() => { persistInFlight = undefined })
      }
      await persistInFlight
    },
  }
}

/**
 * Pin independent subagent Fast Mode defaults so subagents never inherit the
 * sticky top-level preference. When paired with a plain legacy registry that
 * lacks a live default provider, also seed top-level startup sessions.
 */
export function registerOpenAICodexFastModeDefaults(
  ctx: Context,
  fastMode: FastModeRegistry,
  settings: () => FastModeDefaults,
): void {
  const started = new WeakSet<Session>()
  ctx.on('agent/created', ({ agent, source }): undefined => {
    const session = agent.session
    if (!isFastModeSessionId(session.id)) return undefined
    const child = session.header.origin === 'subagent'
    if (child) {
      if (source !== 'startup' && (source !== 'resume' || fastMode.hasExplicit(session.id))) return undefined
      if (started.has(session)) return undefined
      started.add(session)
      fastMode.set(session.id, resolveOpenAICodexSpeedDefault(settings(), 'subagent') === 'fast')
      return undefined
    }
    if (fastMode.hasDefaultProvider) return undefined
    if (source !== 'startup' || started.has(session)) return undefined
    started.add(session)
    if (resolveOpenAICodexSpeedDefault(settings(), 'top-level') === 'fast') fastMode.set(session.id, true)
    return undefined
  }, { global: true })
}
