// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { OpenAICodexFastModeToggle } from '../../src/client/speed/OpenAICodexFastModeToggle.tsx'
import { en } from '../../src/client/locales/index.ts'
import type { OpenAICodexSettingsKey } from '../../src/client/locales/index.ts'
import { speedLifecycleFixture } from '../support/speed-lifecycle-fixture.ts'
import { BROWSER_REQUEST_TIMEOUT_MS } from '../../src/client/shared/request-json.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })
const t = (key: OpenAICodexSettingsKey) => en[key]
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

function directory(model = 'gpt-6.2-sol', provider = 'openai-codex') {
  let current: ModelDirectoryState = { current: { model, provider }, routable: true, groups: [], failures: [], status: 'ready', pending: null, error: null }
  const listeners = new Set<() => void>()
  const store: SnapshotStore<ModelDirectoryState> = {
    getSnapshot: () => current,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    update: () => undefined,
    set: () => undefined,
  }
  return {
    store,
    change: (next: string) => {
      current = { ...current, current: { provider, model: next } }
      listeners.forEach(listener => { listener() })
    },
  }
}

async function backend() {
  const f = await speedLifecycleFixture()
  const fetch = vi.fn((path: string, init: RequestInit) => f.request(path, init))
  vi.stubGlobal('fetch', fetch)
  return Object.assign(fetch, f)
}

it('renders a single-click Standard/Fast toggle button only for Codex GPT models', async () => {
  const fetch = await backend()
  const view = render(<OpenAICodexFastModeToggle directory={directory().store} sessionId="session" t={t} />)
  await waitFor(() => { expect(view.getByRole('button', { name: en.speedMenuStandardTitle })).toHaveProperty('disabled', false) })
  expect(view.container.querySelectorAll('button')).toHaveLength(1)
  const button = view.getByRole('button', { name: en.speedMenuStandardTitle })
  expect(button.getAttribute('aria-haspopup')).toBeNull()
  expect(button.getAttribute('aria-pressed')).toBe('false')
  expect(view.container.querySelector('[data-openai-codex-speed-bolt]')?.getAttribute('data-openai-codex-speed-bolt')).toBe('outline')

  fireEvent.click(button)
  expect(screen.queryByRole('menu')).toBeNull()
  await waitFor(() => { expect(view.getByRole('button', { name: en.speedMenuFastTitle }).getAttribute('aria-pressed')).toBe('true') })
  expect(view.container.querySelector('[data-openai-codex-speed-bolt]')?.getAttribute('data-openai-codex-speed-bolt')).toBe('filled')
  expect(fetch.registry.isEnabled('session')).toBe(true)

  fireEvent.click(view.getByRole('button', { name: en.speedMenuFastTitle }))
  await waitFor(() => { expect(view.getByRole('button', { name: en.speedMenuStandardTitle }).getAttribute('aria-pressed')).toBe('false') })
  expect(fetch.registry.isEnabled('session')).toBe(false)
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST').map(([, init]) => JSON.parse(String(init.body)).mode)).toEqual(['fast', 'standard'])

  view.rerender(<OpenAICodexFastModeToggle directory={directory('gpt-6.2-sol', 'other').store} sessionId="session" t={t} />)
  expect(view.container.querySelector('[data-openai-codex-speed-toggle]')).toBeNull()
})

it('retains a Fast choice across unmount/remount and across concurrent views', async () => {
  const fetch = await backend(), d = directory()
  const props = { directory: d.store, sessionId: 'session', t }
  const a = render(<OpenAICodexFastModeToggle {...props} />)
  const b = render(<OpenAICodexFastModeToggle {...props} />)
  const aView = within(a.container), bView = within(b.container)
  await waitFor(() => { expect(aView.getByRole('button', { name: en.speedMenuStandardTitle })).toHaveProperty('disabled', false) })
  await waitFor(() => { expect(bView.getByRole('button', { name: en.speedMenuStandardTitle })).toHaveProperty('disabled', false) })
  fireEvent.click(bView.getByRole('button', { name: en.speedMenuStandardTitle }))
  await waitFor(() => { expect(bView.getByRole('button', { name: en.speedMenuFastTitle }).getAttribute('aria-pressed')).toBe('true') })
  await act(async () => { a.unmount() })
  expect(fetch.registry.isEnabled('session')).toBe(true)
  await act(async () => { b.unmount() })
  render(<OpenAICodexFastModeToggle {...props} />)
  await waitFor(() => { expect(screen.getByRole('button', { name: en.speedMenuFastTitle }).getAttribute('aria-pressed')).toBe('true') })
})

it('recovers an uncertain POST via explicit GET and announces transitions in the live region', async () => {
  const fetch = await backend(), normal = fetch.getMockImplementation()!
  fetch.mockImplementation((path, init) => init.method === 'POST' ? Promise.resolve(json({ error: 'forbidden' }, 403)) : normal(path, init))
  const view = render(<OpenAICodexFastModeToggle directory={directory().store} sessionId="session" t={t} />)
  const live = within(view.container).getByRole('status')
  expect(live.textContent).toBe(en.speedLoading)
  await waitFor(() => { expect(live.textContent).toBe(en.speedMenuStandardTitle) })
  fireEvent.click(view.getByRole('button', { name: en.speedMenuStandardTitle }))
  await waitFor(() => { expect(view.getByRole('button', { name: en.speedRecover })).toBeTruthy() })
  fireEvent.click(view.getByRole('button', { name: en.speedRecover }))
  await waitFor(() => { expect(view.getByRole('button', { name: en.speedMenuStandardTitle }).getAttribute('aria-pressed')).toBe('false') })
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1)
})

const stalledState = { generation: 'stalled-generation', revision: 0, mode: 'fast' as const, model: 'gpt-6.2-sol' }

it.each([['GET', 'headers'], ['GET', 'body'], ['POST', 'headers'], ['POST', 'body']] as const)(
  'bounds a stalled %s %s and recovers only through an explicit read', async (method, kind) => {
    vi.useFakeTimers()
    const raw = await speedLifecycleFixture()
    let armed = true
    let signal: AbortSignal | undefined
    let releaseLate!: () => void
    const gate = new Promise<void>(done => { releaseLate = done })
    const fetchMock = vi.fn((path: string, init: RequestInit) => {
      const requestMethod = init.method ?? 'GET'
      if (armed && requestMethod === method) {
        armed = false
        signal = init.signal ?? undefined
        return kind === 'headers'
          ? gate.then(() => json(stalledState))
          : Promise.resolve({ ok: true, json: () => gate.then(() => stalledState) } as unknown as Response)
      }
      return raw.request(path, init)
    })
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<OpenAICodexFastModeToggle directory={directory().store} sessionId="session" t={t} />)
    await act(async () => {})
    if (method === 'POST') fireEvent.click(view.getByRole('button', { name: en.speedMenuStandardTitle }))
    await act(async () => {})
    await act(async () => { await vi.advanceTimersByTimeAsync(BROWSER_REQUEST_TIMEOUT_MS) })
    expect(signal?.aborted).toBe(true)
    const recover = view.getByRole('button', { name: en.speedRecover })
    expect(recover).toHaveProperty('disabled', false)
    fireEvent.click(recover)
    await act(async () => {})
    for (let tick = 0; tick < 8 && view.queryByRole('button', { name: en.speedMenuStandardTitle }) === null; tick++) await act(async () => {})
    expect(view.getByRole('button', { name: en.speedMenuStandardTitle }).getAttribute('aria-pressed')).toBe('false')
    await act(async () => { releaseLate(); await gate })
    expect(view.getByRole('button', { name: en.speedMenuStandardTitle }).getAttribute('aria-pressed')).toBe('false')
    expect(fetchMock.mock.calls.filter(([, init]) => (init.method ?? 'GET') === 'POST')).toHaveLength(method === 'POST' ? 1 : 0)
  },
)

it('aborts an in-flight POST when unmounting or switching sessions', async () => {
  const raw = await speedLifecycleFixture()
  let postSignal: AbortSignal | undefined
  const fetchMock = vi.fn((path: string, init: RequestInit) => (init.method ?? 'GET') === 'POST'
    ? ((postSignal = init.signal ?? undefined), new Promise<Response>(() => {}))
    : raw.request(path, init))
  vi.stubGlobal('fetch', fetchMock)
  const view = render(<OpenAICodexFastModeToggle directory={directory().store} sessionId="session" t={t} />)
  await waitFor(() => { expect(view.getByRole('button', { name: en.speedMenuStandardTitle })).toHaveProperty('disabled', false) })
  fireEvent.click(view.getByRole('button', { name: en.speedMenuStandardTitle }))
  await waitFor(() => { expect(postSignal).toBeDefined() })
  await act(async () => { view.unmount() })
  expect(postSignal?.aborted).toBe(true)
})
