/** Native Codex model catalog shared by the runtime adapter, settings, and standalone diagnostics. */

import type { OpenAICodexModelCatalogEntry, OpenAICodexReasoningEffort } from '../../shared/models.ts'
import { openAICodexContextLimit, sortOpenAICodexModels } from '../../shared/models.ts'
import { OPENAI_CODEX_PROVIDER } from '../../platform/auth/store.ts'
import { DEFAULT_CODEX_BASE_URL } from './wire/headers.ts'
import type { CodexModelCompat, CodexModelSpec, CodexTransportMode } from './wire/types.ts'

/** Official Codex Astra model id. */
export const OPENAI_CODEX_ASTRA_MODEL_ID = 'gpt-6-astra'

/** Default transport: persistent WebSocket pool with incremental continuation and automatic SSE fallback. */
export const OPENAI_CODEX_TRANSPORT: CodexTransportMode = 'auto'

const GPT56_THINKING_MAP: Readonly<Partial<Record<OpenAICodexReasoningEffort, string | null>>> = Object.freeze({
  off: null,
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
})

const GPT6_THINKING_MAP: Readonly<Partial<Record<OpenAICodexReasoningEffort, string | null>>> = Object.freeze({
  off: null,
  minimal: null,
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
})

// Official Codex translates local "persistent" to wire effort "disabled" on GPT-6.3 Astra.
const GPT63_ASTRA_THINKING_MAP: Readonly<Partial<Record<OpenAICodexReasoningEffort, string | null>>> = Object.freeze({
  ...GPT6_THINKING_MAP,
  persistent: 'disabled',
})

const GPT56_COMPAT: CodexModelCompat = Object.freeze({
  supportsStrictMode: true,
  supportsOpenAIGrammarTools: true,
  supportsAdditionalTools: true,
  supportsToolSearch: true,
  supportsMidConvoSystemMessages: true,
  supportsMidConvoEffort: false,
  supportsMaxOutputTokens: true,
})

const GPT6_COMPAT: CodexModelCompat = Object.freeze({
  ...GPT56_COMPAT,
  supportsMidConvoEffort: true,
})

const GPT63_ASTRA_COMPAT: CodexModelCompat = Object.freeze({
  ...GPT6_COMPAT,
  supportsAudioInput: true,
})

function spec(
  id: string,
  name: string,
  contextWindow: number,
  thinkingLevelMap: Readonly<Partial<Record<OpenAICodexReasoningEffort, string | null>>>,
  compat: CodexModelCompat,
): CodexModelSpec {
  return Object.freeze({
    id,
    name,
    provider: OPENAI_CODEX_PROVIDER,
    baseUrl: DEFAULT_CODEX_BASE_URL,
    reasoning: true,
    input: ['text', 'image'] as const,
    contextWindow,
    maxTokens: 128_000,
    thinkingLevelMap,
    compat,
  })
}

const BASE_MODELS: readonly CodexModelSpec[] = Object.freeze(sortOpenAICodexModels([
  spec('gpt-6.3-astra', 'GPT-6.3-Astra', 272_000, GPT63_ASTRA_THINKING_MAP, GPT63_ASTRA_COMPAT),
  spec('gpt-6.2-astra', 'GPT-6.2-Astra', 272_000, GPT6_THINKING_MAP, GPT6_COMPAT),
  spec('gpt-6.2-sol', 'GPT-6.2-Sol', 500_000, GPT6_THINKING_MAP, GPT6_COMPAT),
  spec('gpt-6.1-sol', 'GPT-6.1-Sol', 500_000, GPT6_THINKING_MAP, GPT6_COMPAT),
  spec('gpt-6.1-terra', 'GPT-6.1 Terra', 500_000, GPT6_THINKING_MAP, GPT6_COMPAT),
  spec('gpt-6-astra', 'GPT-6-Astra', 272_000, GPT6_THINKING_MAP, GPT6_COMPAT),
  spec('gpt-6-sol', 'GPT-6-Sol', 272_000, GPT6_THINKING_MAP, GPT6_COMPAT),
  spec('gpt-6-luna', 'GPT-6-Luna', 272_000, GPT6_THINKING_MAP, GPT6_COMPAT),
  spec('gpt-5.6-sol', 'GPT-5.6 Sol', 272_000, GPT56_THINKING_MAP, GPT56_COMPAT),
  spec('gpt-5.6-terra', 'GPT-5.6 Terra', 272_000, GPT56_THINKING_MAP, GPT56_COMPAT),
  spec('gpt-5.6-luna', 'GPT-5.6 Luna', 272_000, GPT56_THINKING_MAP, GPT56_COMPAT),
]))

/** Return a detached list of native Codex model specs ordered strongest-to-lightest. */
export function codexBaselineModels(): CodexModelSpec[] {
  return BASE_MODELS.map(model => ({
    ...model,
    input: [...model.input],
    ...(model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: { ...model.thinkingLevelMap } }),
    ...(model.compat === undefined ? {} : { compat: { ...model.compat } }),
  }))
}

/** Merge calibrated Codex defaults onto a baseline model list without overwriting native metadata. */
export function withOpenAICodexModels(
  models: readonly CodexModelSpec[],
): CodexModelSpec[] {
  const byId = new Map<string, CodexModelSpec>()
  for (const model of models) byId.set(model.id, model)
  for (const builtin of BASE_MODELS) {
    const existing = byId.get(builtin.id)
    if (existing === undefined) {
      byId.set(builtin.id, { ...builtin, input: [...builtin.input] })
    } else if (builtin.compat?.supportsMidConvoEffort === true) {
      const persistent = builtin.thinkingLevelMap?.persistent
      byId.set(builtin.id, {
        ...existing,
        thinkingLevelMap: {
          ...existing.thinkingLevelMap,
          off: null,
          minimal: null,
          xhigh: 'xhigh',
          max: 'max',
          ...(persistent === undefined ? {} : { persistent }),
        },
      })
    }
  }
  return sortOpenAICodexModels([...byId.values()])
}

/** Return a detached copy of the effective Codex model catalog with context ceilings. */
export function openAICodexModelCatalog(models: readonly CodexModelSpec[] = BASE_MODELS): readonly OpenAICodexModelCatalogEntry[] {
  return models.map(model => ({
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    ...openAICodexContextLimit(model.id, model.contextWindow),
  }))
}
