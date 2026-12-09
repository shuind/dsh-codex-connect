/** SSE parsing and DSH StreamChunk emission for native Responses V2 compaction. */

import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import {
  encodeNativeCompactionCheckpoint,
  isRecord,
  OPENAI_CODEX_NATIVE_COMPACTION_MAX_CHECKPOINT_BYTES,
  type JsonRecord,
} from './checkpoint.ts'

export interface CompactResponse {
  readonly id?: string
  readonly output: readonly unknown[]
  readonly usage?: JsonRecord
}

function usageNumber(record: JsonRecord | undefined, key: string): number {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function compactUsage(raw: JsonRecord | undefined): TokenUsage {
  if (raw === undefined) return { inputTokens: 0, outputTokens: 0 }
  const inputDetails = isRecord(raw['input_tokens_details']) ? raw['input_tokens_details'] : undefined
  const outputDetails = isRecord(raw['output_tokens_details']) ? raw['output_tokens_details'] : undefined
  const inputTokens = usageNumber(raw, 'input_tokens')
  const cacheRead = usageNumber(inputDetails, 'cached_tokens')
  const cacheWrite = usageNumber(inputDetails, 'cache_write_tokens')
  const outputTokens = usageNumber(raw, 'output_tokens')
  const reasoningTokens = usageNumber(outputDetails, 'reasoning_tokens')
  const totalTokens = usageNumber(raw, 'total_tokens')
  return {
    inputTokens: Math.max(0, inputTokens - cacheRead - cacheWrite),
    outputTokens,
    ...(totalTokens > 0 ? { totalTokens } : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

/** Yield a DSH chunk sequence carrying the encoded native compaction checkpoint marker. */
export async function* markerChunks(response: CompactResponse): AsyncGenerator<StreamChunk> {
  const text = encodeNativeCompactionCheckpoint(response.output)
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: compactUsage(response.usage) }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** Parse one native compaction SSE stream and combine retained user turns with the opaque compaction item. */
export async function parseCompactResponse(response: Response, retained: readonly unknown[]): Promise<CompactResponse> {
  if (response.body === null) throw new Error('OpenAI Codex native compaction response had no body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let compaction: unknown
  let compactionCount = 0
  let outputCount = 0
  let responseId: string | undefined
  let usage: JsonRecord | undefined
  let completed = false
  let receivedBytes = 0

  const consumeEvent = (raw: string): void => {
    const data = raw.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (data.length === 0 || data === '[DONE]') return
    const event: unknown = JSON.parse(data)
    if (!isRecord(event)) return
    if (event['type'] === 'response.output_item.done') {
      outputCount += 1
      const item = event['item']
      if (isRecord(item) && item['type'] === 'compaction') {
        compactionCount += 1
        if (compaction === undefined) compaction = item
      }
      return
    }
    if (event['type'] === 'response.failed' || event['type'] === 'error') {
      throw new Error('OpenAI Codex native compaction stream reported failure')
    }
    if (event['type'] !== 'response.completed' && event['type'] !== 'response.done') return
    const terminal = event['response']
    if (completed || !isRecord(terminal) || terminal['status'] !== 'completed') {
      throw new Error('OpenAI Codex native compaction returned an invalid or duplicate terminal event')
    }
    const id = terminal['id']
    if (typeof id !== 'string' || id.length === 0) throw new Error('OpenAI Codex native compaction returned a malformed response id')
    responseId = id
    const rawUsage = terminal['usage']
    if (rawUsage !== undefined && !isRecord(rawUsage)) throw new Error('OpenAI Codex native compaction returned malformed usage')
    usage = rawUsage
    completed = true
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      receivedBytes += value?.byteLength ?? 0
      if (receivedBytes > OPENAI_CODEX_NATIVE_COMPACTION_MAX_CHECKPOINT_BYTES * 4) {
        throw new Error('OpenAI Codex native compaction stream exceeds the local size limit')
      }
      buffer += decoder.decode(value, { stream: !done })
      while (true) {
        const match = /\r?\n\r?\n/u.exec(buffer)
        if (match === null) break
        consumeEvent(buffer.slice(0, match.index))
        buffer = buffer.slice(match.index + match[0].length)
      }
      if (done) break
    }
    if (buffer.trim().length > 0) consumeEvent(buffer)
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  if (!completed) throw new Error('OpenAI Codex native compaction stream ended before response.completed')
  if (compactionCount !== 1 || compaction === undefined) {
    throw new Error(`OpenAI Codex native compaction expected exactly one compaction item, received ${String(compactionCount)} of ${String(outputCount)} output items`)
  }
  return {
    ...(responseId === undefined ? {} : { id: responseId }),
    output: [...retained, compaction],
    ...(usage === undefined ? {} : { usage }),
  }
}
