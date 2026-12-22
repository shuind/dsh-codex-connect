/** Serialize DSH GenerateOptions into a Codex Responses V2 wire payload (including images and dynamic tools). */

import { createHash } from 'node:crypto'
import type {
  AttachmentId,
  AttachmentStore,
  ImageAttachmentRef,
  ImageRequestTarget,
  RequestImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { requestImageDimensions } from '@deepseek-ai/dsh-attachment'
import {
  contentHasImage,
  fileHandleText,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmError,
  offloadedImageText,
  projectOffloadedImages,
  requestImageHandleText,
  requiredImageOffload,
  type ContentBlock,
  type GenerateOptions,
  type ImageAttachmentAccessResolver,
  type RequestMessage,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { OpenAICodexReasoningEffort } from '../../../shared/models.ts'
import { projectOpenAICodexSpeedPayload, type OpenAICodexSpeedMode } from '../../../shared/models.ts'
import { audioFileRefOfBlock, prepareRequestAudio, type PreparedRequestAudio } from '../../audio/audio-inputs.ts'
import { expandScopedInput, type NativeCompactionScope } from '../../compaction/checkpoint.ts'
import { sanitizeSurrogates, serializeAssistantMessageToWireItems } from './replay.ts'
import type { CodexModelSpec, CodexWirePayload } from './types.ts'

const MIN_OUTPUT_TOKENS = 16
const MAX_PROMPT_CACHE_KEY_LEN = 64

function clampPromptCacheKey(raw: string): string {
  return raw.length <= MAX_PROMPT_CACHE_KEY_LEN
    ? raw
    : createHash('sha256').update(raw).digest('hex')
}

/** Image sizing and offload budget for one Codex request. */
export interface CodexImageBudget {
  readonly maxPixels: number
  readonly maxBytes: number
  readonly maxRequestImageBytes: number
  readonly maxRequestImages: number
  readonly imageOffloadCountQuantum: number
}

/** Options controlling Codex Responses payload projection. */
export interface BuildCodexRequestOptions {
  readonly model: CodexModelSpec
  readonly request: GenerateOptions
  readonly reasoningEffort?: OpenAICodexReasoningEffort
  readonly speedMode?: OpenAICodexSpeedMode
  readonly compactionScope?: NativeCompactionScope
  readonly attachments?: AttachmentStore
  readonly resolveImageAccess?: ImageAttachmentAccessResolver
  readonly imageBudget?: CodexImageBudget
  readonly signal?: AbortSignal
}

/** Compute deterministic request image dimensions under the route budget. */
export function codexRequestImageTarget(
  ref: ImageAttachmentRef,
  budget: Pick<CodexImageBudget, 'maxPixels' | 'maxBytes'>,
): ImageRequestTarget {
  return {
    ...requestImageDimensions(ref.width, ref.height, budget.maxPixels),
    maxImageBytes: budget.maxBytes,
    imageTargetBytes: budget.maxBytes,
  }
}

function flattenText(message: RequestMessage): string {
  return message.content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

function assertSupportedHistory(messages: readonly RequestMessage[]): void {
  for (const message of messages) {
    if (message.role !== 'developer' && message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal')) {
      throw new LlmError('Tool-change blocks require developer role', 'UNSUPPORTED_CONTENT')
    }
    if (message.role !== 'user' && message.role !== 'tool' && contentHasImage(message.content)) {
      throw new LlmError(`OpenAI Codex cannot represent an image in a ${message.role} message`, 'UNSUPPORTED_CONTENT')
    }
    if (message.role === 'system' && message.content.some(block => block.type !== 'text')) {
      throw new LlmError('OpenAI Codex cannot represent non-text system messages', 'UNSUPPORTED_CONTENT')
    }
  }
}

function convertToolDeclaration(tool: ToolSchema): Record<string, unknown> {
  return {
    type: 'function',
    name: tool.name,
    description: sanitizeSurrogates(tool.description),
    parameters: tool.parameters,
    strict: null,
  }
}

function renderIncrementalToolsNotice(unavailable: ReadonlySet<string>): string {
  const notice = 'This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.'
  if (unavailable.size === 0) return notice
  const names = [...unavailable].sort().join(', ')
  return `${notice} Tools that are still unavailable: ${names}.`
}

function renderToolRemovalNotice(names: readonly string[]): string {
  return `The following tools are no longer available and must not be called: ${names.join(', ')}.`
}

/** Resolve provider-native reasoning effort for one model, throwing on unsupported explicit values. */
export function resolveCodexReasoningEffort(
  model: CodexModelSpec,
  effort: OpenAICodexReasoningEffort | undefined,
): string | null | undefined {
  if (effort === undefined) return undefined
  const supported = supportedCodexEfforts(model)
  if (!supported.includes(effort)) {
    throw new LlmError(
      `OpenAI Codex model "${model.id}" does not support reasoning effort "${effort}"`,
      'UNSUPPORTED_REASONING_EFFORT',
    )
  }
  if (effort === 'off') {
    const mapped = model.thinkingLevelMap?.off
    return mapped === undefined ? 'none' : mapped
  }
  return model.thinkingLevelMap?.[effort] ?? effort
}

/** Ordered list of selectable reasoning efforts supported by one native Codex model. */
export function supportedCodexEfforts(model: CodexModelSpec): readonly OpenAICodexReasoningEffort[] {
  if (!model.reasoning) return []
  const map = model.thinkingLevelMap
  const candidates: readonly OpenAICodexReasoningEffort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']
  return candidates.filter(level => {
    if (level === 'off') return map?.off !== null && map?.off !== undefined
    if (level === 'minimal') return map?.minimal !== null && map?.minimal !== undefined
    if (level === 'xhigh') return map?.xhigh !== null && map?.xhigh !== undefined
    if (level === 'max') return map?.max !== null && map?.max !== undefined
    if (level === 'persistent') return map?.persistent !== null && map?.persistent !== undefined
    return map?.[level] !== null
  })
}

async function prepareRequestImages(
  messages: readonly RequestMessage[],
  attachments: AttachmentStore,
  budget: CodexImageBudget,
  signal?: AbortSignal,
): Promise<Map<AttachmentId, RequestImageAttachment>> {
  const refs = new Map<AttachmentId, ImageAttachmentRef>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) {
        refs.set(block.attachment.attachmentId, block.attachment)
      }
    }
  }
  const ordered = [...refs.values()]
  const loaded = await Promise.all(
    ordered.map(ref => attachments.readImageRequest(ref, codexRequestImageTarget(ref, budget), signal)),
  )
  const result = new Map<AttachmentId, RequestImageAttachment>()
  for (let i = 0; i < ordered.length; i += 1) {
    result.set(ordered[i]!.attachmentId, loaded[i]!)
  }
  return result
}

function serializeUserBlocks(
  blocks: readonly ContentBlock[],
  images: ReadonlyMap<AttachmentId, RequestImageAttachment>,
  resolveImageAccess: ImageAttachmentAccessResolver,
  audioFiles: ReadonlyMap<string, PreparedRequestAudio>,
  attachments: AttachmentStore | undefined,
): unknown[] {
  const content: unknown[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.length > 0) {
        content.push({ type: 'input_text', text: sanitizeSurrogates(block.text) })
        if (attachments !== undefined && audioFiles.size > 0) {
          const ref = audioFileRefOfBlock(block, attachments)
          const audio = ref === undefined ? undefined : audioFiles.get(String(ref.attachmentId))
          if (audio !== undefined) {
            content.push({
              type: 'input_audio',
              audio_url: `data:${audio.mime};base64,${audio.data.toString('base64')}`,
            })
          }
        }
      }
    } else if (block.type === 'file') {
      const handle = fileHandleText(block.attachment, attachments?.fileHostPath(block.attachment))
      content.push({ type: 'input_text', text: sanitizeSurrogates(handle) })
      const audio = audioFiles.get(String(block.attachment.attachmentId))
      if (audio !== undefined) {
        content.push({
          type: 'input_audio',
          audio_url: `data:${audio.mime};base64,${audio.data.toString('base64')}`,
        })
      }
    } else if (block.type === 'image') {
      const version = images.get(block.attachment.attachmentId)
      if (version === undefined) continue
      content.push({
        type: 'input_text',
        text: sanitizeSurrogates(requestImageHandleText(block.attachment, version, resolveImageAccess(block.attachment))),
      })
      content.push({
        type: 'input_image',
        detail: 'auto',
        image_url: `data:${version.mediaType};base64,${Buffer.from(version.data).toString('base64')}`,
      })
    }
  }
  if (content.length === 0) content.push({ type: 'input_text', text: '' })
  return content
}

function serializeToolOutput(
  blocks: readonly ContentBlock[],
  images: ReadonlyMap<AttachmentId, RequestImageAttachment>,
  resolveImageAccess: ImageAttachmentAccessResolver,
  supportsImages: boolean,
): string | unknown[] {
  const hasRealImage = supportsImages && blocks.some(block => block.type === 'image' && block.offloaded !== true)
  if (!hasRealImage) {
    const text = blocks
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('\n')
    return sanitizeSurrogates(text.length > 0 ? text : '(no output)')
  }
  const items: unknown[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.length > 0) items.push({ type: 'input_text', text: sanitizeSurrogates(block.text) })
    } else if (block.type === 'image') {
      const version = images.get(block.attachment.attachmentId)
      if (version === undefined) continue
      items.push({
        type: 'input_text',
        text: sanitizeSurrogates(requestImageHandleText(block.attachment, version, resolveImageAccess(block.attachment))),
      })
      items.push({
        type: 'input_image',
        detail: 'auto',
        image_url: `data:${version.mediaType};base64,${Buffer.from(version.data).toString('base64')}`,
      })
    }
  }
  return items.length > 0 ? items : '(no output)'
}

/** Build the complete Codex Responses V2 wire payload from a DSH {@link GenerateOptions}. */
export async function buildCodexWirePayload(options: BuildCodexRequestOptions): Promise<CodexWirePayload> {
  const { model, request, speedMode = 'standard', compactionScope } = options
  if (request.stop !== undefined) {
    throw new LlmError('OpenAI Codex does not support GenerateOptions.stop', 'UNSUPPORTED_OPTION')
  }
  assertSupportedHistory(request.messages)

  const containsImage = request.messages.some(message => contentHasImage(message.content))
  if (containsImage && !model.input.includes('image')) {
    throw new LlmError(`OpenAI Codex model "${model.id}" does not support image input`, 'UNSUPPORTED_CONTENT')
  }

  let images = new Map<AttachmentId, RequestImageAttachment>()
  let workingMessages: readonly RequestMessage[] = request.messages
  const resolveImageAccess: ImageAttachmentAccessResolver = options.resolveImageAccess ?? (() => undefined)

  if (containsImage) {
    if (options.attachments === undefined) {
      throw new LlmError('OpenAI Codex image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
    }
    const budget: CodexImageBudget = options.imageBudget ?? {
      maxPixels: 2048 * 2048,
      maxBytes: 1024 * 1024,
      maxRequestImageBytes: 20 * 1024 * 1024,
      maxRequestImages: 50,
      imageOffloadCountQuantum: 10,
    }
    images = await prepareRequestImages(request.messages, options.attachments, budget, options.signal)
    const offloadImages = requiredImageOffload(
      request.messages,
      {
        representation: 'base64',
        maxBytes: budget.maxRequestImageBytes,
        maxImages: budget.maxRequestImages,
        countQuantum: budget.imageOffloadCountQuantum,
      },
      block => images.get(block.attachment.attachmentId)!.bytes,
    )
    if (offloadImages > 0) {
      throw new LlmError(
        `OpenAI Codex request images exceed the route image budget; ${String(offloadImages)} more oldest occurrence(s) must be offloaded.`,
        IMAGE_OFFLOAD_REQUIRED_CODE,
        { offloadImages },
      )
    }
    workingMessages = projectOffloadedImages(
      request.messages,
      ref => offloadedImageText(ref, resolveImageAccess(ref)),
    )
  }

  const audioFiles = model.compat?.supportsAudioInput === true
    ? await prepareRequestAudio(workingMessages, options.attachments, options.signal)
    : new Map<string, PreparedRequestAudio>()

  // Split leading system prompt into a leading developer input item (NOT top-level instructions)
  // so GPT-6.2+ preserves Prefix Cache across turns.
  const leadingSystemParts: string[] = []
  if (request.system !== undefined && request.system.length > 0) leadingSystemParts.push(request.system)
  let startIndex = 0
  while (startIndex < workingMessages.length && workingMessages[startIndex]!.role === 'system') {
    const text = flattenText(workingMessages[startIndex]!)
    if (text.length > 0) leadingSystemParts.push(text)
    startIndex += 1
  }
  const remainingMessages = workingMessages.slice(startIndex)

  const declaredTools = request.tools ?? []
  const hasDynamicToolUpdates = remainingMessages.some(
    message => message.role === 'developer'
      && message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal'),
  )
  const useAdditionalTools = hasDynamicToolUpdates && model.compat?.supportsAdditionalTools === true
  const activeInitialTools = declaredTools.filter(tool => !tool.deferLoading).map(convertToolDeclaration)
  const toolMap = new Map(declaredTools.map(tool => [tool.name, tool]))

  const input: unknown[] = []
  if (useAdditionalTools && activeInitialTools.length > 0) {
    input.push({ type: 'additional_tools', role: 'developer', tools: activeInitialTools })
  }
  const leadingSystem = leadingSystemParts.join('\n\n')
  if (leadingSystem.length > 0) {
    input.push({ role: 'developer', content: sanitizeSurrogates(leadingSystem) })
  }

  const unavailableTools = new Set<string>()
  let messageIndex = 0
  for (const message of remainingMessages) {
    if (message.role === 'system') {
      const text = flattenText(message)
      if (text.length > 0) {
        if (model.compat?.supportsMidConvoSystemMessages === true) {
          input.push({ role: 'developer', content: sanitizeSurrogates(text) })
        } else {
          const escaped = text.replaceAll('</system-reminder>', '<\\/system-reminder>')
          input.push({
            role: 'user',
            content: [{ type: 'input_text', text: sanitizeSurrogates(`<system-reminder>\n${escaped}\n</system-reminder>`) }],
          })
        }
      }
    } else if (message.role === 'developer') {
      const textParts: string[] = []
      const added: Record<string, unknown>[] = []
      const addedNames = new Set<string>()
      const removedNames: string[] = []
      for (const block of message.content) {
        if (block.type === 'text') {
          if (block.text.length > 0) textParts.push(block.text)
        } else if (block.type === 'tool-addition') {
          const schema = toolMap.get(block.toolName)
          if (schema === undefined) {
            throw new LlmError(`OpenAI Codex tool update references undeclared tool "${block.toolName}"`, 'INVALID_REQUEST')
          }
          added.push(convertToolDeclaration(schema))
          addedNames.add(block.toolName)
          unavailableTools.delete(block.toolName)
        } else if (block.type === 'tool-removal') {
          removedNames.push(block.toolName)
        } else {
          throw new LlmError(`OpenAI Codex cannot represent developer content ${block.type}`, 'UNSUPPORTED_CONTENT')
        }
      }
      if (added.length > 0 && useAdditionalTools) {
        input.push({ role: 'developer', content: renderIncrementalToolsNotice(unavailableTools) })
        input.push({ type: 'additional_tools', role: 'developer', tools: added })
      }
      const trueRemovals = removedNames.filter(name => !addedNames.has(name))
      if (trueRemovals.length > 0) {
        textParts.push(renderToolRemovalNotice(trueRemovals))
        for (const name of trueRemovals) unavailableTools.add(name)
      }
      const combined = textParts.join('\n\n')
      if (combined.length > 0) {
        input.push({ role: 'developer', content: sanitizeSurrogates(combined) })
      }
    } else if (message.role === 'user') {
      input.push({
        role: 'user',
        content: serializeUserBlocks(message.content, images, resolveImageAccess, audioFiles, options.attachments),
      })
    } else if (message.role === 'assistant') {
      const assistantItems = serializeAssistantMessageToWireItems(
        message,
        messageIndex,
        model.provider,
        model.id,
      )
      input.push(...assistantItems)
    } else if (message.role === 'tool') {
      const [callId] = message.toolCallId.split('|')
      input.push({
        type: 'function_call_output',
        call_id: callId ?? message.toolCallId,
        output: serializeToolOutput(message.content, images, resolveImageAccess, model.input.includes('image')),
      })
    }
    messageIndex += 1
  }

  const finalInput = compactionScope !== undefined && compactionScope.expansions.size > 0
    ? expandScopedInput(input, compactionScope)
    : input

  const effort = resolveCodexReasoningEffort(model, options.reasoningEffort)
  const payload: CodexWirePayload = {
    // Keep routing fields first for incremental gateway inspection before large input arrays.
    model: model.id,
    stream: true,
    store: false,
    input: finalInput,
    ...(!useAdditionalTools && activeInitialTools.length > 0 ? { tools: activeInitialTools } : {}),
    tool_choice: 'auto',
    parallel_tool_calls: true,
    ...(effort !== undefined && effort !== null ? { reasoning: { effort, summary: 'auto' } } : {}),
    include: ['reasoning.encrypted_content'],
    ...(request.sessionId === undefined ? {} : { prompt_cache_key: clampPromptCacheKey(String(request.sessionId)) }),
    text: { verbosity: 'low' },
    ...(request.maxTokens !== undefined && model.compat?.supportsMaxOutputTokens !== false
      ? { max_output_tokens: Math.max(request.maxTokens, MIN_OUTPUT_TOKENS) }
      : {}),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
  }

  return projectOpenAICodexSpeedPayload(payload, model.provider, model.id, speedMode) as CodexWirePayload
}
