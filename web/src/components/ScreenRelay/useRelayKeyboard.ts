import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CompositionEvent, FocusEvent, FormEvent, KeyboardEvent, MouseEvent, RefObject } from 'react'
import type { RelayKeyName } from '@/lib/protocol'
import { relayKeyOf, textKeys } from '@/lib/relayKeys'
import type { useClosingHold } from './useClosingHold'
import { visibleElements } from '@/lib/pjtTabScope'

const VIEW = '[data-testid="session-view"]'
const COMPOSER = '[data-testid="composer-input"]'
export const REPEAT_WAIT_MS = 200
const PACED = new Set<RelayKeyName>(['up', 'down', 'left', 'right', 'pageup', 'pagedown', 'backspace'])

export function composerOf(panel: HTMLElement): HTMLTextAreaElement | null {
  return (panel.closest(VIEW) ?? document).querySelector<HTMLTextAreaElement>(COMPOSER)
}

export function canTakeFocus(panel: HTMLElement, asked: boolean): boolean {
  const view = panel.closest(VIEW)
  const composer = composerOf(panel)
  if (composer && composer.value !== '') return false
  if (visibleElements('[role="dialog"]').length > 0) return false
  const active = document.activeElement
  if (active === null || active === document.body) return visibleElements(VIEW).length <= 1
  if (active === composer) return asked
  if (view && !view.contains(active)) return false
  if (active.matches('input, textarea, select, [contenteditable], [role="textbox"]')) return false
  return active.closest('[data-testid="input-dock"], [data-testid="transcript-tree"]') !== null || active === view
}

export function useRelayKeyboard(
  panel: RefObject<HTMLElement | null>,
  input: RefObject<HTMLTextAreaElement | null>,
  {
    coarse,
    typing,
    extended,
    asked,
    onKey,
    onScroll,
    leaves,
    amending,
    rev,
    hold,
  }: {
    leaves: (key: RelayKeyName) => boolean
    amending: boolean
    rev: number | null | undefined
    hold: ReturnType<typeof useClosingHold>
    coarse: boolean
    typing: boolean
    extended: boolean
    asked: boolean
    onKey: (key: RelayKeyName) => void
    onScroll: (key: string) => boolean
  },
) {
  const [hasKeys, setHasKeys] = useState(false)
  const touch = useRef(coarse)
  useEffect(() => {
    touch.current = coarse
  }, [coarse])
  const onPanel = useRef(coarse || !typing)
  useEffect(() => {
    onPanel.current = coarse || !typing
  }, [coarse, typing])
  const opened = useRef(asked)
  const paced = useRef<{ at: number; rev: number | null | undefined } | null>(null)
  const receiver = () => (coarse || !typing ? panel.current : input.current)
  useEffect(() => {
    if (coarse) return
    const [from, to] = typing ? [panel, input] : [input, panel]
    if (document.activeElement === from.current) to.current?.focus({ preventScroll: true })
  }, [coarse, typing, panel, input])

  useLayoutEffect(() => {
    const element = panel.current
    if (!element) return
    if (canTakeFocus(element, opened.current)) {
      ;(onPanel.current ? element : input.current)?.focus({ preventScroll: true })
    }
    return () => {
      if (touch.current || !element.contains(document.activeElement)) return
      const view = element.closest(VIEW) ?? document
      const composer = composerOf(element)
      queueMicrotask(() => {
        if (element.isConnected || view.querySelector('[data-testid="prompt-dock"]')) return
        const active = document.activeElement
        if (active === null || active === document.body) composer?.focus({ preventScroll: true })
      })
    }
  }, [panel, input])

  const sendText = (text: string) => {
    if (extended) textKeys(text).forEach(onKey)
  }

  return {
    hasKeys,
    panelProps: {
      onFocus: () => setHasKeys(true),
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setHasKeys(false)
      },
      onClick: (event: MouseEvent<HTMLElement>) => {
        if (amending) return
        const selection = window.getSelection()
        if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return
        const typing = (event.target as HTMLElement).closest('[data-typing]') !== null
        ;(typing ? input.current : receiver())?.focus({ preventScroll: true })
      },
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        const target = event.target as HTMLElement
        if (amending) {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onKey('esc')
          }
          return
        }
        const listening = target === input.current || target === panel.current
        if (!listening && (event.key === 'Enter' || event.key === ' ') && target.matches('button, summary')) {
          return
        }
        if (!event.metaKey && !event.ctrlKey && !event.altKey && onScroll(event.key)) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
        if (!event.metaKey && !event.ctrlKey && !event.altKey && hold.type(event.key)) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
        const key = relayKeyOf(event, extended)
        if (key === null || leaves(key)) return
        event.preventDefault()
        event.stopPropagation()
        if (event.repeat && (key === 'enter' || key === 'esc')) return
        if (PACED.has(key)) {
          const last = paced.current
          if (event.repeat && last && last.rev === rev && performance.now() - last.at < REPEAT_WAIT_MS) return
          paced.current = { at: performance.now(), rev }
        }
        if (target.matches('.decision-opt')) receiver()?.focus({ preventScroll: true })
        onKey(key)
      },
    },
    inputProps: {
      onCompositionStart: hold.composeStart,
      onCompositionEnd: (event: CompositionEvent<HTMLTextAreaElement>) => {
        if (!hold.composeEnd(event.data)) sendText(event.data)
        event.currentTarget.value = ''
      },
      onInput: (event: FormEvent<HTMLTextAreaElement>) => {
        if ((event.nativeEvent as InputEvent).isComposing) return
        const typed = event.currentTarget.value
        if (typed !== '' && !hold.write(typed)) sendText(typed)
        event.currentTarget.value = ''
      },
    },
  }
}
