/** Select Desktop browser-launch/UI behavior only; this does not grant origin trust. */
export function isOfficialDesktopShell(location: Pick<Location, 'protocol' | 'hostname'> = window.location): boolean {
  return location.protocol === 'dsh-app:' && location.hostname === 'app'
}

/** Preopen during the click, but never navigate a window whose opener we cannot detach. */
export function openSignInPopup(): Window | null {
  let popup: Window | null = null
  try {
    popup = window.open('about:blank', '_blank')
    if (popup !== null) popup.opener = null
    return popup
  } catch {
    closeSignInPopup(popup)
    return null
  }
}

export function closeSignInPopup(popup: Window | null): void {
  try { popup?.close() } catch { /* A restricted window must not interrupt the authorization flow. */ }
}
