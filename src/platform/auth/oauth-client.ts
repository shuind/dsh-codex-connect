/**
 * OpenAI Codex OAuth orchestration shared by the plugin and standalone launcher.
 * @module dsh-codex-connect/auth
 */

import { openaiCodexOAuth, OpenAICodexRefreshRejectedError } from '../../../vendor/pi-ai-oauth/auth/oauth/openai-codex.js'
import { OpenAICodexCredentialStore, openAICodexCredentialKey, OPENAI_CODEX_PROVIDER } from './store.ts'
import type { AuthInteraction, CredentialStore, OAuthCredential } from './types.ts'
import { withOpenAICodexProxy } from '../http/proxy-transport.ts'
import { OpenAICodexRequestAuthError } from '../../shared/auth.ts'

/** Refresh stored OAuth tokens slightly ahead of expiry so in-flight calls stay valid. */
const REFRESH_LEEWAY_MS = 60_000

/** Non-secret login state shown by the launcher. */
export interface OpenAICodexAuthStatus {
  /** Whether a stored OAuth credential exists. */
  authenticated: boolean
  /** Access-token expiry time; refresh is automatic on the next request. */
  expiresAt?: Date
}

function isUsableOAuth(credential: unknown): credential is OAuthCredential & { accountId: string } {
  if (typeof credential !== 'object' || credential === null) return false
  const rec = credential as Record<string, unknown>
  return rec['type'] === 'oauth'
    && typeof rec['access'] === 'string' && rec['access'].length > 0
    && typeof rec['refresh'] === 'string' && rec['refresh'].length > 0
    && typeof rec['expires'] === 'number' && Number.isFinite(rec['expires'])
    && typeof rec['accountId'] === 'string' && rec['accountId'].length > 0
}

function needsRefresh(credential: OAuthCredential, now = Date.now()): boolean {
  return credential.expires <= now + REFRESH_LEEWAY_MS
}

/**
 * Complete provider-native OAuth and persist the resulting credential.
 * @param interaction - terminal or UI callbacks for the provider flow.
 * @param store - credential store, defaulting under `$DSH_HOME`.
 */
export async function loginOpenAICodex(
  interaction: AuthInteraction,
  store: OpenAICodexCredentialStore = new OpenAICodexCredentialStore(),
): Promise<void> {
  const controller = new AbortController()
  const signal = interaction.signal === undefined
    ? controller.signal
    : AbortSignal.any([interaction.signal, controller.signal])
  const loginPromise = withOpenAICodexProxy(() => openaiCodexOAuth.login({
    prompt: interaction.prompt,
    notify: interaction.notify,
    signal,
  }))
  try {
    const credential = await loginPromise
    signal.throwIfAborted()
    await store.modify(OPENAI_CODEX_PROVIDER, async () => credential, { signal })
  } finally {
    controller.abort()
    // Wait for the local callback server teardown to settle before returning.
    await loginPromise.catch(() => undefined)
  }
}

/**
 * Remove the stored OpenAI Codex credential.
 * @param store - credential store, defaulting under `$DSH_HOME`.
 */
export async function logoutOpenAICodex(
  store: OpenAICodexCredentialStore = new OpenAICodexCredentialStore(),
): Promise<void> {
  await store.delete(OPENAI_CODEX_PROVIDER)
}

/**
 * Read non-secret OpenAI Codex login state without refreshing the token.
 * @param store - credential store, defaulting under `$DSH_HOME`.
 * @returns stored login state and expiry.
 */
export async function openAICodexAuthStatus(
  store: CredentialStore = new OpenAICodexCredentialStore(),
): Promise<OpenAICodexAuthStatus> {
  const credential = await store.read(OPENAI_CODEX_PROVIDER)
  return credential?.type === 'oauth'
    ? { authenticated: true, expiresAt: new Date(credential.expires) }
    : { authenticated: false }
}

/**
 * Resolve a nonempty token and identity from one captured account, including refresh.
 * Missing credentials and authentication failures throw safe errors without upstream causes.
 */
export async function readOpenAICodexRequestAuth(
  store: Pick<OpenAICodexCredentialStore, 'captureActiveAccount'>,
  signal?: AbortSignal,
): Promise<{ access: string; accountId: string; accountKey: string }> {
  try {
    signal?.throwIfAborted()
    const credentials = await store.captureActiveAccount()
    let credential = await credentials.read(OPENAI_CODEX_PROVIDER)
    signal?.throwIfAborted()
    if (!isUsableOAuth(credential)) {
      throw new OpenAICodexRequestAuthError('MISSING_CREDENTIAL')
    }
    if (needsRefresh(credential)) {
      const refreshController = new AbortController()
      const refreshSignal = signal === undefined
        ? refreshController.signal
        : AbortSignal.any([signal, refreshController.signal])
      try {
        credential = await credentials.modify(OPENAI_CODEX_PROVIDER, async current => {
          if (!isUsableOAuth(current)) return undefined
          if (!needsRefresh(current)) return current
          const refreshed = await withOpenAICodexProxy(() => openaiCodexOAuth.refresh(current, refreshSignal))
          return refreshed
        }, { signal: refreshSignal })
      } finally {
        refreshController.abort()
      }
    }
    signal?.throwIfAborted()
    if (!isUsableOAuth(credential)) {
      throw new OpenAICodexRequestAuthError('MISSING_CREDENTIAL')
    }
    return {
      access: credential.access,
      accountId: credential.accountId,
      accountKey: openAICodexCredentialKey({ accountId: credential.accountId, access: credential.access }),
    }
  } catch (error: unknown) {
    if (signal?.aborted) throw new OpenAICodexRequestAuthError('ABORTED')
    if (error instanceof OpenAICodexRequestAuthError) throw error
    if (error instanceof OpenAICodexRefreshRejectedError) {
      throw new OpenAICodexRequestAuthError('REAUTH_REQUIRED')
    }
    throw new OpenAICodexRequestAuthError('AUTH_FAILED')
  }
}
