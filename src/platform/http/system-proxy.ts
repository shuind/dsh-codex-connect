/** OS system-proxy and environment proxy discovery for outbound Codex Connect requests. */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Cache TTL for OS system-proxy probes so live proxy toggles take effect without restarting DSH. */
export const SYSTEM_PROXY_CACHE_TTL_MS = 15_000
const SYSTEM_PROXY_PROBE_TIMEOUT_MS = 2_000
const SYSTEM_PROXY_MAX_BUFFER_BYTES = 64 * 1024

export interface SystemProxyPolicy {
  readonly source: 'env' | 'system'
  readonly httpProxy?: string
  readonly httpsProxy?: string
  readonly bypass: readonly string[]
}

export type ExecCommandText = (
  file: string,
  args: readonly string[],
) => Promise<string>

export interface ResolveProxyPolicyOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly exec?: ExecCommandText
  readonly now?: () => number
  readonly bypassCache?: boolean
}

const SUPPORTED_PROXY_PROTOCOLS = new Set(['http:', 'https:'])
const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const LOOPBACK_IPV4 = new RegExp(`^127\\.${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}$`, 'u')

function normalizeHttpProxyUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    return undefined
  }
  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol) || parsed.hostname.length === 0) {
    return undefined
  }
  return parsed.toString().replace(/\/+$/u, '')
}

function normalizeEnvProxyUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) return undefined
  return normalizeHttpProxyUrl(trimmed)
}

function readEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  lowerName: string,
): string | undefined {
  for (const name of [lowerName, lowerName.toUpperCase()]) {
    const value = env[name]?.trim()
    if (value !== undefined && value.length > 0) return value
  }
  return undefined
}

function splitBypassEntries(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) return []
  return raw
    .split(/[;,\s]+/u)
    .map(entry => entry.trim().toLowerCase())
    .filter(entry => entry.length > 0)
}

/** Whether a hostname refers to the local machine and must never traverse a proxy. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '::1' || host === '::' || host === '0.0.0.0') return true
  const mappedHigh = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/u.exec(host)?.[1]
  if (mappedHigh !== undefined) return Number.parseInt(mappedHigh, 16) >>> 8 === 127
  return LOOPBACK_IPV4.test(host.startsWith('::ffff:') ? host.slice('::ffff:'.length) : host)
}

function splitHostPort(entry: string): { host: string; port?: string } {
  if (entry.startsWith('[')) {
    const close = entry.indexOf(']')
    if (close !== -1) {
      const host = entry.slice(1, close)
      const rest = entry.slice(close + 1)
      return rest.startsWith(':') && rest.length > 1 ? { host, port: rest.slice(1) } : { host }
    }
  }
  const colon = entry.indexOf(':')
  if (colon !== -1 && entry.indexOf(':', colon + 1) === -1) {
    return { host: entry.slice(0, colon), port: entry.slice(colon + 1) }
  }
  return { host: entry }
}

function matchesWildcardPattern(pattern: string, host: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '.*')
  return new RegExp(`^${escaped}$`, 'u').test(host)
}

function ipv4ToUint32(host: string): number | undefined {
  const parts = host.split('.')
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return undefined
    const octet = Number(part)
    if (octet < 0 || octet > 255) return undefined
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

function matchesIpv4Cidr(entry: string, host: string): boolean {
  const slash = entry.indexOf('/')
  if (slash <= 0) return false
  const prefixRaw = entry.slice(0, slash)
  const bits = Number(entry.slice(slash + 1))
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false
  const hostNum = ipv4ToUint32(host)
  if (hostNum === undefined) return false
  const octets = prefixRaw.split('.')
  if (octets.length < 1 || octets.length > 4) return false
  const padded = [...octets, ...Array<string>(4 - octets.length).fill('0')].join('.')
  const prefixNum = ipv4ToUint32(padded)
  if (prefixNum === undefined) return false
  if (bits === 0) return true
  const mask = (0xffffffff << (32 - bits)) >>> 0
  return (hostNum & mask) === (prefixNum & mask)
}

/** Check whether a target URL matches OS or env proxy bypass rules. */
export function matchesProxyBypass(bypass: readonly string[], url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '').toLowerCase()
  const isSecure = url.protocol === 'https:' || url.protocol === 'wss:'
  const port = url.port !== '' ? url.port : isSecure ? '443' : '80'
  for (const rawEntry of bypass) {
    const entry = rawEntry.trim().toLowerCase()
    if (entry.length === 0) continue
    if (entry === '*') return true
    if (entry === '<local>') {
      if (!host.includes('.')) return true
      continue
    }
    if (entry.includes('/') && matchesIpv4Cidr(entry, host)) return true
    const split = splitHostPort(entry)
    if (split.port !== undefined && split.port !== port) continue
    const candidate = split.host.replace(/\.$/u, '')
    if (candidate.length === 0) continue
    if (candidate.startsWith('*.') || candidate.startsWith('.')) {
      const suffix = candidate.replace(/^\*?\./u, '')
      if (suffix.length > 0 && (host === suffix || host.endsWith(`.${suffix}`))) return true
      continue
    }
    if (candidate.includes('*')) {
      if (matchesWildcardPattern(candidate, host)) return true
      continue
    }
    if (host === candidate || host.endsWith(`.${candidate}`)) return true
  }
  return false
}

/** Resolve outbound proxy policy from standard HTTP(S)_PROXY / ALL_PROXY env vars. */
export function resolveEnvProxyPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SystemProxyPolicy | undefined {
  const allProxy = normalizeEnvProxyUrl(readEnvCaseInsensitive(env, 'all_proxy'))
  const httpProxy = normalizeEnvProxyUrl(readEnvCaseInsensitive(env, 'http_proxy')) ?? allProxy
  const httpsProxy = normalizeEnvProxyUrl(readEnvCaseInsensitive(env, 'https_proxy')) ?? allProxy ?? httpProxy
  if (httpProxy === undefined && httpsProxy === undefined) return undefined
  return {
    source: 'env',
    ...(httpProxy === undefined ? {} : { httpProxy }),
    ...(httpsProxy === undefined ? {} : { httpsProxy }),
    bypass: splitBypassEntries(readEnvCaseInsensitive(env, 'no_proxy')),
  }
}

/** Parse Windows `reg.exe query "...\\Internet Settings"` output into a proxy policy. */
export function parseWindowsInternetSettingsOutput(output: string): SystemProxyPolicy | undefined {
  const values = new Map<string, string>()
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*(\S+)\s+REG_[A-Z_]+\s+(.*)$/u.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) {
      values.set(match[1].toLowerCase(), match[2].trim())
    }
  }
  const enabledRaw = values.get('proxyenable')
  if (enabledRaw === undefined) return undefined
  const enabled = enabledRaw.startsWith('0x')
    ? Number.parseInt(enabledRaw, 16)
    : Number.parseInt(enabledRaw, 10)
  if (!Number.isFinite(enabled) || enabled === 0) return undefined

  const serverRaw = values.get('proxyserver')?.trim()
  if (serverRaw === undefined || serverRaw.length === 0) return undefined

  let httpProxy: string | undefined
  let httpsProxy: string | undefined
  if (serverRaw.includes('=')) {
    for (const part of serverRaw.split(';')) {
      const eq = part.indexOf('=')
      if (eq <= 0) continue
      const scheme = part.slice(0, eq).trim().toLowerCase()
      const addr = part.slice(eq + 1).trim()
      if (scheme === 'http') httpProxy = normalizeHttpProxyUrl(addr)
      else if (scheme === 'https') httpsProxy = normalizeHttpProxyUrl(addr)
    }
    httpsProxy ??= httpProxy
  } else {
    const shared = normalizeHttpProxyUrl(serverRaw)
    httpProxy = shared
    httpsProxy = shared
  }
  if (httpProxy === undefined && httpsProxy === undefined) return undefined

  return {
    source: 'system',
    ...(httpProxy === undefined ? {} : { httpProxy }),
    ...(httpsProxy === undefined ? {} : { httpsProxy }),
    bypass: splitBypassEntries(values.get('proxyoverride')),
  }
}

function formatHostPortProxy(host: string | undefined, port: string | undefined): string | undefined {
  if (host === undefined || host.trim().length === 0) return undefined
  const cleanHost = host.trim()
  const bracketed = cleanHost.includes(':') && !cleanHost.startsWith('[') ? `[${cleanHost}]` : cleanHost
  const cleanPort = port?.trim()
  const candidate = cleanPort !== undefined && /^\d+$/u.test(cleanPort)
    ? `${bracketed}:${cleanPort}`
    : bracketed
  return normalizeHttpProxyUrl(candidate)
}

/** Parse macOS `scutil --proxy` output into a proxy policy. */
export function parseMacScutilProxyOutput(output: string): SystemProxyPolicy | undefined {
  const scalars = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptions = false
  for (const line of output.split(/\r?\n/u)) {
    if (inExceptions) {
      if (line.includes('}')) {
        inExceptions = false
        continue
      }
      const item = /^\s*\d+\s*:\s*(.+?)\s*$/u.exec(line)?.[1]
      if (item !== undefined && item.length > 0) exceptions.push(item.toLowerCase())
      continue
    }
    if (/^\s*ExceptionsList\s*:\s*<array>\s*\{/u.test(line)) {
      inExceptions = true
      continue
    }
    const match = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/u.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) {
      scalars.set(match[1], match[2])
    }
  }
  const httpProxy = scalars.get('HTTPEnable') === '1'
    ? formatHostPortProxy(scalars.get('HTTPProxy'), scalars.get('HTTPPort'))
    : undefined
  const httpsProxy = (scalars.get('HTTPSEnable') === '1'
    ? formatHostPortProxy(scalars.get('HTTPSProxy'), scalars.get('HTTPSPort'))
    : undefined) ?? httpProxy
  if (httpProxy === undefined && httpsProxy === undefined) return undefined
  return {
    source: 'system',
    ...(httpProxy === undefined ? {} : { httpProxy }),
    ...(httpsProxy === undefined ? {} : { httpsProxy }),
    bypass: exceptions,
  }
}

/** Decide the HTTP(S) proxy URL for one target origin, or undefined for direct. */
export function proxyUrlForTarget(policy: SystemProxyPolicy, target: URL): string | undefined {
  if (isLoopbackHost(target.hostname)) return undefined
  if (matchesProxyBypass(policy.bypass, target)) return undefined
  if (target.protocol === 'https:' || target.protocol === 'wss:') return policy.httpsProxy ?? policy.httpProxy
  if (target.protocol === 'http:' || target.protocol === 'ws:') return policy.httpProxy
  return undefined
}

const defaultExec: ExecCommandText = async (file, args) => {
  const { stdout } = await execFileAsync(file, [...args], {
    encoding: 'utf8',
    timeout: SYSTEM_PROXY_PROBE_TIMEOUT_MS,
    maxBuffer: SYSTEM_PROXY_MAX_BUFFER_BYTES,
    windowsHide: true,
  })
  return stdout
}

/** Probe OS-configured system proxy on Windows or macOS without throwing. */
export async function detectOsSystemProxy(options?: {
  platform?: NodeJS.Platform
  exec?: ExecCommandText
}): Promise<SystemProxyPolicy | undefined> {
  const platform = options?.platform ?? process.platform
  const exec = options?.exec ?? defaultExec
  try {
    if (platform === 'win32') {
      const stdout = await exec('reg.exe', [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      ])
      return parseWindowsInternetSettingsOutput(stdout)
    }
    if (platform === 'darwin') {
      const stdout = await exec('scutil', ['--proxy'])
      return parseMacScutilProxyOutput(stdout)
    }
  } catch {
    // Missing registry values, sandboxed tools, or non-desktop Linux degrade cleanly to direct.
  }
  return undefined
}

let cachedSystemProxy: { expiresAt: number; value: SystemProxyPolicy | undefined } | undefined
let pendingSystemProxy: Promise<SystemProxyPolicy | undefined> | undefined

/** Clear cached OS system-proxy detection (useful on proxy changes or test cleanup). */
export function resetSystemProxyCache(): void {
  cachedSystemProxy = undefined
  pendingSystemProxy = undefined
}

/**
 * Resolve the effective outbound proxy policy:
 * 1. Explicit HTTP(S)_PROXY / ALL_PROXY env vars.
 * 2. OS system proxy (Windows Internet Settings / macOS scutil), cached briefly.
 * 3. Direct connection (`undefined`).
 */
export async function resolveOutboundProxyPolicy(
  options: ResolveProxyPolicyOptions = {},
): Promise<SystemProxyPolicy | undefined> {
  const env = options.env ?? process.env
  const envPolicy = resolveEnvProxyPolicy(env)
  if (envPolicy !== undefined) return envPolicy

  // Under Vitest without an explicit mock probe, never leak the developer's host OS proxy into unit tests.
  if (options.exec === undefined && env['VITEST'] === 'true') return undefined

  const now = options.now ?? Date.now
  const useCache = options.exec === undefined && options.platform === undefined && options.bypassCache !== true
  if (useCache && cachedSystemProxy !== undefined && now() < cachedSystemProxy.expiresAt) {
    return cachedSystemProxy.value
  }
  if (useCache && pendingSystemProxy !== undefined) {
    return pendingSystemProxy
  }
  const probe = detectOsSystemProxy({
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.exec === undefined ? {} : { exec: options.exec }),
  }).then(result => {
    if (useCache) {
      cachedSystemProxy = { expiresAt: now() + SYSTEM_PROXY_CACHE_TTL_MS, value: result }
      pendingSystemProxy = undefined
    }
    return result
  })
  if (useCache) pendingSystemProxy = probe
  return probe
}
