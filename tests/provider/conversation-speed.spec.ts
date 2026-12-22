import { expect, it, vi } from 'vitest'
import { ConversationSpeedRegistry, createConversationSpeedRegistry } from '../../src/features/provider/speed/conversation-speed.ts'
import { createTopLevelSpeedPreference, registerOpenAICodexFastModeDefaults } from '../../src/features/provider/speed/fast-mode-defaults.ts'
import { OPENAI_CODEX_SETTINGS_NAMESPACE } from '../../src/shared/settings.ts'
import type { OpenAICodexSettingsConfig } from '../../src/shared/settings.ts'
import { httpRouteTestContext } from '../support/http-route-test-context.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import Sessions, { Session as SessionClass } from '@deepseek-ai/dsh-session-store'
import type { ConversationSpeedScope } from '../../src/features/provider/speed/conversation-speed.ts'

const scope: ConversationSpeedScope = {
  workspace: 'fixture-workspace',
  accountKey: 'acct_' + 'a'.repeat(43),
  provider: 'openai-codex',
  model: 'gpt-6.2-sol',
}

function choose(
  registry: ConversationSpeedRegistry,
  mode: 'standard' | 'fast',
  currentScope = scope,
  session = 'session',
) {
  const state = registry.readSpeed(session, currentScope)
  return registry.selectSpeed(session, currentScope, state.generation, state.revision, mode)
}

it('starts Standard and switches cleanly between Standard and Fast', () => {
  const registry = new ConversationSpeedRegistry()
  expect(registry.readSpeed('session', scope)).toMatchObject({ mode: 'standard', model: 'gpt-6.2-sol' })
  expect(choose(registry, 'fast').mode).toBe('fast')
  expect(registry.isEnabled('session')).toBe(true)
  expect(registry.requestSpeed('session', scope)).toBe('fast')
  expect(choose(registry, 'standard').mode).toBe('standard')
  expect(registry.isEnabled('session')).toBe(false)
  expect(registry.requestSpeed('session', scope)).toBe('standard')
})

it('preserves an explicitly enabled Fast choice across model and account changes', () => {
  const registry = new ConversationSpeedRegistry()
  const before = { ...scope, workspace: registry.workspaceFor('session') }
  const old = choose(registry, 'fast', before)
  expect(registry.readSpeed('session', { ...before, model: 'gpt-6.2-astra' }).mode).toBe('fast')
  registry.invalidateAccountSelections()
  const after = { ...scope, workspace: registry.workspaceFor('session') }
  expect(() => registry.selectSpeed('session', after, old.generation, old.revision, 'standard')).toThrow('SPEED_SELECTION_STALE')
  expect(registry.readSpeed('session', after).mode).toBe('fast')
  expect(registry.isEnabled('session')).toBe(true)
})

it('ignores a foreign Session incarnation with the same id and advances workspace on live model selection', async () => {
  const { ctx } = httpRouteTestContext()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(Sessions)
  const data = await ctx.sessionData.create(SessionId('native-speed'))
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  const leave = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  ctx.effect(() => () => { leave(); void data.close() })
  const registry = createConversationSpeedRegistry(ctx)
  const before = { ...scope, workspace: registry.workspaceFor(session.id) }
  const selected = choose(registry, 'fast', before, session.id)

  const foreignData = await ctx.sessionData.create(SessionId('native-speed'))
  const foreign = SessionClass.fromData(foreignData, { mode: 'create' })
  ctx.emit('session/event', foreign, { type: 'model/selection', seq: 1 } as SessionEvent)
  await foreignData.close()
  expect(registry.workspaceFor(session.id)).toBe(before.workspace)

  session.append('model/selection', { provider: 'openai-codex', model: 'gpt-6.2-astra' })
  const after = { ...scope, workspace: registry.workspaceFor(session.id) }
  expect(after.workspace).not.toBe(before.workspace)
  expect(() => registry.selectSpeed(session.id, after, selected.generation, selected.revision, 'standard')).toThrow('SPEED_SELECTION_STALE')
  expect(registry.readSpeed(session.id, after).mode).toBe('fast')
})

it('rejects stale generations after bounded control eviction or duplicate mutations', () => {
  const bounded = new ConversationSpeedRegistry(1)
  const old = choose(bounded, 'fast')
  bounded.readSpeed('other', scope)
  expect(() => bounded.selectSpeed('session', scope, old.generation, old.revision, 'standard')).toThrow('SPEED_SELECTION_STALE')
  expect(bounded.readSpeed('session', scope).generation).not.toBe(old.generation)

  const registry = new ConversationSpeedRegistry()
  const initial = registry.readSpeed('session', scope)
  registry.selectSpeed('session', scope, initial.generation, initial.revision, 'fast')
  expect(() => registry.selectSpeed('session', scope, initial.generation, initial.revision, 'standard')).toThrow('SPEED_SELECTION_STALE')
  expect(registry.requestSpeed('session', scope)).toBe('fast')
})

it('persists sticky top-level Fast Mode choices for untouched/restarted sessions while keeping subagents independent', async () => {
  const { ctx } = httpRouteTestContext()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(Sessions)

  const mainData = await ctx.sessionData.create(SessionId('main-session'))
  const mainSession = ctx.sessions.prepare(mainData, { mode: 'create' })
  await mainData.flush()
  const leaveMain = ctx.sessions.enter(mainSession)
  ctx.sessions.announce(mainSession)

  const childData = await ctx.sessionData.create(SessionId('subagent-session'), { origin: 'subagent' })
  const childSession = ctx.sessions.prepare(childData, { mode: 'create' })
  await childData.flush()
  const leaveChild = ctx.sessions.enter(childSession)
  ctx.sessions.announce(childSession)

  ctx.effect(() => () => {
    leaveChild(); leaveMain()
    void childData.close(); void mainData.close()
  })

  const stored: Pick<OpenAICodexSettingsConfig, 'enableNewSessionFastMode' | 'enableNewSubagentFastMode' | 'newSessionSpeedMode' | 'newSubagentSpeedMode'> = {
    enableNewSessionFastMode: false,
    enableNewSubagentFastMode: false,
    newSessionSpeedMode: 'standard',
    newSubagentSpeedMode: undefined,
  }
  const mutate = vi.fn(async (_ns: string, ops: ReadonlyArray<{ op: string; path: readonly string[]; value?: unknown }>) => {
    for (const op of ops) {
      const key = op.path[0]
      if (key === 'enableNewSessionFastMode' && typeof op.value === 'boolean') stored.enableNewSessionFastMode = op.value
      if (key === 'newSessionSpeedMode') stored.newSessionSpeedMode = op.value === null ? undefined : op.value as 'standard' | 'fast'
    }
  })
  ctx.provide('settings', {
    writable: true,
    describe: () => [{ ns: OPENAI_CODEX_SETTINGS_NAMESPACE }],
    mutate,
  } as never)

  let registry!: ConversationSpeedRegistry
  const pref = createTopLevelSpeedPreference(ctx, () => ({ ...stored }), () => { registry.invalidateUntouchedControls() })
  registry = createConversationSpeedRegistry(ctx, pref.isFast)
  registerOpenAICodexFastModeDefaults(ctx, registry, () => ({ ...stored }))

  // Untouched main session starts standard; cached control exists before the toggle.
  const untouchedBefore = registry.readSpeed('untouched-main', scope)
  expect(untouchedBefore.mode).toBe('standard')

  // Toggling in main-session persists settings and updates untouched sessions immediately.
  choose(registry, 'fast', scope, mainSession.id)
  await pref.rememberSelection(mainSession.id, 'fast')
  expect(mutate).toHaveBeenCalledWith(OPENAI_CODEX_SETTINGS_NAMESPACE, [
    { op: 'set', path: ['newSessionSpeedMode'], value: null },
    { op: 'set', path: ['enableNewSessionFastMode'], value: true },
  ])
  expect(stored.enableNewSessionFastMode).toBe(true)
  expect(stored.newSessionSpeedMode).toBeUndefined()
  expect(() => registry.selectSpeed('untouched-main', scope, untouchedBefore.generation, untouchedBefore.revision, 'fast')).toThrow('SPEED_SELECTION_STALE')
  expect(registry.readSpeed('untouched-main', scope).mode).toBe('fast')
  expect(registry.isEnabled('brand-new-main')).toBe(true)

  // Subagent stays isolated at standard even while top-level Fast Mode is enabled.
  ctx.emit('agent/created', { agent: { session: childSession }, source: 'startup' } as never)
  expect(registry.isEnabled(childSession.id)).toBe(false)

  // Manually toggling inside a subagent session does NOT overwrite the top-level persisted default.
  choose(registry, 'fast', scope, childSession.id)
  await pref.rememberSelection(childSession.id, 'fast')
  expect(mutate).toHaveBeenCalledTimes(1)
  expect(registry.isEnabled(childSession.id)).toBe(true)

  // Switching top-level back to standard persists false, keeps explicitly-set mainSession pinned at fast,
  // and updates untouched/new sessions to standard.
  choose(registry, 'standard', scope, 'other-main')
  await pref.rememberSelection('other-main', 'standard')
  expect(stored.enableNewSessionFastMode).toBe(false)
  expect(registry.isEnabled('brand-new-main')).toBe(false)
  expect(registry.isEnabled(mainSession.id)).toBe(true)

  // Simulated restart: fresh registry restores the persisted top-level choice and re-pins resumed subagents.
  stored.enableNewSessionFastMode = true
  const afterRestart = createConversationSpeedRegistry(ctx, () => stored.enableNewSessionFastMode)
  registerOpenAICodexFastModeDefaults(ctx, afterRestart, () => ({ ...stored }))
  expect(afterRestart.isEnabled(mainSession.id)).toBe(true)
  expect(afterRestart.isEnabled('brand-new-after-restart')).toBe(true)
  ctx.emit('agent/created', { agent: { session: childSession }, source: 'resume' } as never)
  expect(afterRestart.isEnabled(childSession.id)).toBe(false)
})
