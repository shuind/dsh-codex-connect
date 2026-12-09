/** Native Codex replay envelope with backwards-compatible reading of legacy pi-ai envelopes. */

import { createHash } from 'node:crypto'
import type { AssistantMessage, ReplayEnvelope } from '@deepseek-ai/dsh-llm'
import { isJsonRecord } from './types.ts'

/** Per-block metadata persisted inside our native replay envelope. */
export type CodexReplayBlock =
  | { type: 'reasoning'; rawItem?: Record<string, unknown> }
  | { type: 'text'; itemId?: string; phase?: 'commentary' | 'final_answer' }
  | { type: 'tool-call'; namespace?: string }

/** Response-level metadata persisted inside our native replay envelope. */
export interface CodexReplayResponse {
  readonly kind: 'codex-native'
  readonly version: 1
  readonly provider: string
  readonly model: string
  readonly responseModel?: string
  readonly responseId?: string
  readonly providerThinkingLevel?: string
  readonly stopReason: 'stop' | 'length' | 'toolUse'
}

/** Validated replay metadata (either native v1 or legacy pi-ai v2). */
export interface ResolvedAssistantReplay {
  readonly sameModel: boolean
  readonly sameProvider: boolean
  readonly providerThinkingLevel?: string
  readonly blocks: readonly CodexReplayBlock[]
}

/** Replace unpaired UTF-16 surrogates so JSON serialization never produces invalid Unicode. */
export function sanitizeSurrogates(text: string): string {
  let result = ''
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += text.slice(i, i + 2)
        i += 1
      } else {
        result += '\ufffd'
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += '\ufffd'
    } else {
      result += text[i]!
    }
  }
  return result
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function parseLegacyTextSignature(signature: string): { itemId?: string; phase?: 'commentary' | 'final_answer' } {
  if (signature.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(signature)
      if (isJsonRecord(parsed) && parsed['v'] === 1 && typeof parsed['id'] === 'string') {
        const phase = parsed['phase'] === 'commentary' || parsed['phase'] === 'final_answer'
          ? parsed['phase']
          : undefined
        return { itemId: parsed['id'], ...(phase === undefined ? {} : { phase }) }
      }
    } catch {
      // Fall back to raw id string.
    }
  }
  return { itemId: signature }
}

/** Create a DSH {@link ReplayEnvelope} from a completed Codex response. */
export function buildCodexReplayEnvelope(input: {
  provider: string
  model: string
  responseModel?: string
  responseId?: string
  providerThinkingLevel?: string
  stopReason: 'stop' | 'length' | 'toolUse'
  blocks: readonly CodexReplayBlock[]
}): ReplayEnvelope {
  const response: CodexReplayResponse = {
    kind: 'codex-native',
    version: 1,
    provider: input.provider,
    model: input.model,
    ...(input.responseModel === undefined ? {} : { responseModel: input.responseModel }),
    ...(input.responseId === undefined ? {} : { responseId: input.responseId }),
    ...(input.providerThinkingLevel === undefined ? {} : { providerThinkingLevel: input.providerThinkingLevel }),
    stopReason: input.stopReason,
  }
  return { response, blocks: [...input.blocks] }
}

function parseNativeEnvelope(
  envelope: Record<string, unknown>,
  rawResponse: Record<string, unknown>,
  message: AssistantMessage,
): { blocks: CodexReplayBlock[]; providerThinkingLevel?: string; model: string; provider: string } | undefined {
  if (rawResponse['version'] !== 1) return undefined
  if (rawResponse['provider'] !== message.source.provider || rawResponse['model'] !== message.source.model) return undefined
  const rawBlocks = envelope['blocks']
  if (!Array.isArray(rawBlocks) || rawBlocks.length !== message.content.length) return undefined
  const blocks: CodexReplayBlock[] = []
  for (let i = 0; i < rawBlocks.length; i += 1) {
    const raw = rawBlocks[i]
    const block = message.content[i]!
    if (!isJsonRecord(raw) || raw['type'] !== block.type) return undefined
    if (raw['type'] === 'reasoning') {
      const rawItem = isJsonRecord(raw['rawItem']) ? raw['rawItem'] : undefined
      blocks.push({ type: 'reasoning', ...(rawItem === undefined ? {} : { rawItem }) })
    } else if (raw['type'] === 'text') {
      const itemId = typeof raw['itemId'] === 'string' ? raw['itemId'] : undefined
      const phase = raw['phase'] === 'commentary' || raw['phase'] === 'final_answer' ? raw['phase'] : undefined
      blocks.push({
        type: 'text',
        ...(itemId === undefined ? {} : { itemId }),
        ...(phase === undefined ? {} : { phase }),
      })
    } else if (raw['type'] === 'tool-call') {
      const namespace = typeof raw['namespace'] === 'string' ? raw['namespace'] : undefined
      blocks.push({ type: 'tool-call', ...(namespace === undefined ? {} : { namespace }) })
    } else {
      return undefined
    }
  }
  const providerThinkingLevel = typeof rawResponse['providerThinkingLevel'] === 'string'
    ? rawResponse['providerThinkingLevel']
    : undefined
  return {
    blocks,
    ...(providerThinkingLevel === undefined ? {} : { providerThinkingLevel }),
    provider: message.source.provider,
    model: message.source.model,
  }
}

function parseLegacyPiAiEnvelope(
  envelope: Record<string, unknown>,
  rawResponse: Record<string, unknown>,
  message: AssistantMessage,
): { blocks: CodexReplayBlock[]; providerThinkingLevel?: string; model: string; provider: string } | undefined {
  if (rawResponse['version'] !== 2 || rawResponse['api'] !== 'openai-codex-responses') return undefined
  if (rawResponse['provider'] !== message.source.provider || rawResponse['model'] !== message.source.model) return undefined
  const rawBlocks = envelope['blocks']
  if (!Array.isArray(rawBlocks) || rawBlocks.length !== message.content.length) return undefined
  const blocks: CodexReplayBlock[] = []
  for (let i = 0; i < rawBlocks.length; i += 1) {
    const raw = rawBlocks[i]
    const block = message.content[i]!
    if (!isJsonRecord(raw) || raw['type'] !== block.type) return undefined
    if (raw['type'] === 'reasoning') {
      let rawItem: Record<string, unknown> | undefined
      if (typeof raw['thinkingSignature'] === 'string' && raw['thinkingSignature'].length > 0) {
        try {
          const parsed: unknown = JSON.parse(raw['thinkingSignature'])
          if (isJsonRecord(parsed)) rawItem = parsed
        } catch {
          rawItem = undefined
        }
      }
      blocks.push({ type: 'reasoning', ...(rawItem === undefined ? {} : { rawItem }) })
    } else if (raw['type'] === 'text') {
      const sig = typeof raw['textSignature'] === 'string' ? parseLegacyTextSignature(raw['textSignature']) : {}
      blocks.push({ type: 'text', ...sig })
    } else if (raw['type'] === 'tool-call') {
      const namespace = typeof raw['namespace'] === 'string' ? raw['namespace'] : undefined
      blocks.push({ type: 'tool-call', ...(namespace === undefined ? {} : { namespace }) })
    } else {
      return undefined
    }
  }
  const providerThinkingLevel = typeof rawResponse['providerThinkingLevel'] === 'string'
    ? rawResponse['providerThinkingLevel']
    : undefined
  return {
    blocks,
    ...(providerThinkingLevel === undefined ? {} : { providerThinkingLevel }),
    provider: message.source.provider,
    model: message.source.model,
  }
}

/** Read and validate replay metadata for one historical assistant message. */
export function resolveAssistantReplay(
  message: AssistantMessage,
  targetProvider: string,
  targetModel: string,
): ResolvedAssistantReplay | undefined {
  const raw = message.source.replayState
  if (!isJsonRecord(raw)) return undefined
  const rawResponse = raw['response']
  if (!isJsonRecord(rawResponse)) return undefined
  const parsed = rawResponse['kind'] === 'codex-native'
    ? parseNativeEnvelope(raw, rawResponse, message)
    : rawResponse['kind'] === 'pi-ai'
      ? parseLegacyPiAiEnvelope(raw, rawResponse, message)
      : undefined
  if (parsed === undefined) return undefined
  const sameProvider = parsed.provider === targetProvider
  return {
    sameProvider,
    sameModel: sameProvider && parsed.model === targetModel,
    ...(parsed.providerThinkingLevel === undefined ? {} : { providerThinkingLevel: parsed.providerThinkingLevel }),
    blocks: parsed.blocks,
  }
}

/** Convert one DSH assistant message into Codex Responses V2 input items (preserving GPT-6.2 invariants). */
export function serializeAssistantMessageToWireItems(
  message: AssistantMessage,
  messageIndex: number,
  targetProvider: string,
  targetModel: string,
): unknown[] {
  const replay = resolveAssistantReplay(message, targetProvider, targetModel)
  const sameModel = replay?.sameModel === true
  const items: unknown[] = []
  let textIndex = 0
  for (let i = 0; i < message.content.length; i += 1) {
    const block = message.content[i]!
    const meta = replay?.blocks[i]
    if (block.type === 'reasoning') {
      if (sameModel && meta?.type === 'reasoning' && meta.rawItem !== undefined) {
        items.push(meta.rawItem)
      }
      continue
    }
    if (block.type === 'text') {
      const rawId = meta?.type === 'text' ? meta.itemId : undefined
      const phase = meta?.type === 'text' ? meta.phase : undefined
      const fallbackId = textIndex === 0 ? `msg_cc_${String(messageIndex)}` : `msg_cc_${String(messageIndex)}_${String(textIndex)}`
      textIndex += 1
      let id = rawId && rawId.length > 0 ? rawId : fallbackId
      if (id.length > 64) id = `msg_${shortHash(id)}`
      items.push({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: sanitizeSurrogates(block.text), annotations: [] }],
        status: 'completed',
        id,
        ...(phase === undefined ? {} : { phase }),
      })
      continue
    }
    if (block.type === 'tool-call') {
      const [callId, itemIdRaw] = block.id.split('|')
      const itemId = sameModel && itemIdRaw !== undefined && itemIdRaw.startsWith('fc_') ? itemIdRaw : undefined
      const namespace = sameModel && meta?.type === 'tool-call' ? meta.namespace : undefined
      items.push({
        type: 'function_call',
        ...(itemId === undefined ? {} : { id: itemId }),
        call_id: callId ?? block.id,
        name: block.name,
        arguments: sanitizeSurrogates(block.arguments),
        status: 'completed',
        ...(namespace === undefined ? {} : { namespace }),
      })
    }
  }
  return items
}
