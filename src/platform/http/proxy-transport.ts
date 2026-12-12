/** AsyncLocalStorage-scoped HTTP(S)/WebSocket proxy dispatcher for Codex Connect outbound calls. */

import { AsyncLocalStorage } from 'node:async_hooks'
import { Dispatcher, getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from 'undici'
import {
  proxyUrlForTarget,
  resetSystemProxyCache,
  resolveOutboundProxyPolicy,
  type ResolveProxyPolicyOptions,
  type SystemProxyPolicy,
} from './system-proxy.ts'

type OriginRouteLookup = (origin: string | URL | undefined) => string | undefined

const MAX_CACHED_PROXY_AGENTS = 4
const PROXY_SCOPE = new AsyncLocalStorage<OriginRouteLookup>()

const cachedAgents = new Map<string, ProxyAgent>()

function getProxyAgent(proxyUrl: string): ProxyAgent {
  const existing = cachedAgents.get(proxyUrl)
  if (existing !== undefined) {
    cachedAgents.delete(proxyUrl)
    cachedAgents.set(proxyUrl, existing)
    return existing
  }
  if (cachedAgents.size >= MAX_CACHED_PROXY_AGENTS) {
    const oldest = cachedAgents.entries().next().value
    if (oldest !== undefined) {
      cachedAgents.delete(oldest[0])
      void oldest[1].close().catch(() => undefined)
    }
  }
  const agent = new ProxyAgent(proxyUrl)
  cachedAgents.set(proxyUrl, agent)
  return agent
}

function parseOriginUrl(origin: string | URL | undefined): URL | undefined {
  if (origin === undefined) return undefined
  if (origin instanceof URL) return origin
  try {
    return new URL(origin)
  } catch {
    return undefined
  }
}

class ScopedCodexProxyDispatcher extends Dispatcher {
  constructor(private readonly fallback: Dispatcher) {
    super()
  }

  override dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
  ): boolean {
    const lookup = PROXY_SCOPE.getStore()
    if (lookup !== undefined) {
      const proxyUrl = lookup(options.origin)
      if (proxyUrl !== undefined) {
        return getProxyAgent(proxyUrl).dispatch(options, handler)
      }
    }
    return this.fallback.dispatch(options, handler)
  }

  override close(): Promise<void>
  override close(callback: () => void): void
  override close(callback?: () => void): Promise<void> | void {
    if (callback !== undefined) {
      this.fallback.close(callback)
      return
    }
    return this.fallback.close()
  }

  override destroy(): Promise<void>
  override destroy(err: Error | null): Promise<void>
  override destroy(callback: () => void): void
  override destroy(err: Error | null, callback: () => void): void
  override destroy(
    errOrCallback?: Error | null | (() => void),
    callback?: () => void,
  ): Promise<void> | void {
    if (typeof errOrCallback === 'function') {
      this.fallback.destroy(errOrCallback)
      return
    }
    if (callback !== undefined) {
      this.fallback.destroy(errOrCallback ?? null, callback)
      return
    }
    return this.fallback.destroy(errOrCallback ?? null)
  }
}

let installedRouter: { router: ScopedCodexProxyDispatcher; previous: Dispatcher } | undefined

function ensureScopedProxyRouterInstalled(): void {
  if (installedRouter !== undefined) return
  const previous = getGlobalDispatcher()
  const router = new ScopedCodexProxyDispatcher(previous)
  setGlobalDispatcher(router)
  installedRouter = { router, previous }
}

function routeLookupForPolicy(policy: SystemProxyPolicy): OriginRouteLookup {
  return (origin) => {
    const target = parseOriginUrl(origin)
    return target === undefined ? undefined : proxyUrlForTarget(policy, target)
  }
}

/**
 * Run one async operation inside a Codex Connect proxy scope.
 * Outside this scope, DSH host and other plugins remain on the global dispatcher unchanged.
 * Loopback targets and bypass-listed hosts always fall back to the direct/default dispatcher.
 */
export async function withOpenAICodexProxy<T>(
  operation: () => Promise<T>,
  options: ResolveProxyPolicyOptions = {},
): Promise<T> {
  const policy = await resolveOutboundProxyPolicy(options)
  if (policy === undefined) return operation()
  ensureScopedProxyRouterInstalled()
  return PROXY_SCOPE.run(routeLookupForPolicy(policy), operation)
}

/**
 * Wrap `globalThis.fetch` (or a caller-supplied fetch) so outbound Codex Connect requests
 * automatically honor env and OS system proxies while preserving host fetch wrappers and test stubs.
 */
export function createOpenAICodexProxiedFetch(
  baseFetch?: typeof globalThis.fetch,
  options: ResolveProxyPolicyOptions = {},
): typeof globalThis.fetch {
  return (input, init) => withOpenAICodexProxy(
    () => (baseFetch ?? globalThis.fetch)(input, init),
    options,
  )
}

/** Open a global WebSocket inside the scoped proxy context so `wss://` traverses HTTP(S) proxies. */
export async function openOpenAICodexWebSocket<T>(
  open: () => T,
  options: ResolveProxyPolicyOptions = {},
): Promise<T> {
  const policy = await resolveOutboundProxyPolicy(options)
  if (policy === undefined) return open()
  ensureScopedProxyRouterInstalled()
  return PROXY_SCOPE.run(routeLookupForPolicy(policy), open)
}

/** Restore the global dispatcher, close pooled ProxyAgents, and clear the OS proxy cache. */
export async function disposeOpenAICodexProxyTransport(): Promise<void> {
  resetSystemProxyCache()
  if (installedRouter !== undefined) {
    const { router, previous } = installedRouter
    installedRouter = undefined
    if (getGlobalDispatcher() === router) {
      setGlobalDispatcher(previous)
    }
  }
  const agents = [...cachedAgents.values()]
  cachedAgents.clear()
  await Promise.allSettled(agents.map(agent => agent.close()))
}
