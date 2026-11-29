/** Passive header update notice for Codex Connect inside Settings. */

import { useSyncExternalStore } from 'react'
import type { CSSProperties } from 'react'
import type { OpenAICodexSettingsKey } from '../locales/index.ts'
import type { OpenAICodexUpdateSnapshot } from '../shared/update-store.ts'
import { OpenAICodexUpdateStore } from '../shared/update-store.ts'

export interface OpenAICodexUpdateNoticeInjected {
  updater: OpenAICodexUpdateStore
}

export type OpenAICodexUpdateSettingsProps =
  { t: OpenAICodexUpdateTranslation }
  & OpenAICodexUpdateNoticeInjected

const inlineBarStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 8,
  paddingBottom: 7,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--dsw-alias-label-secondary)',
  flexWrap: 'wrap',
}
const warningTextStyle: CSSProperties = {
  color: 'var(--dsw-alias-state-warning-primary, #b54708)',
}
const inlineLinkStyle: CSSProperties = {
  color: 'var(--dsw-alias-brand-primary)',
  fontSize: 12,
  lineHeight: '18px',
  textDecoration: 'underline',
  textUnderlineOffset: 2,
}

function isIncompatibleUpdate(snapshot: OpenAICodexUpdateSnapshot): boolean {
  return snapshot.dshCompatible === false
    && snapshot.dshVersion !== undefined
    && snapshot.requiredDsh !== undefined
}

/** Passive update notice shown in settings header only when a newer version is available. */
export function OpenAICodexUpdateSettings({ updater, t }: OpenAICodexUpdateSettingsProps) {
  const snapshot = useSyncExternalStore(updater.subscribe, updater.getSnapshot, updater.getSnapshot)
  const latestVersion = snapshot.latestVersion
  if (snapshot.status !== 'update-available' || latestVersion === undefined) return null

  const incompatible = isIncompatibleUpdate(snapshot)
  const text = incompatible
    ? t('newVersionIncompatible', {
        version: latestVersion,
        dshVersion: snapshot.dshVersion,
        requiredDsh: snapshot.requiredDsh,
      })
    : t('newVersionAvailable', { version: latestVersion })

  return (
    <div style={inlineBarStyle} role="region" aria-label={t('updateHeading')}>
      <span style={incompatible ? warningTextStyle : undefined}>{text}</span>
      {snapshot.releaseUrl === undefined ? null : (
        <a href={snapshot.releaseUrl} target="_blank" rel="noopener noreferrer" style={inlineLinkStyle}>
          {t('openReleasePage')}
        </a>
      )}
    </div>
  )
}

export type OpenAICodexUpdateTranslation = (key: OpenAICodexSettingsKey, params?: Record<string, unknown>) => string
