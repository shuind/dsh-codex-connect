/** Credential-free model discovery using the installed Host adapter's reasoning metadata. */
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { openAICodexModelCatalog } from './model-catalog.ts'
import type { OpenAICodexModelCatalogEntry } from '../../shared/models.ts'
import { OPENAI_CODEX_PROVIDER } from '../../platform/auth/store.ts'

/** Project actual supported efforts without guessing per-model capabilities or reading credentials. */
export async function resolveOpenAICodexModelCatalog(adapter: Pick<LlmAdapter, 'resolveModel'>): Promise<OpenAICodexModelCatalogEntry[]> {
  return Promise.all(openAICodexModelCatalog().map(async entry => {
    const model = await adapter.resolveModel(OPENAI_CODEX_PROVIDER, entry.id)
    return {
      ...entry,
      ...(model.reasoning === undefined ? {} : {
        reasoning: {
          efforts: model.reasoning.efforts.map(effort => ({ id: effort.id, name: effort.name })),
          ...(model.reasoning.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort }),
        },
      }),
    }
  }))
}
