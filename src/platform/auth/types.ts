/** Native OAuth, credential storage, and auth-interaction contracts for Codex Connect. */

/** Stored OAuth credential record owned by Codex Connect. */
export interface OAuthCredential {
  type: 'oauth'
  access: string
  refresh: string
  expires: number
  accountId?: string
  [key: string]: unknown
}

/** Stored static API-key credential record (interface compatibility). */
export interface ApiKeyCredential {
  type: 'api_key'
  key: string
}

/** Union of supported credential records. */
export type Credential = OAuthCredential | ApiKeyCredential

/** Non-secret credential listing entry. */
export interface CredentialInfo {
  providerId: string
  type: 'oauth' | 'api_key'
}

/** Options for transactional credential mutations. */
export interface CredentialModifyOptions {
  signal?: AbortSignal
}

/** Persistence seam for provider OAuth credentials. */
export interface CredentialStore {
  read(providerId: string): Promise<Credential | undefined>
  list(): Promise<readonly CredentialInfo[]>
  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: CredentialModifyOptions,
  ): Promise<Credential | undefined>
  delete(providerId: string): Promise<void>
}

/** Event emitted by an interactive OAuth sign-in flow. */
export type AuthEvent =
  | { type: 'auth_url'; url: string; instructions?: string }
  | { type: 'device_code'; verificationUri: string; userCode: string }
  | { type: 'info'; message: string }
  | { type: 'progress'; message: string }

/** Interactive prompt raised during OAuth sign-in. */
export type AuthPrompt =
  | {
    type: 'select'
    message: string
    options: ReadonlyArray<{ id: string; label: string; description?: string }>
    signal?: AbortSignal
  }
  | {
    type: 'manual_code'
    message: string
    placeholder?: string
    signal?: AbortSignal
  }
  | {
    type: 'text'
    message: string
    placeholder?: string
    signal?: AbortSignal
  }

/** Host or CLI callbacks driving an interactive OAuth login. */
export interface AuthInteraction {
  prompt(prompt: AuthPrompt): Promise<string>
  notify(event: AuthEvent): void
  signal?: AbortSignal
}

/** Normalized interaction with guaranteed cancellation signal passed to OAuth providers. */
export interface NormalizedAuthInteraction extends AuthInteraction {
  signal: AbortSignal
}

/** Contract implemented by the vendored OpenAI Codex OAuth client. */
export interface OAuthAuth {
  name: string
  isSubscription?: boolean
  login(interaction: NormalizedAuthInteraction): Promise<OAuthCredential>
  refresh(credentials: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential>
  toAuth?(credentials: OAuthCredential): Promise<{ apiKey: string }>
}
