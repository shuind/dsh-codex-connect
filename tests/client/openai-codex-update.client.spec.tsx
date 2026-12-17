// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { en, zh } from '../../src/client/locales/index.ts'
import { OpenAICodexUpdateSettings } from '../../src/client/notices/OpenAICodexUpdateNotice.tsx'
import {
  OPENAI_CODEX_UPDATE_CACHE_KEY,
  OpenAICodexUpdateStore,
} from '../../src/client/shared/update-store.ts'
import { OPENAI_CODEX_UPDATE_PATH } from '../../src/shared/update.ts'

function t(key: keyof typeof en, params: Record<string, unknown> = {}): string {
  return Object.entries(params).reduce(
    (value, [name, replacement]) => value.replace(`{${name}}`, String(replacement)),
    en[key],
  )
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

function storageFixture(): Storage {
  const values = new Map<string, string>()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: key => { values.delete(key) },
    clear: () => { values.clear() },
    key: index => [...values.keys()][index] ?? null,
    get length() { return values.size },
  } as Storage
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Codex Connect passive settings update notice', () => {
  it('shows update notice in settings only when an update is available and omits manual check button', async () => {
    const fetchMock = vi.fn(async (input: string): Promise<Response> => {
      expect(input).toBe(OPENAI_CODEX_UPDATE_PATH)
      return json({
        status: 'up-to-date',
        currentVersion: '0.2.0',
        latestVersion: '0.2.0',
      })
    })
    const browserStorage = storageFixture()
    vi.stubGlobal('localStorage', browserStorage)
    vi.stubGlobal('fetch', fetchMock)
    const updater = new OpenAICodexUpdateStore('0.2.0')
    render(<OpenAICodexUpdateSettings updater={updater} t={t} />)
    expect(screen.queryByRole('button', { name: en.checkForUpdates })).toBeNull()
    expect(screen.queryByRole('region')).toBeNull()

    await act(async () => { await updater.refresh(true) })
    expect(screen.queryByRole('region')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(browserStorage.getItem(OPENAI_CODEX_UPDATE_CACHE_KEY)).toContain('up-to-date')

    fetchMock.mockResolvedValueOnce(json({
      status: 'update-available',
      currentVersion: '0.2.0',
      latestVersion: '0.2.1',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.1',
    }))
    await act(async () => { await updater.refresh(true) })
    expect(screen.getByRole('region').textContent).toContain(en.newVersionAvailable.replace('{version}', '0.2.1'))
    expect(screen.getByRole('link', { name: en.openReleasePage }).getAttribute('href'))
      .toBe('https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.1')
    expect(screen.queryByRole('button', { name: en.checkForUpdates })).toBeNull()
    updater.dispose()
  })

  it('rechecks release metadata after the installed plugin version changes', async () => {
    const browserStorage = storageFixture()
    browserStorage.setItem(OPENAI_CODEX_UPDATE_CACHE_KEY, JSON.stringify({
      checkedAt: Date.now(),
      result: { status: 'up-to-date', currentVersion: '0.2.0', latestVersion: '0.2.0' },
    }))
    const fetchMock = vi.fn(async (input: string): Promise<Response> => {
      expect(input).toBe(OPENAI_CODEX_UPDATE_PATH)
      return json({ status: 'up-to-date', currentVersion: '0.2.1', latestVersion: '0.2.1' })
    })
    vi.stubGlobal('localStorage', browserStorage)
    vi.stubGlobal('fetch', fetchMock)
    const updater = new OpenAICodexUpdateStore('0.2.1')

    await act(async () => { await updater.refresh() })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(updater.getSnapshot().currentVersion).toBe('0.2.1')
    updater.dispose()
  })

  it('aborts an in-flight global check when the client plugin unloads', async () => {
    const browserStorage = storageFixture()
    vi.stubGlobal('localStorage', browserStorage)
    let signal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((_input: string, init?: RequestInit): Promise<Response> => {
      signal = init?.signal ?? undefined
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => { reject(signal?.reason) }, { once: true })
      })
    }))
    const updater = new OpenAICodexUpdateStore('0.2.0')
    const pending = updater.refresh(true)
    updater.dispose()
    await expect(pending).resolves.toBeUndefined()
    expect(signal?.aborted).toBe(true)
  })

  it('does not cache a transient unavailable result for a full day', async () => {
    const browserStorage = storageFixture()
    vi.stubGlobal('localStorage', browserStorage)
    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => json({ error: 'temporary' }, 503)))
    const updater = new OpenAICodexUpdateStore('0.2.0')
    await act(async () => { await updater.refresh(true) })
    expect(updater.getSnapshot().status).toBe('unavailable')
    expect(browserStorage.getItem(OPENAI_CODEX_UPDATE_CACHE_KEY)).toBeNull()
    render(<OpenAICodexUpdateSettings updater={updater} t={t} />)
    expect(screen.queryByRole('region')).toBeNull()
    updater.dispose()
  })

  it('warns inside Settings when a newer version is incompatible with the installed DSH version', async () => {
    const browserStorage = storageFixture()
    vi.stubGlobal('localStorage', browserStorage)
    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => json({
      status: 'update-available',
      currentVersion: '0.2.0',
      latestVersion: '0.3.0',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.3.0',
      dshVersion: '0.2.2-rc.5',
      requiredDsh: '>=0.2.3',
      dshCompatible: false,
    })))

    const store = new OpenAICodexUpdateStore('0.2.0')
    await act(async () => { await store.refresh(true) })
    render(<OpenAICodexUpdateSettings updater={store} t={t} />)
    expect(screen.getByRole('region').textContent).toContain(t('newVersionIncompatible', {
      version: '0.3.0',
      dshVersion: '0.2.2-rc.5',
      requiredDsh: '>=0.2.3',
    }))
    expect(zh.newVersionIncompatible).toContain('不适配当前 DSH')
    store.dispose()
  })

  it('shows the formatted compatible DSH version range in Settings when an update is compatible', async () => {
    const browserStorage = storageFixture()
    vi.stubGlobal('localStorage', browserStorage)
    vi.stubGlobal('fetch', vi.fn(async (): Promise<Response> => json({
      status: 'update-available',
      currentVersion: '0.2.11',
      latestVersion: '0.2.12',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.12',
      dshVersion: '0.3.0-rc.4',
      requiredDsh: '>=0.3.0-rc.1 <=0.3.0-rc.4',
      dshCompatible: true,
    })))

    const store = new OpenAICodexUpdateStore('0.2.11')
    await act(async () => { await store.refresh(true) })
    render(<OpenAICodexUpdateSettings updater={store} t={t} />)
    expect(screen.getByRole('region').textContent).toContain('v0.2.12 available (DSH 0.3.0-rc.1–0.3.0-rc.4)')
    expect(zh.newVersionAvailableWithDsh).toContain('适配 DSH {requiredDsh}')
    store.dispose()
  })
})
