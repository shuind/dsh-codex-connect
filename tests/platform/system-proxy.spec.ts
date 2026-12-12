import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isLoopbackHost,
  matchesProxyBypass,
  parseMacScutilProxyOutput,
  parseWindowsInternetSettingsOutput,
  proxyUrlForTarget,
  resolveEnvProxyPolicy,
  resolveOutboundProxyPolicy,
} from '../../src/platform/http/system-proxy.ts'
import {
  createOpenAICodexProxiedFetch,
  disposeOpenAICodexProxyTransport,
  openOpenAICodexWebSocket,
  withOpenAICodexProxy,
} from '../../src/platform/http/proxy-transport.ts'

afterEach(async () => {
  await disposeOpenAICodexProxyTransport()
})

describe('system-proxy parsing and routing', () => {
  it('parses Windows Internet Settings registry output (Clash/v2rayN/mixed)', () => {
    const clash = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
      '    ProxyOverride    REG_SZ    localhost;127.*;10.*;*.local;<local>',
    ].join('\r\n')
    const policy = parseWindowsInternetSettingsOutput(clash)
    expect(policy).toEqual({
      source: 'system',
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      bypass: ['localhost', '127.*', '10.*', '*.local', '<local>'],
    })
    expect(proxyUrlForTarget(policy!, new URL('https://chatgpt.com/backend-api/codex/responses'))).toBe('http://127.0.0.1:7890')
    expect(proxyUrlForTarget(policy!, new URL('wss://chatgpt.com/backend-api/codex/responses'))).toBe('http://127.0.0.1:7890')
    expect(proxyUrlForTarget(policy!, new URL('https://auth.openai.com/oauth/token'))).toBe('http://127.0.0.1:7890')
    expect(proxyUrlForTarget(policy!, new URL('http://localhost:1455/auth/callback'))).toBeUndefined()
    expect(proxyUrlForTarget(policy!, new URL('http://intranet/status'))).toBeUndefined()
    expect(proxyUrlForTarget(policy!, new URL('https://printer.local/api'))).toBeUndefined()

    const mixed = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    http=127.0.0.1:10809;https=127.0.0.1:10810;socks=127.0.0.1:10808',
    ].join('\n')
    expect(parseWindowsInternetSettingsOutput(mixed)).toEqual({
      source: 'system',
      httpProxy: 'http://127.0.0.1:10809',
      httpsProxy: 'http://127.0.0.1:10810',
      bypass: [],
    })

    expect(parseWindowsInternetSettingsOutput('    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    127.0.0.1:7890')).toBeUndefined()
    expect(parseWindowsInternetSettingsOutput('    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    socks=127.0.0.1:10808')).toBeUndefined()
    expect(parseWindowsInternetSettingsOutput('    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    [::1]:7890')?.httpsProxy).toBe('http://[::1]:7890')
  })

  it('parses macOS scutil --proxy output including ExceptionsList and CIDR bypass', () => {
    const scutil = [
      '<dictionary> {',
      '  ExceptionsList : <array> {',
      '    0 : 127.0.0.1',
      '    1 : localhost',
      '    2 : *.local',
      '    3 : 169.254/16',
      '  }',
      '  HTTPEnable : 1',
      '  HTTPPort : 7890',
      '  HTTPProxy : 127.0.0.1',
      '  HTTPSEnable : 1',
      '  HTTPSPort : 7891',
      '  HTTPSProxy : 127.0.0.1',
      '}',
    ].join('\n')
    const policy = parseMacScutilProxyOutput(scutil)
    expect(policy).toEqual({
      source: 'system',
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7891',
      bypass: ['127.0.0.1', 'localhost', '*.local', '169.254/16'],
    })
    expect(proxyUrlForTarget(policy!, new URL('wss://chatgpt.com/backend-api/codex/responses'))).toBe('http://127.0.0.1:7891')
    expect(proxyUrlForTarget(policy!, new URL('http://169.254.10.20/meta'))).toBeUndefined()
    expect(parseMacScutilProxyOutput('HTTPEnable : 0\nHTTPSEnable : 0')).toBeUndefined()
  })

  it('prefers HTTP(S) env vars over OS proxy, and falls through to OS proxy when env is SOCKS-only', async () => {
    const envOnly = resolveEnvProxyPolicy({
      https_proxy: 'http://127.0.0.1:9000',
      HTTPS_PROXY: 'http://127.0.0.1:9999',
      NO_PROXY: 'internal.corp,*.lan:8443',
    })
    expect(envOnly).toEqual({
      source: 'env',
      httpsProxy: 'http://127.0.0.1:9000',
      bypass: ['internal.corp', '*.lan:8443'],
    })
    expect(matchesProxyBypass(envOnly!.bypass, new URL('https://api.lan:8443/v1'))).toBe(true)
    expect(matchesProxyBypass(envOnly!.bypass, new URL('https://api.lan:443/v1'))).toBe(false)
    expect(isLoopbackHost('127.0.0.2')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('sub.localhost')).toBe(true)
    expect(isLoopbackHost('chatgpt.com')).toBe(false)

    // SOCKS-only ALL_PROXY should gracefully fall through to Windows HTTP system proxy.
    const fallback = await resolveOutboundProxyPolicy({
      env: { ALL_PROXY: 'socks5://127.0.0.1:7890' },
      platform: 'win32',
      exec: async () => '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    127.0.0.1:7890',
    })
    expect(fallback?.source).toBe('system')
    expect(fallback?.httpsProxy).toBe('http://127.0.0.1:7890')
  })

  it('routes scoped HTTP fetch and WebSocket through detected OS proxy while bypassing loopback and outside calls', async () => {
    const proxyHits: string[] = []
    const connectHits: string[] = []
    const proxyServer = createServer((req, res) => {
      proxyHits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ proxied: true, url: req.url }))
    })
    proxyServer.on('connect', (req, clientSocket) => {
      connectHits.push(req.url ?? '')
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      clientSocket.end()
    })

    const localHits: string[] = []
    const localServer = createServer((req, res) => {
      localHits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('direct-local')
    })

    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', resolve))
    await new Promise<void>(resolve => localServer.listen(0, '127.0.0.1', resolve))
    const proxyPort = (proxyServer.address() as AddressInfo).port
    const localPort = (localServer.address() as AddressInfo).port

    const fakeWinProxy = {
      env: {},
      platform: 'win32' as const,
      exec: async () => `    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    127.0.0.1:${String(proxyPort)}`,
    }

    try {
      // 1. Scoped HTTP request hits the OS system proxy.
      const proxiedFetch = createOpenAICodexProxiedFetch(undefined, fakeWinProxy)
      const res = await proxiedFetch('http://codex-proxy-test.invalid/hello')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ proxied: true, url: 'http://codex-proxy-test.invalid/hello' })
      expect(proxyHits).toEqual(['http://codex-proxy-test.invalid/hello'])

      // 2. Scoped loopback request bypasses the proxy and reaches local server directly.
      const localRes = await withOpenAICodexProxy(
        () => globalThis.fetch(`http://127.0.0.1:${String(localPort)}/callback`),
        fakeWinProxy,
      )
      expect(await localRes.text()).toBe('direct-local')
      expect(localHits).toEqual(['/callback'])
      expect(proxyHits).toHaveLength(1)

      // 3. Scoped wss:// WebSocket sends CONNECT through the OS system proxy.
      const ws = await openOpenAICodexWebSocket(
        () => new globalThis.WebSocket('wss://codex-ws-proxy-test.invalid/codex/responses', { headers: { 'x-test': '1' } } as never),
        fakeWinProxy,
      )
      await new Promise<void>(resolve => {
        ws.addEventListener('error', () => resolve(), { once: true })
        ws.addEventListener('close', () => resolve(), { once: true })
      })
      expect(connectHits).toContain('codex-ws-proxy-test.invalid:443')

      // 4. Unscoped globalThis.fetch does NOT route through the Codex Connect proxy.
      const unscopedRes = await globalThis.fetch(`http://127.0.0.1:${String(localPort)}/outside`)
      expect(await unscopedRes.text()).toBe('direct-local')
      expect(localHits).toEqual(['/callback', '/outside'])
    } finally {
      await disposeOpenAICodexProxyTransport()
      await new Promise<void>(resolve => proxyServer.close(() => resolve()))
      await new Promise<void>(resolve => localServer.close(() => resolve()))
    }
  })
})
