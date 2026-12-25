/** Write text to the clipboard, with a fallback for iframes and non-HTTPS pages. */
export async function writeClipboardText(text: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Clipboard API can be denied by iframe permissions policy or permissions; try fallback below.
  }
  // A delayed rejection must not copy an expired link over a newer one.
  if (signal?.aborted || typeof document === 'undefined' || document.body === null) return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.readOnly = true
  textarea.setAttribute('aria-hidden', 'true')
  textarea.style.position = 'fixed'
  textarea.style.left = '-9999px'
  textarea.style.top = '0'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  try {
    textarea.focus()
    textarea.select()
    textarea.setSelectionRange(0, textarea.value.length)
    return typeof document.execCommand === 'function' && document.execCommand('copy')
  } catch {
    return false
  } finally {
    textarea.remove()
  }
}
