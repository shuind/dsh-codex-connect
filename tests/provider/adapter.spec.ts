import { describe, expect, it, vi } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, offloadedImageText, requestImageHandleText, textOnlyImageText } from '@deepseek-ai/dsh-llm'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import { createOpenAICodexImageRequestPricing, estimateCodexImageVisualTokens } from '../../src/features/images/inputs/pricing.ts'
import {
  codexBaselineModels,
  createOpenAICodexAdapter,
  openAICodexModelCatalog,
  OPENAI_CODEX_ASTRA_MODEL_ID,
  OPENAI_CODEX_MAX_REQUEST_IMAGE_BYTES,
  OPENAI_CODEX_REQUEST_IMAGE_MAX_BYTES,
  OPENAI_CODEX_REQUEST_IMAGE_PIXEL_BUDGET,
  OPENAI_CODEX_TRANSPORT,
  withOpenAICodexContextWindowOverrides,
  withOpenAICodexModels,
} from '../../src/features/provider/adapter.ts'
import type { OpenAICodexCredentialStore } from '../../src/platform/auth/store.ts'
import { OPENAI_CODEX_PROVIDER } from '../../src/platform/auth/store.ts'
import { Config } from '../../src/index.ts'

describe('Native OpenAI Codex adapter', () => {
  it.each(['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna'])('adds missing %s without duplicating or overwriting native metadata', id => {
    const baseline = codexBaselineModels().filter(model => model.id !== id)
    const patched = withOpenAICodexModels(baseline)
    const fallback = patched.find(model => model.id === id)!
    expect(fallback).toMatchObject({
      id,
      contextWindow: id === 'gpt-6.1-sol' ? 500_000 : 272_000,
      maxTokens: 128_000,
      provider: OPENAI_CODEX_PROVIDER,
      input: ['text', 'image'],
    })
    const native = {
      ...fallback,
      name: 'Native model',
      contextWindow: 300_000,
      maxTokens: 64_000,
      compat: { supportsStrictMode: false },
      thinkingLevelMap: { minimal: 'minimal' as const },
    }
    const result = withOpenAICodexModels([native, ...baseline])
    expect(result.filter(model => model.id === id)).toEqual([{
      ...native,
      thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh', max: 'max' },
    }])
    expect(native.thinkingLevelMap).toEqual({ minimal: 'minimal' })
    const calibratedIds = new Set([OPENAI_CODEX_ASTRA_MODEL_ID, 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-terra'])
    for (const old of baseline.filter(model => !calibratedIds.has(model.id))) {
      expect(result.find(model => model.id === old.id)).toBe(old)
    }
  })

  it('distinguishes an omitted model list from an explicitly empty list', () => {
    expect(Config({}).models.get()).toBeUndefined()
    expect(Config({ models: [] }).models.get()).toEqual([])
  })

  it('exposes the expected request-image constants and auto WebSocket+SSE default transport', () => {
    expect(OPENAI_CODEX_MAX_REQUEST_IMAGE_BYTES).toBe(20 * 1024 * 1024)
    expect(OPENAI_CODEX_REQUEST_IMAGE_PIXEL_BUDGET).toBe(2048 * 2048)
    expect(OPENAI_CODEX_REQUEST_IMAGE_MAX_BYTES).toBe(1024 * 1024)
    expect(OPENAI_CODEX_TRANSPORT).toBe('auto')
  })

  it('extends LlmAdapter directly without pi-ai and reports provider metadata', () => {
    const adapter = createOpenAICodexAdapter({} as OpenAICodexCredentialStore, () => undefined)
    expect(adapter).toBeInstanceOf(LlmAdapter)
    expect(adapter.providerInfo(OPENAI_CODEX_PROVIDER)).toEqual({ id: OPENAI_CODEX_PROVIDER, name: 'OpenAI Codex' })
    expect(adapter.providerRetryPolicy(OPENAI_CODEX_PROVIDER)).toBeDefined()
    expect(adapter.providerRetryPolicy('other')).toBeUndefined()
    adapter.dispose()
  })

  it('filters discovery while keeping a hidden model resolvable', async () => {
    const catalog = openAICodexModelCatalog()
    expect(catalog.length).toBeGreaterThan(2)
    const adapter = createOpenAICodexAdapter(
      {} as OpenAICodexCredentialStore,
      () => undefined,
      { visibleModelIds: () => [catalog[1]!.id, catalog[0]!.id, catalog[1]!.id] },
    )

    const listed = await adapter.listModels(OPENAI_CODEX_PROVIDER)
    expect(listed.map(model => model.id)).toEqual([catalog[0]!.id, catalog[1]!.id])
    await expect(adapter.resolveModel(OPENAI_CODEX_PROVIDER, catalog[2]!.id)).resolves.toMatchObject({
      provider: OPENAI_CODEX_PROVIDER,
      id: catalog[2]!.id,
    })
  })

  it('advertises the full catalog when no visible-model list is configured', async () => {
    const adapter = createOpenAICodexAdapter(
      {} as OpenAICodexCredentialStore,
      () => undefined,
    )
    const listed = await adapter.listModels(OPENAI_CODEX_PROVIDER)
    expect(listed).toHaveLength(openAICodexModelCatalog().length)
    expect(listed).toContainEqual(expect.objectContaining({ id: OPENAI_CODEX_ASTRA_MODEL_ID }))
    await expect(adapter.resolveModel(OPENAI_CODEX_PROVIDER, OPENAI_CODEX_ASTRA_MODEL_ID)).resolves.toMatchObject({
      provider: OPENAI_CODEX_PROVIDER,
      id: OPENAI_CODEX_ASTRA_MODEL_ID,
      systemPromptUpdate: 'in-history',
      toolUpdate: 'in-history',
    })
  })

  it('keeps static Codex discovery independent of credentials and detaches inputModalities', async () => {
    const captureActiveAccount = vi.fn(async () => { throw new Error('catalog must not capture or refresh an account') })
    let visible: readonly string[] | undefined
    const adapter = createOpenAICodexAdapter(
      { captureActiveAccount } as unknown as OpenAICodexCredentialStore,
      () => undefined,
      { visibleModelIds: () => visible },
    )
    const listed = await adapter.listModels(OPENAI_CODEX_PROVIDER)
    expect(listed.map(model => model.id)).toEqual(openAICodexModelCatalog().map(model => model.id))
    expect(listed.every(model => model.provider === OPENAI_CODEX_PROVIDER)).toBe(true)
    const astra = listed.find(model => model.id === OPENAI_CODEX_ASTRA_MODEL_ID)!
    expect(astra.inputModalities).toEqual(['text', 'image'])
    ;(astra.inputModalities as string[]).pop()
    expect((await adapter.listModels(OPENAI_CODEX_PROVIDER)).find(model => model.id === astra.id)!.inputModalities)
      .toEqual(['text', 'image'])
    visible = [listed[1]!.id]
    expect((await adapter.listModels(OPENAI_CODEX_PROVIDER)).map(model => model.id)).toEqual(visible)
    visible = []
    expect(await adapter.listModels(OPENAI_CODEX_PROVIDER)).toEqual([])
    expect(captureActiveAccount).not.toHaveBeenCalled()
  })

  it('resolves every advertised model and prepares its request without accessing credentials', async () => {
    const adapter = createOpenAICodexAdapter({} as OpenAICodexCredentialStore, () => undefined)
    const listed = await adapter.listModels(OPENAI_CODEX_PROVIDER)
    expect(listed).toContainEqual(expect.objectContaining({ id: 'gpt-5.6-luna' }))
    for (const model of listed) {
      await expect(adapter.resolveModel(OPENAI_CODEX_PROVIDER, model.id)).resolves.toMatchObject({ id: model.id })
      await expect(adapter.prepareCall(OPENAI_CODEX_PROVIDER, model.id)).resolves.toMatchObject({ model: { id: model.id } })
    }
    const astra63 = await adapter.resolveModel(OPENAI_CODEX_PROVIDER, 'gpt-6.3-astra')
    expect(astra63.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'persistent'])
    expect(astra63.reasoning?.efforts.find(effort => effort.id === 'persistent')?.name).toBe('Persistent')
    const sol62 = await adapter.resolveModel(OPENAI_CODEX_PROVIDER, 'gpt-6.2-sol')
    expect(sol62.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })
})

describe('context-window overrides', () => {
  it('keeps the advertised catalog when no overrides are configured', () => {
    const baseline = codexBaselineModels()
    const unchanged = withOpenAICodexContextWindowOverrides(baseline, {})
    expect(unchanged).toHaveLength(baseline.length)
    for (const model of unchanged) {
      expect(model.contextWindow).toBe(baseline.find(entry => entry.id === model.id)?.contextWindow)
    }
  })

  it('replaces only the configured model context windows without mutating baseline models', () => {
    const baseline = codexBaselineModels()
    const target = baseline.find(model => model.id.includes('gpt-5.6')) ?? baseline[0]!
    const other = baseline.find(model => model.id !== target.id)!
    const overridden = withOpenAICodexContextWindowOverrides(baseline, { [target.id]: 350_000 })

    expect(overridden.find(model => model.id === target.id)?.contextWindow).toBe(350_000)
    expect(overridden.find(model => model.id === other.id)?.contextWindow).toBe(other.contextWindow)
    expect(baseline.find(model => model.id === target.id)?.contextWindow).toBe(target.contextWindow)
  })

  it('accepts a contextWindowOverrides and transport config section', () => {
    expect(Config({ contextWindowOverrides: { 'gpt-5.6-sol': 350_000 } }).contextWindowOverrides.get())
      .toEqual({ 'gpt-5.6-sol': 350_000 })
    expect(Config({}).contextWindowOverrides.get()).toBeUndefined()
    expect(Config({ transport: 'websocket' }).transport.get()).toBe('websocket')
    expect(Config({ transport: 'sse' }).transport.get()).toBe('sse')
    expect(Config({}).transport.get()).toBeUndefined()
  })

  it('refreshes resolved budgets without changing an already prepared call', async () => {
    const target = 'gpt-5.6-sol'
    let overrides: Record<string, number> | undefined = { [target]: 350_000 }
    const adapter = createOpenAICodexAdapter({} as OpenAICodexCredentialStore, () => undefined, {
      contextWindowOverrides: () => overrides,
    })
    const first = await adapter.prepareCall(OPENAI_CODEX_PROVIDER, target)
    expect(first.model.context?.contextWindow).toBe(350_000)
    overrides[target] = 300_000
    const next = await adapter.prepareCall(OPENAI_CODEX_PROVIDER, target)
    expect(next.model.context?.contextWindow).toBe(300_000)
    expect(first.model.context?.contextWindow).toBe(350_000)
    overrides = undefined
    const baseline = codexBaselineModels().find(model => model.id === target)!
    expect((await adapter.resolveModel(OPENAI_CODEX_PROVIDER, target)).context?.contextWindow).toBe(baseline.contextWindow)
  })

  it('reports unknown catalog ids instead of silently ignoring the override', () => {
    expect(() => withOpenAICodexContextWindowOverrides(codexBaselineModels(), { 'misspelled-model': 300_000 }))
      .toThrow('unknown model id "misspelled-model"')
  })

  it('prices retained, offloaded, and text-only image occurrences synchronously for DSH token metering', () => {
    const adapter = createOpenAICodexAdapter({} as OpenAICodexCredentialStore, () => undefined)
    expect(adapter.imageRequestPricing('other-provider', 'gpt-6.3-astra')).toBeUndefined()
    expect(adapter.imageRequestPricing(OPENAI_CODEX_PROVIDER, 'unknown-model')).toBeUndefined()

    const pricing = adapter.imageRequestPricing(OPENAI_CODEX_PROVIDER, 'gpt-6.3-astra')
    expect(pricing).toBeDefined()
    const retained: ImageBlock = {
      type: 'image',
      attachment: {
        attachmentId: AttachmentId(`sha256:${'1'.repeat(64)}`),
        name: 'screen.png',
        mediaType: 'image/png',
        bytes: 120_000,
        width: 1024,
        height: 1024,
      },
    }
    const offloaded: ImageBlock = {
      type: 'image',
      attachment: {
        attachmentId: AttachmentId(`sha256:${'2'.repeat(64)}`),
        name: 'old.png',
        mediaType: 'image/png',
        bytes: 80_000,
        width: 512,
        height: 512,
      },
      offloaded: true,
    }
    const prices = pricing!.priceImages([retained, offloaded])
    expect(prices).toEqual([
      {
        visualTokens: 765,
        text: requestImageHandleText(retained.attachment, { width: 1024, height: 1024 }, undefined),
      },
      {
        visualTokens: 0,
        text: offloadedImageText(offloaded.attachment, undefined),
      },
    ])
    expect(estimateCodexImageVisualTokens(512, 512)).toBe(255)
    expect(estimateCodexImageVisualTokens(4096, 2048)).toBe(1105)

    const textOnly = createOpenAICodexImageRequestPricing(false, OPENAI_CODEX_REQUEST_IMAGE_PIXEL_BUDGET)
    expect(textOnly.priceImages([retained])).toEqual([
      { visualTokens: 0, text: textOnlyImageText(retained.attachment) },
    ])
  })
})
