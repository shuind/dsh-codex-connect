/** Provider-native Responses V2 compaction bridged through DSH's compaction transaction. */

import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  decodeNativeCompactionCheckpoint,
  encodeNativeCompactionCheckpoint,
  getNativeCompactionScope,
  OPENAI_CODEX_NATIVE_COMPACTION_MAX_CHECKPOINT_BYTES,
  OPENAI_CODEX_NATIVE_COMPACTION_RETAINED_BYTES,
  OPENAI_CODEX_NATIVE_COMPACTION_URL,
  retainedNativeCompactionInput,
  streamWithNativeCompactionScope,
  transformCompactionPayload,
  type NativeCompactionScope,
} from './checkpoint.ts'
import { requestNativeCompaction, type NativeCompactionRequestOptions } from './request.ts'
import { markerChunks } from './sse-parser.ts'

export {
  decodeNativeCompactionCheckpoint,
  encodeNativeCompactionCheckpoint,
  getNativeCompactionScope,
  OPENAI_CODEX_NATIVE_COMPACTION_MAX_CHECKPOINT_BYTES,
  OPENAI_CODEX_NATIVE_COMPACTION_RETAINED_BYTES,
  OPENAI_CODEX_NATIVE_COMPACTION_URL,
  retainedNativeCompactionInput,
  streamWithNativeCompactionScope,
  transformCompactionPayload,
  type NativeCompactionScope,
}

/**
 * Attempt native Responses V2 compaction; if the backend rejects it (and the caller did not abort),
 * transparently fall back to the standard DSH summarization stream.
 */
export async function* streamNativeCompactionWithFallback(
  options: NativeCompactionRequestOptions,
  fallbackStream: () => AsyncIterable<StreamChunk>,
): AsyncGenerator<StreamChunk> {
  try {
    const response = await requestNativeCompaction(options)
    options.signal?.throwIfAborted()
    yield* markerChunks(response)
  } catch (error: unknown) {
    if (options.signal?.aborted === true) {
      yield {
        type: 'finish',
        reason: {
          kind: 'aborted',
          failure: {
            message: error instanceof Error ? error.message : 'OpenAI Codex native compaction aborted',
            code: 'ABORTED',
          },
        },
      }
      return
    }
    yield* fallbackStream()
  }
}
