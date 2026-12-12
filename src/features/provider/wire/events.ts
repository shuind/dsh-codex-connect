/** Translate Codex Responses V2 stream events (WS or SSE) directly into DSH StreamChunks. */

import { createHash } from 'node:crypto'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  LlmError,
  ToolCallId,
  type FinishReason,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { parseCodexStreamErrorEvent } from './headers.ts'
import { buildCodexReplayEnvelope, sanitizeSurrogates, type CodexReplayBlock } from './replay.ts'
import { CodexWireError, isJsonRecord, type CodexModelSpec } from './types.ts'

/** Final turn summary extracted alongside streamed chunks (used for WS continuation state). */
export interface CodexCompletedTurn {
  readonly responseId?: string
  readonly responseModel?: string
  readonly wireItems: readonly unknown[]
}

interface ReasoningSlot {
  readonly kind: 'reasoning'
  readonly blockIndex: number
  text: string
  itemId?: string
  rawItem?: Record<string, unknown>
}

interface TextSlot {
  readonly kind: 'text'
  readonly blockIndex: number
  text: string
  itemId?: string
  phase?: 'commentary' | 'final_answer'
}

interface ToolCallSlot {
  readonly kind: 'tool-call'
  readonly blockIndex: number
  readonly id: ToolCallId
  readonly callId: string
  readonly itemId?: string
  readonly name: string
  readonly namespace?: string
  readonly customPatch: boolean
  argumentsText: string
  patchInput?: string
  finished: boolean
}

type ActiveSlot = ReasoningSlot | TextSlot | ToolCallSlot

function nonNegNumber(record: Record<string, unknown> | undefined, key: string): number {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function mapUsage(raw: Record<string, unknown> | undefined): TokenUsage {
  if (raw === undefined) return { inputTokens: 0, outputTokens: 0 }
  const inputDetails = isJsonRecord(raw['input_tokens_details']) ? raw['input_tokens_details'] : undefined
  const outputDetails = isJsonRecord(raw['output_tokens_details']) ? raw['output_tokens_details'] : undefined
  const totalIn = nonNegNumber(raw, 'input_tokens')
  const cacheRead = nonNegNumber(inputDetails, 'cached_tokens')
  const cacheWrite = nonNegNumber(inputDetails, 'cache_write_tokens')
  const outputTokens = nonNegNumber(raw, 'output_tokens')
  const reasoningTokens = nonNegNumber(outputDetails, 'reasoning_tokens')
  const totalTokens = nonNegNumber(raw, 'total_tokens')
  return {
    inputTokens: Math.max(0, totalIn - cacheRead - cacheWrite),
    outputTokens,
    ...(totalTokens > 0 ? { totalTokens } : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

function validateJsonObjectArgs(name: string, rawArgs: string): string {
  const text = rawArgs.trim().length === 0 ? '{}' : rawArgs
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new LlmError(`Tool call "${name}": invalid JSON arguments (${detail})`, 'MALFORMED_RESPONSE', { cause: error })
  }
  if (!isJsonRecord(parsed)) {
    throw new LlmError(`Tool call "${name}": tool arguments must decode to a JSON object`, 'MALFORMED_RESPONSE')
  }
  return text
}

/**
 * Consume a stream of decoded Responses V2 JSON events and yield DSH {@link StreamChunk}s.
 * Records exact replay items on `onCompleted` so WebSocket continuation stays bit-exact.
 */
export async function* translateCodexEvents(
  events: AsyncIterable<Record<string, unknown>>,
  options: {
    readonly model: CodexModelSpec
    readonly providerThinkingLevel?: string
    readonly onEvent?: (event: Record<string, unknown>) => void | Promise<void>
    readonly onCompleted?: (turn: CodexCompletedTurn) => void
  },
): AsyncGenerator<StreamChunk> {
  const { model, providerThinkingLevel, onEvent, onCompleted } = options
  const slotsByOutputIndex = new Map<number, ActiveSlot>()
  const replayBlocks: CodexReplayBlock[] = []
  const wireItemsByBlockIndex: Array<unknown> = []
  const reasoningById = new Map<string, { blockIndex: number; slot: ReasoningSlot }>()
  const toolSlots: ToolCallSlot[] = []
  let nextBlockIndex = 0
  let responseId: string | undefined
  let responseModel: string | undefined
  let terminalResponse: Record<string, unknown> | undefined
  let sawTerminal = false
  let textOutputCount = 0

  const openSlot = (outputIndex: number, item: Record<string, unknown>): { slot: ActiveSlot; start: StreamChunk } | undefined => {
    const itemType = item['type']
    if (itemType === 'reasoning') {
      const blockIndex = nextBlockIndex
      nextBlockIndex += 1
      const itemId = typeof item['id'] === 'string' ? item['id'] : undefined
      const slot: ReasoningSlot = { kind: 'reasoning', blockIndex, text: '', ...(itemId === undefined ? {} : { itemId }) }
      slotsByOutputIndex.set(outputIndex, slot)
      replayBlocks[blockIndex] = { type: 'reasoning' }
      if (itemId !== undefined) reasoningById.set(itemId, { blockIndex, slot })
      return { slot, start: { type: 'block-start', index: blockIndex, blockType: 'reasoning' } }
    }
    if (itemType === 'message') {
      const blockIndex = nextBlockIndex
      nextBlockIndex += 1
      const itemId = typeof item['id'] === 'string' ? item['id'] : undefined
      const phase = item['phase'] === 'commentary' || item['phase'] === 'final_answer' ? item['phase'] : undefined
      const slot: TextSlot = {
        kind: 'text',
        blockIndex,
        text: '',
        ...(itemId === undefined ? {} : { itemId }),
        ...(phase === undefined ? {} : { phase }),
      }
      slotsByOutputIndex.set(outputIndex, slot)
      replayBlocks[blockIndex] = {
        type: 'text',
        ...(itemId === undefined ? {} : { itemId }),
        ...(phase === undefined ? {} : { phase }),
      }
      return { slot, start: { type: 'block-start', index: blockIndex, blockType: 'text' } }
    }
    // Harness can replace the apply_patch function with a raw grammar tool on SSE.
    const customPatch = itemType === 'custom_tool_call' && item['name'] === 'apply_patch'
    if (itemType === 'function_call' || customPatch) {
      const blockIndex = nextBlockIndex
      nextBlockIndex += 1
      const callId = typeof item['call_id'] === 'string' && item['call_id'].length > 0
        ? item['call_id']
        : `call_${String(blockIndex)}`
      const itemId = typeof item['id'] === 'string' && item['id'].length > 0 ? item['id'] : undefined
      const compositeId = ToolCallId(itemId === undefined ? callId : `${callId}|${itemId}`)
      const name = typeof item['name'] === 'string' ? item['name'] : ''
      const namespace = typeof item['namespace'] === 'string' ? item['namespace'] : undefined
      const initialArgs = typeof item['arguments'] === 'string' ? item['arguments'] : ''
      const slot: ToolCallSlot = {
        kind: 'tool-call',
        blockIndex,
        id: compositeId,
        callId,
        ...(itemId === undefined ? {} : { itemId }),
        name,
        ...(namespace === undefined ? {} : { namespace }),
        customPatch,
        argumentsText: customPatch ? '' : initialArgs,
        ...(customPatch && typeof item['input'] === 'string' ? { patchInput: item['input'] } : {}),
        finished: false,
      }
      slotsByOutputIndex.set(outputIndex, slot)
      toolSlots.push(slot)
      replayBlocks[blockIndex] = { type: 'tool-call', ...(namespace === undefined ? {} : { namespace }) }
      return { slot, start: { type: 'block-start', index: blockIndex, blockType: 'tool-call' } }
    }
    return undefined
  }

  for await (const event of events) {
    if (onEvent !== undefined) await onEvent(event)
    const type = typeof event['type'] === 'string' ? event['type'] : ''

    if (type === 'response.created') {
      const resp = isJsonRecord(event['response']) ? event['response'] : undefined
      if (typeof resp?.['id'] === 'string' && resp['id'].length > 0) responseId = resp['id']
      if (typeof resp?.['model'] === 'string' && resp['model'].length > 0) responseModel = resp['model']
      continue
    }

    if (type === 'response.output_item.added') {
      const outputIndex = typeof event['output_index'] === 'number' ? event['output_index'] : nextBlockIndex
      const item = isJsonRecord(event['item']) ? event['item'] : undefined
      if (item !== undefined && !slotsByOutputIndex.has(outputIndex)) {
        const opened = openSlot(outputIndex, item)
        if (opened !== undefined) yield opened.start
      }
      continue
    }

    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      const outputIndex = typeof event['output_index'] === 'number' ? event['output_index'] : -1
      const delta = typeof event['delta'] === 'string' ? event['delta'] : ''
      const slot = slotsByOutputIndex.get(outputIndex)
      if (slot?.kind === 'reasoning' && delta.length > 0) {
        slot.text += delta
        yield { type: 'reasoning-delta', index: slot.blockIndex, text: delta }
      }
      continue
    }

    if (type === 'response.reasoning_summary_part.done') {
      const outputIndex = typeof event['output_index'] === 'number' ? event['output_index'] : -1
      const slot = slotsByOutputIndex.get(outputIndex)
      if (slot?.kind === 'reasoning' && slot.text.length > 0) {
        slot.text += '\n\n'
        yield { type: 'reasoning-delta', index: slot.blockIndex, text: '\n\n' }
      }
      continue
    }

    if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
      const outputIndex = typeof event['output_index'] === 'number' ? event['output_index'] : -1
      const delta = typeof event['delta'] === 'string' ? event['delta'] : ''
      const slot = slotsByOutputIndex.get(outputIndex)
      if (slot?.kind === 'text' && delta.length > 0) {
        slot.text += delta
        yield { type: 'text-delta', index: slot.blockIndex, text: delta }
      }
      continue
    }

    const isPatchDelta = type === 'response.custom_tool_call_input.delta'
    if (type === 'response.function_call_arguments.delta' || isPatchDelta) {
      const outputIndex = typeof event['output_index'] === 'number' ? event['output_index'] : -1
      const delta = typeof event['delta'] === 'string' ? event['delta'] : ''
      const slot = slotsByOutputIndex.get(outputIndex)
      if (slot?.kind === 'tool-call' && slot.customPatch === isPatchDelta && delta.length > 0) {
        // Present raw patch fragments as one streamed JSON { input } argument.
        const prefix = slot.argumentsText.length === 0 ? '{"input":"' : ''
        slot.argumentsText += delta
        yield {
          type: 'tool-call-delta',
          index: slot.blockIndex,
          id: slot.id,
          ...(slot.name.length > 0 ? { name: slot.name } : {}),
          argumentsDelta: slot.customPatch ? prefix + JSON.stringify(delta).slice(1, -1) : delta,
        }
      }
      continue
    }

    if (type === 'response.function_call_arguments.done' || type === 'response.custom_tool_call_input.done') {
      const outputIndex = typeof event['output_index'] === 'number' ? event['output_index'] : -1
      const slot = slotsByOutputIndex.get(outputIndex)
      if (slot?.kind !== 'tool-call') continue
      if (slot.customPatch && typeof event['input'] === 'string') {
        slot.patchInput = event['input']
      } else if (!slot.customPatch && typeof event['arguments'] === 'string') {
        slot.argumentsText = event['arguments']
      }
      continue
    }

    if (type === 'response.output_item.done') {
      const outputIndex = typeof event['output_index'] === 'number' ? event['output_index'] : nextBlockIndex
      const item = isJsonRecord(event['item']) ? event['item'] : undefined
      if (item === undefined) continue
      let slot = slotsByOutputIndex.get(outputIndex)
      if (slot === undefined) {
        const opened = openSlot(outputIndex, item)
        if (opened === undefined) continue
        slot = opened.slot
        yield opened.start
      }
      if (slot.kind === 'reasoning' && item['type'] === 'reasoning') {
        const summary = Array.isArray(item['summary'])
          ? item['summary'].filter(isJsonRecord).map(entry => typeof entry['text'] === 'string' ? entry['text'] : '').filter(Boolean).join('\n\n')
          : ''
        const content = Array.isArray(item['content'])
          ? item['content'].filter(isJsonRecord).map(entry => typeof entry['text'] === 'string' ? entry['text'] : '').filter(Boolean).join('\n\n')
          : ''
        const finalText = summary || content || slot.text
        slot.text = finalText
        slot.rawItem = item
        replayBlocks[slot.blockIndex] = { type: 'reasoning', rawItem: item }
        wireItemsByBlockIndex[slot.blockIndex] = item
        if (typeof item['id'] === 'string') reasoningById.set(item['id'], { blockIndex: slot.blockIndex, slot })
        yield { type: 'block-end', index: slot.blockIndex, block: { type: 'reasoning', text: finalText } }
        slotsByOutputIndex.delete(outputIndex)
      } else if (slot.kind === 'text' && item['type'] === 'message') {
        const parts = Array.isArray(item['content'])
          ? item['content'].filter(isJsonRecord).map(entry => {
            if (entry['type'] === 'output_text' && typeof entry['text'] === 'string') return entry['text']
            if (entry['type'] === 'refusal' && typeof entry['refusal'] === 'string') return entry['refusal']
            return ''
          }).join('')
          : ''
        const finalText = parts || slot.text
        const rawItemId = typeof item['id'] === 'string' && item['id'].length > 0 ? item['id'] : slot.itemId
        const phase = item['phase'] === 'commentary' || item['phase'] === 'final_answer' ? item['phase'] : slot.phase
        let wireId = rawItemId && rawItemId.length > 0 ? rawItemId : `msg_cc_out_${String(textOutputCount)}`
        textOutputCount += 1
        if (wireId.length > 64) wireId = `msg_${shortHash(wireId)}`
        replayBlocks[slot.blockIndex] = {
          type: 'text',
          itemId: wireId,
          ...(phase === undefined ? {} : { phase }),
        }
        wireItemsByBlockIndex[slot.blockIndex] = {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: sanitizeSurrogates(finalText), annotations: [] }],
          status: 'completed',
          id: wireId,
          ...(phase === undefined ? {} : { phase }),
        }
        yield { type: 'block-end', index: slot.blockIndex, block: { type: 'text', text: finalText } }
        slotsByOutputIndex.delete(outputIndex)
      } else if (slot.kind === 'tool-call' && item['type'] === (slot.customPatch ? 'custom_tool_call' : 'function_call')) {
        if (!slot.customPatch && typeof item['arguments'] === 'string' && item['arguments'].length > 0) {
          slot.argumentsText = item['arguments']
        }
        slot.finished = true
        const namespace = typeof item['namespace'] === 'string' ? item['namespace'] : slot.namespace
        replayBlocks[slot.blockIndex] = { type: 'tool-call', ...(namespace === undefined ? {} : { namespace }) }
        let finalArgs: string
        if (slot.customPatch) {
          const streamed = slot.argumentsText
          const input = typeof item['input'] === 'string' && item['input'].length > 0 ? item['input'] : slot.patchInput || streamed
          if (!input.startsWith(streamed)) {
            throw new LlmError('Tool call "apply_patch": final input differs from streamed input', 'MALFORMED_RESPONSE')
          }
          finalArgs = JSON.stringify({ input })
          yield {
            type: 'tool-call-delta', index: slot.blockIndex, id: slot.id, name: slot.name,
            argumentsDelta: streamed.length === 0 ? finalArgs : JSON.stringify(input.slice(streamed.length)).slice(1) + '}',
          }
        } else {
          finalArgs = validateJsonObjectArgs(slot.name, slot.argumentsText)
        }
        const wireItemId = slot.itemId !== undefined && slot.itemId.startsWith('fc_') ? slot.itemId : undefined
        wireItemsByBlockIndex[slot.blockIndex] = {
          type: 'function_call',
          ...(wireItemId === undefined ? {} : { id: wireItemId }),
          call_id: slot.callId,
          name: slot.name,
          arguments: sanitizeSurrogates(finalArgs),
          status: 'completed',
          ...(namespace === undefined ? {} : { namespace }),
        }
        yield {
          type: 'block-end',
          index: slot.blockIndex,
          block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: finalArgs },
        }
        slotsByOutputIndex.delete(outputIndex)
      }
      continue
    }

    if (type === 'response.completed' || type === 'response.done' || type === 'response.incomplete') {
      sawTerminal = true
      terminalResponse = isJsonRecord(event['response']) ? event['response'] : {}
      if (typeof terminalResponse['id'] === 'string' && terminalResponse['id'].length > 0) responseId = terminalResponse['id']
      if (typeof terminalResponse['model'] === 'string' && terminalResponse['model'].length > 0) responseModel = terminalResponse['model']
      break
    }

    if (type === 'response.failed' || type === 'error') {
      throw parseCodexStreamErrorEvent(event)
    }
  }

  if (!sawTerminal || terminalResponse === undefined) {
    throw new CodexWireError('OpenAI Codex stream ended before response.completed', {
      code: 'STREAM_CLOSED',
      retryable: true,
      transportFailure: true,
    })
  }

  // Backfill reasoning.encrypted_content if omitted from output_item.done and present only on response.output.
  if (Array.isArray(terminalResponse['output'])) {
    for (const item of terminalResponse['output']) {
      if (!isJsonRecord(item) || item['type'] !== 'reasoning' || typeof item['id'] !== 'string' || typeof item['encrypted_content'] !== 'string') {
        continue
      }
      const tracked = reasoningById.get(item['id'])
      if (tracked === undefined) continue
      const existing = tracked.slot.rawItem
      if (existing !== undefined && typeof existing['encrypted_content'] === 'string' && existing['encrypted_content'].length > 0) continue
      const merged = { ...(existing ?? {}), ...item }
      tracked.slot.rawItem = merged
      replayBlocks[tracked.blockIndex] = { type: 'reasoning', rawItem: merged }
      wireItemsByBlockIndex[tracked.blockIndex] = merged
    }
  }

  const rawUsage = isJsonRecord(terminalResponse['usage']) ? terminalResponse['usage'] : undefined
  const usage = mapUsage(rawUsage)
  yield { type: 'usage', usage }

  const status = typeof terminalResponse['status'] === 'string' ? terminalResponse['status'] : 'completed'
  const incompleteDetails = isJsonRecord(terminalResponse['incomplete_details']) ? terminalResponse['incomplete_details'] : undefined
  const incompleteReason = typeof incompleteDetails?.['reason'] === 'string' ? incompleteDetails['reason'] : undefined

  if (status === 'incomplete' && incompleteReason === 'content_filter') {
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: { message: 'OpenAI Codex response was filtered by content policy', code: 'CONTENT_REFUSED' } },
    }
    return
  }

  const totalInput = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  if (model.contextWindow > 0 && totalInput > model.contextWindow && usage.outputTokens === 0) {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: `OpenAI Codex context window exceeded for model "${model.id}"`, code: CONTEXT_WINDOW_EXCEEDED_CODE },
      },
    }
    return
  }

  const isMaxTokens = status === 'incomplete' && incompleteReason === 'max_output_tokens'
  const hasToolCalls = toolSlots.length > 0
  if (!isMaxTokens && hasToolCalls) {
    for (const slot of toolSlots) {
      if (!slot.finished) {
        throw new LlmError(`OpenAI Codex stream completed with unfinished tool call "${slot.name}"`, 'MALFORMED_RESPONSE')
      }
    }
  }

  if (!isMaxTokens && nextBlockIndex === 0) {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: `model "${model.id}" returned a completed response with no content`, code: EMPTY_RESPONSE_CODE },
      },
    }
    return
  }

  const stopReason: 'stop' | 'length' | 'toolUse' = isMaxTokens ? 'length' : hasToolCalls ? 'toolUse' : 'stop'
  const finishReason: FinishReason = isMaxTokens ? { kind: 'max-tokens' } : hasToolCalls ? { kind: 'tool-calls' } : { kind: 'stop' }
  const replayState = buildCodexReplayEnvelope({
    provider: model.provider,
    model: model.id,
    ...(responseModel === undefined ? {} : { responseModel }),
    ...(responseId === undefined ? {} : { responseId }),
    ...(providerThinkingLevel === undefined ? {} : { providerThinkingLevel }),
    stopReason,
    blocks: replayBlocks,
  })

  if (!isMaxTokens) {
    onCompleted?.({
      ...(responseId === undefined ? {} : { responseId }),
      ...(responseModel === undefined ? {} : { responseModel }),
      wireItems: wireItemsByBlockIndex.filter(item => item !== undefined),
    })
  }

  yield { type: 'finish', reason: finishReason, replayState }
}
