/** Read and validate DSH-uploaded audio attachments for audio-capable Codex models. */

import { basename, dirname, extname, resolve } from 'node:path'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { fileHandleText } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, RequestMessage } from '@deepseek-ai/dsh-llm'

/** Supported audio container MIME types accepted by OpenAI Codex Responses V2. */
export type CodexAudioMime = 'audio/wav' | 'audio/mpeg' | 'audio/mp4' | 'audio/webm' | 'audio/ogg'

/** Maximum single-recording and per-request audio bytes (matches Codex Responses 50 MiB cap). */
export const MAX_CODEX_AUDIO_BYTES = 50 * 1024 * 1024

/** Maximum audio attachments expanded per request to bound memory and payload size. */
export const MAX_CODEX_REQUEST_AUDIO_FILES = 10

/** Prepared immutable audio bytes ready for `input_audio` wire serialization. */
export interface PreparedRequestAudio {
  readonly mime: CodexAudioMime
  readonly data: Buffer
}

const AUDIO_EXTENSION_MIME: Readonly<Record<string, CodexAudioMime>> = Object.freeze({
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
})

const FILE_HANDLE_PATTERN = /^\[File ("(?:[^"\\]|\\.)*") \((\d+) bytes, sha256:([0-9a-f]{8})\): verbatim read-only copy saved at ("(?:[^"\\]|\\.)*")\. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it\. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it\.\]$/u

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u

/** Whether a filename extension names one of the five Codex Responses audio formats. */
export function audioMimeForFilename(filename: string): CodexAudioMime | undefined {
  const ext = extname(filename).toLowerCase()
  return Object.hasOwn(AUDIO_EXTENSION_MIME, ext) ? AUDIO_EXTENSION_MIME[ext] : undefined
}

/** Verify container magic bytes and return the canonical Codex Responses audio MIME type. */
export function detectAudioContainerMime(data: Uint8Array): CodexAudioMime | undefined {
  if (data.byteLength >= 12
    && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
    && data[8] === 0x57 && data[9] === 0x41 && data[10] === 0x56 && data[11] === 0x45) {
    return 'audio/wav'
  }
  if (data.byteLength >= 4
    && data[0] === 0x4f && data[1] === 0x67 && data[2] === 0x67 && data[3] === 0x53) {
    return 'audio/ogg'
  }
  if (data.byteLength >= 4
    && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) {
    return 'audio/webm'
  }
  if (data.byteLength >= 8
    && data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70) {
    return 'audio/mp4'
  }
  if (data.byteLength >= 3) {
    if (data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) return 'audio/mpeg'
    const b0 = data[0]!
    const b1 = data[1]!
    if (b0 === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 0x18) !== 0x08 && (b1 & 0x06) !== 0x00) {
      return 'audio/mpeg'
    }
  }
  return undefined
}

function sameHostPath(left: string, right: string): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function parseJsonString(raw: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'string' ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Reconstruct and verify a durable DSH `FileAttachmentRef` from a standalone
 * `fileHandleText()` block. Only paths matching `attachments.fileHostPath(ref)`
 * are accepted so user-typed text can never trigger arbitrary filesystem reads.
 */
export function resolveProjectedAudioFileRef(
  text: string,
  attachments: AttachmentStore,
): FileAttachmentRef | undefined {
  const match = FILE_HANDLE_PATTERN.exec(text)
  if (match === null) return undefined
  const name = parseJsonString(match[1]!)
  const bytes = Number(match[2]!)
  const digestPrefix = match[3]!
  const readonlyPath = parseJsonString(match[4]!)
  if (name === undefined || readonlyPath === undefined) return undefined
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_CODEX_AUDIO_BYTES) return undefined
  if (audioMimeForFilename(name) === undefined) return undefined
  if (basename(readonlyPath) !== name) return undefined
  const shaDir = basename(dirname(readonlyPath))
  if (!SHA256_HEX_PATTERN.test(shaDir) || !shaDir.startsWith(digestPrefix)) return undefined
  const shardDir = basename(dirname(dirname(readonlyPath)))
  if (shardDir !== shaDir.slice(0, 2)) return undefined
  const filesDir = basename(dirname(dirname(dirname(readonlyPath))))
  if (filesDir !== 'files') return undefined

  const ref: FileAttachmentRef = {
    attachmentId: AttachmentId(`sha256:${shaDir}`),
    name,
    bytes,
  }
  const expectedPath = attachments.fileHostPath(ref)
  if (expectedPath === undefined || !sameHostPath(expectedPath, readonlyPath)) return undefined
  if (fileHandleText(ref, readonlyPath) !== text) return undefined
  return ref
}

/** Extract the verified audio `FileAttachmentRef` for one user content block, if any. */
export function audioFileRefOfBlock(
  block: ContentBlock,
  attachments: AttachmentStore,
): FileAttachmentRef | undefined {
  if (block.type === 'file') {
    const { name, bytes } = block.attachment
    return audioMimeForFilename(name) !== undefined && bytes > 0 && bytes <= MAX_CODEX_AUDIO_BYTES
      ? block.attachment
      : undefined
  }
  if (block.type === 'text') {
    return resolveProjectedAudioFileRef(block.text, attachments)
  }
  return undefined
}

async function readBoundedAttachmentAudio(
  ref: FileAttachmentRef,
  attachments: AttachmentStore,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<PreparedRequestAudio | undefined> {
  signal?.throwIfAborted()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for await (const chunk of attachments.readFileStream(ref, signal)) {
      signal?.throwIfAborted()
      total += chunk.byteLength
      if (total > maxBytes) return undefined
      chunks.push(chunk)
    }
  } catch (error: unknown) {
    if (signal?.aborted === true) throw error
    return undefined
  }
  if (total === 0) return undefined
  const data = Buffer.concat(chunks, total)
  const mime = detectAudioContainerMime(data)
  return mime === undefined ? undefined : { mime, data }
}

/**
 * Load and validate uploaded audio files referenced in user messages via DSH's
 * content-addressed `AttachmentStore`. Invalid or oversized files fail soft
 * without aborting the request.
 */
export async function prepareRequestAudio(
  messages: readonly RequestMessage[],
  attachments: AttachmentStore | undefined,
  signal?: AbortSignal,
): Promise<Map<string, PreparedRequestAudio>> {
  const prepared = new Map<string, PreparedRequestAudio>()
  if (attachments === undefined) return prepared
  const refs = new Map<string, FileAttachmentRef>()
  let totalDeclaredBytes = 0
  for (const message of messages) {
    if (message.role !== 'user') continue
    for (const block of message.content) {
      const ref = audioFileRefOfBlock(block, attachments)
      if (ref === undefined) continue
      const key = String(ref.attachmentId)
      if (refs.has(key)) continue
      if (refs.size >= MAX_CODEX_REQUEST_AUDIO_FILES) break
      if (totalDeclaredBytes + ref.bytes > MAX_CODEX_AUDIO_BYTES) continue
      totalDeclaredBytes += ref.bytes
      refs.set(key, ref)
    }
  }
  if (refs.size === 0) return prepared
  const entries = [...refs.entries()]
  const loaded = await Promise.all(
    entries.map(([, ref]) => readBoundedAttachmentAudio(ref, attachments, MAX_CODEX_AUDIO_BYTES, signal)),
  )
  let totalLoadedBytes = 0
  for (let i = 0; i < entries.length; i += 1) {
    const audio = loaded[i]
    if (audio === undefined) continue
    if (totalLoadedBytes + audio.data.byteLength > MAX_CODEX_AUDIO_BYTES) continue
    totalLoadedBytes += audio.data.byteLength
    prepared.set(entries[i]![0], audio)
  }
  return prepared
}
