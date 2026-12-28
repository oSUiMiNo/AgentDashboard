const CONFIRM_KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])
const OWN_IME = '.xterm, [contenteditable="true"]'

export function installImeGuard(root: Window = window): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if ((!event.isComposing && event.keyCode !== 229) || !CONFIRM_KEYS.has(event.key)) return
    if (event.target instanceof Element && event.target.closest(OWN_IME)) return
    event.stopImmediatePropagation()
  }
  root.addEventListener('keydown', onKeyDown, true)
  return () => root.removeEventListener('keydown', onKeyDown, true)
}
