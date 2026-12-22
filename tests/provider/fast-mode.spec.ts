import { describe, expect, it } from 'vitest'
import { codexBaselineModels } from '../../src/features/provider/adapter.ts'
import { buildCodexWirePayload } from '../../src/features/provider/wire/request.ts'
import {
  FastModeRegistry,
  OPENAI_CODEX_FAST_MODE_MAX_SESSION_ID_LENGTH,
} from '../../src/features/provider/speed/fast-mode.ts'
import { projectOpenAICodexSpeedPayload } from '../../src/shared/models.ts'
import { OPENAI_CODEX_PROVIDER } from '../../src/platform/auth/store.ts'

describe('OpenAI Codex Fast Mode registry', () => {
  it('defaults off, isolates sessions, deletes on disable, and evicts oldest safely', () => {
    const registry = new FastModeRegistry(2)
    expect(registry.isEnabled('a')).toBe(false)
    registry.set('a', true)
    registry.set('b', true)
    expect(registry.isEnabled('a')).toBe(true)
    expect(registry.isEnabled('other')).toBe(false)
    registry.set('c', true)
    expect(registry.isEnabled('a')).toBe(true)
    expect(registry.isEnabled('b')).toBe(false)
    expect(registry.isEnabled('c')).toBe(true)
    registry.set('a', false)
    expect(registry.isEnabled('a')).toBe(false)
    expect(registry.size).toBe(1)
    expect(new FastModeRegistry().isEnabled('a')).toBe(false)
  })

  it('rejects empty, non-string, and overlong opaque session ids', () => {
    const registry = new FastModeRegistry()
    expect(registry.isEnabled('')).toBe(false)
    expect(registry.isEnabled('   ')).toBe(false)
    expect(registry.isEnabled(undefined)).toBe(false)
    expect(() => registry.set('', true)).toThrow(TypeError)
    expect(() => registry.set('x'.repeat(OPENAI_CODEX_FAST_MODE_MAX_SESSION_ID_LENGTH + 1), true)).toThrow(TypeError)
  })

  it('inherits a live default for untouched sessions while retaining explicit false overrides', () => {
    let defaultFast = false
    const registry = new FastModeRegistry(4, () => defaultFast)
    expect(registry.hasDefaultProvider).toBe(true)
    expect(registry.isEnabled('untouched')).toBe(false)
    defaultFast = true
    expect(registry.isEnabled('untouched')).toBe(true)
    expect(registry.hasExplicit('untouched')).toBe(false)
    registry.set('subagent', false)
    expect(registry.hasExplicit('subagent')).toBe(true)
    expect(registry.isEnabled('subagent')).toBe(false)
    defaultFast = false
    expect(registry.isEnabled('untouched')).toBe(false)
    registry.set('pinned-on', true)
    expect(registry.isEnabled('pinned-on')).toBe(true)
  })
})

describe('OpenAI Codex Fast Mode wire projection', () => {
  it('adds service_tier priority only for fast OpenAI Codex payloads and strips it in standard mode', async () => {
    const model = codexBaselineModels().find(entry => entry.id === 'gpt-6.2-sol')!
    const request = {
      provider: OPENAI_CODEX_PROVIDER,
      model: model.id,
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
    }
    const standard = await buildCodexWirePayload({ model, request, speedMode: 'standard' })
    expect(standard.service_tier).toBeUndefined()

    const fast = await buildCodexWirePayload({ model, request, speedMode: 'fast', reasoningEffort: 'max' })
    expect(fast).toMatchObject({
      model: 'gpt-6.2-sol',
      reasoning: { effort: 'max' },
      service_tier: 'priority',
    })

    expect(projectOpenAICodexSpeedPayload(fast, OPENAI_CODEX_PROVIDER, model.id, 'standard'))
      .not.toHaveProperty('service_tier')
  })

  it('does not inject priority for a different provider', () => {
    const payload = { model: 'gpt-5', input: [] }
    expect(projectOpenAICodexSpeedPayload(payload, 'other-provider', 'gpt-5', 'fast')).toBe(payload)
  })
})
