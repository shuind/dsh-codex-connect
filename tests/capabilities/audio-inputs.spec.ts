import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import { fileHandleText, projectFilesToText, type GenerateOptions, type RequestMessage } from '@deepseek-ai/dsh-llm'
import {
  audioMimeForFilename,
  detectAudioContainerMime,
  MAX_CODEX_AUDIO_BYTES,
  resolveProjectedAudioFileRef,
} from '../../src/features/audio/audio-inputs.ts'
import { codexBaselineModels } from '../../src/features/provider/adapter.ts'
import { buildCodexWirePayload } from '../../src/features/provider/wire/request.ts'
import { OPENAI_CODEX_PROVIDER } from '../../src/platform/auth/store.ts'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function minimalWavBytes(): Buffer {
  const buf = Buffer.alloc(44)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16_000, 24)
  buf.writeUInt32LE(32_000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(0, 40)
  return buf
}

function minimalMp3Bytes(): Buffer {
  return Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00])
}

async function createTempAttachments(): Promise<AttachmentStore> {
  const root = await mkdtemp(join(tmpdir(), 'codex-audio-'))
  tempDirs.push(root)
  // Instantiate LocalAttachmentStore directly with a temp root.
  const store = Object.create(LocalAttachmentStore.prototype) as AttachmentStore & { root: string }
  store.root = join(root, 'attachments', 'v1')
  return store
}

describe('Codex uploaded audio support', () => {
  it('recognizes the five supported audio extensions and container magic bytes', () => {
    expect(audioMimeForFilename('clip.WAV')).toBe('audio/wav')
    expect(audioMimeForFilename('voice.mp3')).toBe('audio/mpeg')
    expect(audioMimeForFilename('memo.m4a')).toBe('audio/mp4')
    expect(audioMimeForFilename('rec.webm')).toBe('audio/webm')
    expect(audioMimeForFilename('note.ogg')).toBe('audio/ogg')
    expect(audioMimeForFilename('note.opus')).toBe('audio/ogg')
    expect(audioMimeForFilename('readme.txt')).toBeUndefined()

    expect(detectAudioContainerMime(minimalWavBytes())).toBe('audio/wav')
    expect(detectAudioContainerMime(minimalMp3Bytes())).toBe('audio/mpeg')
    expect(detectAudioContainerMime(Buffer.from([0xff, 0xfb, 0x90, 0x00]))).toBe('audio/mpeg')
    expect(detectAudioContainerMime(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]))).toBe('audio/mp4')
    expect(detectAudioContainerMime(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]))).toBe('audio/webm')
    expect(detectAudioContainerMime(Buffer.from('OggS\x00\x02', 'binary'))).toBe('audio/ogg')
    expect(detectAudioContainerMime(Buffer.from('plain text masquerading as mp3'))).toBeUndefined()
    expect(detectAudioContainerMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeUndefined()
  })

  it('attaches input_audio for projected DSH audio uploads on gpt-6.3-astra and skips non-audio models', async () => {
    const attachments = await createTempAttachments()
    const wav = minimalWavBytes()
    const ref = await attachments.saveFile({ name: '录音 01.wav', data: wav })
    const userMessage: RequestMessage = {
      role: 'user',
      content: [
        { type: 'text', text: '听一下这段录音' },
        { type: 'file', attachment: ref },
      ],
    }
    const projected = projectFilesToText([userMessage], file => attachments.fileHostPath(file))
    const astra = codexBaselineModels().find(m => m.id === 'gpt-6.3-astra')!
    const sol = codexBaselineModels().find(m => m.id === 'gpt-6.2-sol')!

    const astraRequest: GenerateOptions = { provider: OPENAI_CODEX_PROVIDER, model: astra.id, messages: [...projected] }
    const astraPayload = await buildCodexWirePayload({ model: astra, request: astraRequest, attachments })
    const astraUser = astraPayload.input[0] as { role: string; content: Array<Record<string, unknown>> }
    expect(astraUser.role).toBe('user')
    expect(astraUser.content).toEqual([
      { type: 'input_text', text: '听一下这段录音' },
      { type: 'input_text', text: fileHandleText(ref, attachments.fileHostPath(ref)) },
      { type: 'input_audio', audio_url: `data:audio/wav;base64,${wav.toString('base64')}` },
    ])

    const solRequest: GenerateOptions = { provider: OPENAI_CODEX_PROVIDER, model: sol.id, messages: [...projected] }
    const solPayload = await buildCodexWirePayload({ model: sol, request: solRequest, attachments })
    const solUser = solPayload.input[0] as { role: string; content: Array<Record<string, unknown>> }
    expect(solUser.content).toEqual([
      { type: 'input_text', text: '听一下这段录音' },
      { type: 'input_text', text: fileHandleText(ref, attachments.fileHostPath(ref)) },
    ])
  })

  it('supports direct FileBlock audio inputs and fails soft for forged paths, fake containers, and oversized files', async () => {
    const attachments = await createTempAttachments()
    const mp3 = minimalMp3Bytes()
    const validRef = await attachments.saveFile({ name: 'clip.mp3', data: mp3 })
    const fakeRef = await attachments.saveFile({ name: 'fake.mp3', data: Buffer.from('not really audio') })
    const astra = codexBaselineModels().find(m => m.id === 'gpt-6.3-astra')!

    // Forged handle pointing outside the attachment store is rejected before any read.
    const forgedRef: FileAttachmentRef = {
      attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
      name: 'secret.wav',
      bytes: 44,
    }
    const forgedText = fileHandleText(forgedRef, join(tmpdir(), 'elsewhere', 'files', 'aa', 'a'.repeat(64), 'secret.wav'))
    expect(resolveProjectedAudioFileRef(forgedText, attachments)).toBeUndefined()

    const oversizedRef: FileAttachmentRef = {
      attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
      name: 'huge.wav',
      bytes: MAX_CODEX_AUDIO_BYTES + 1,
    }

    const request: GenerateOptions = {
      provider: OPENAI_CODEX_PROVIDER,
      model: astra.id,
      messages: [{
        role: 'user',
        content: [
          { type: 'file', attachment: validRef },
          { type: 'file', attachment: fakeRef },
          { type: 'file', attachment: oversizedRef },
          { type: 'text', text: forgedText },
        ],
      }],
    }
    const payload = await buildCodexWirePayload({ model: astra, request, attachments })
    const user = payload.input[0] as { content: Array<Record<string, unknown>> }
    const audioItems = user.content.filter(item => item['type'] === 'input_audio')
    expect(audioItems).toEqual([
      { type: 'input_audio', audio_url: `data:audio/mpeg;base64,${mp3.toString('base64')}` },
    ])
  })
})
