import { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage } from 'node:http'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as ClientConnection from '@deepseek-ai/dsh-client-connection'
import { describe, expect, it, vi } from 'vitest'
import { harnessHttpRejection } from '../../src/platform/http/request-guard.ts'

const request = { headers: { host: '127.0.0.1:3081' } } as IncomingMessage
function context(get: (name: string) => unknown): Context {
  return { get } as unknown as Context
}

describe('Harness admission for protected plugin HTTP routes', () => {
  it('requires the current Connection to admit the original request', () => {
    const admit = vi.fn(() => ({ peer: { principal: { kind: 'owner' } } }))
    const get = vi.fn(() => ({ admit }))
    expect(harnessHttpRejection(context(get), request)).toBeUndefined()
    expect(get).toHaveBeenCalledWith('connection')
    expect(admit).toHaveBeenCalledExactlyOnceWith(request)
  })

  it('refuses a non-owner peer on account and original image routes', () => {
    const admit = () => ({ peer: { principal: { kind: 'guest' } } })
    expect(harnessHttpRejection(context(() => ({ admit })), request)).toEqual({ status: 403, error: 'forbidden' })
  })

  it.each([401, 403] as const)('preserves a Host rejection %s', status => {
    const admit = vi.fn(() => ({ rejection: status }))
    expect(harnessHttpRejection(context(() => ({ admit })), request)).toEqual({
      status, error: status === 401 ? 'DSH_BROWSER_AUTH_REQUIRED' : 'forbidden',
    })
  })

  it.each(['missing', 'lookup-error', 'validation-error', 'invalid-result'] as const)(
    'fails closed without exposing private errors when Connection is %s', failure => {
      const privateError = new Error('fixture-private-cookie-must-not-leak')
      const ctx = context(() => {
        if (failure === 'lookup-error') throw privateError
        if (failure === 'missing') return undefined
        return { admit() {
          if (failure === 'validation-error') throw privateError
          return { rejection: 500 }
        } }
      })
      expect(harnessHttpRejection(ctx, request)).toEqual({ status: 503, error: 'DSH_CONNECTION_UNAVAILABLE' })
    },
  )

  it('does not retain a removed or replaced authentication service', () => {
    let connection: { admit: () => { peer: object } | { rejection: 401 } } | undefined = {
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    }
    const ctx = context(() => connection)
    expect(harnessHttpRejection(ctx, request)).toBeUndefined()
    connection = undefined
    expect(harnessHttpRejection(ctx, request)?.status).toBe(503)
    connection = { admit: () => ({ rejection: 401 }) }
    expect(harnessHttpRejection(ctx, request)?.status).toBe(401)
  })

  it('admits real HTTP requests through HostConnectionService when connection:authentication is injected', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      await ctx.plugin(ClientConnection, { trustedHosts: [] })
      ctx.get('connection:authentication')!.register({
        authenticate(req) {
          const cookie = req.headers instanceof Headers ? req.headers.get('cookie') : req.headers['cookie']
          return cookie === 'dsh-auth=ok' ? ctx.get('connection')!.browserPeer : undefined
        },
      })
      ctx.inject(['webServer', 'connection', 'connection:authentication'], webCtx => {
        webCtx.webServer.register({
          kind: 'exact',
          path: '/openai-codex/test-admit',
          handler: (req, res) => {
            const rejection = harnessHttpRejection(webCtx, req)
            if (rejection !== undefined) {
              res.writeHead(rejection.status, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ error: rejection.error }))
              return
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
          },
        })
      })
      const origin = ctx.get('webServer')!.getOrigin()
      const admitted = await fetch(`${origin}/openai-codex/test-admit`, { headers: { cookie: 'dsh-auth=ok' } })
      expect(admitted.status).toBe(200)
      expect(await admitted.json()).toEqual({ ok: true })
      const unauthenticated = await fetch(`${origin}/openai-codex/test-admit`)
      expect(unauthenticated.status).toBe(401)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
