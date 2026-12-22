import { useEffect, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { RelayKeyName } from '@/lib/protocol'
import { textKeys } from '@/lib/relayKeys'
import { composerOf } from './useRelayKeyboard'

export const HOLD_MS = 1500
export const HOLD_SETTLE_MS = 150

interface Held {
  text: string
  rev: number | null | undefined
  requestedAt: number
  timer: ReturnType<typeof setTimeout>
}

export function insertText(field: HTMLTextAreaElement, text: string) {
  const write = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  const from = field.selectionStart
  write.call(field, field.value.slice(0, from) + text + field.value.slice(field.selectionEnd))
  field.setSelectionRange(from + text.length, from + text.length)
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

function composerNear(panel: RefObject<HTMLElement | null>) {
  return panel.current ? composerOf(panel.current) : null
}

export function useClosingHold(
  panel: RefObject<HTMLElement | null>,
  input: RefObject<HTMLTextAreaElement | null>,
  {
    rev,
    requestedAt,
    fading,
    coarse,
    send,
  }: {
    rev: number | null | undefined
    requestedAt: number
    fading: boolean
    coarse: boolean
    send: (key: RelayKeyName) => void
  },
) {
  const held = useRef<Held | null>(null)
  const composing = useRef(false)
  const taken = useRef(false)
  const gave = useRef(false)
  const latest = useRef({ send, fading, coarse })
  useLayoutEffect(() => {
    latest.current = { send, fading, coarse }
  })

  const release = () => {
    const current = held.current
    held.current = null
    if (current) clearTimeout(current.timer)
    return current?.text ?? ''
  }
  const toTerminal = () => {
    release()
      .split('\n')
      .forEach((line, at) => {
        if (at > 0) latest.current.send('enter')
        textKeys(line).forEach((key) => latest.current.send(key))
      })
  }
  const salvage = (field: HTMLTextAreaElement, typing: HTMLTextAreaElement | null) => {
    if (!composing.current || !typing) return
    composing.current = false
    taken.current = true
    if (typing.value !== '') insertText(field, typing.value)
    typing.value = ''
  }
  const handBack = () => {
    const field = composerNear(panel)
    if (!field) return
    gave.current = true
    field.focus({ preventScroll: true })
    salvage(field, input.current)
  }
  const handing = useRef(handBack)
  useLayoutEffect(() => {
    handing.current = handBack
  })

  useEffect(() => {
    if (fading) {
      const text = release()
      const field = composerNear(panel)
      if (!field) return
      if (text !== '') insertText(field, text)
      if (latest.current.coarse || !panel.current?.contains(document.activeElement)) return
      handing.current()
      return
    }
    if (gave.current) {
      gave.current = false
      const field = composerNear(panel)
      if (field && field.value === '' && document.activeElement === field) {
        input.current?.focus({ preventScroll: true })
      }
    }
    const current = held.current
    if (current && (current.rev !== rev || current.requestedAt !== requestedAt)) {
      clearTimeout(current.timer)
      current.timer = setTimeout(toTerminal, HOLD_SETTLE_MS)
    }
  }, [fading, rev, requestedAt, panel, input])

  const salvaging = useRef(salvage)
  useLayoutEffect(() => {
    salvaging.current = salvage
  })
  useLayoutEffect(() => {
    const element = panel.current
    const typing = input.current
    const field = element ? composerOf(element) : null
    return () => {
      const text = release()
      if (!field) return
      if (text !== '') insertText(field, text)
      salvaging.current(field, typing)
    }
  }, [panel, input])

  return {
    start: () => {
      const text = release()
      held.current = { text, rev, requestedAt, timer: setTimeout(toTerminal, HOLD_MS) }
    },
    type: (pressed: string) => {
      const current = held.current
      if (!current) return false
      if ([...pressed].length === 1) {
        current.text += pressed
        return true
      }
      if (pressed === 'Backspace' && current.text !== '') {
        current.text = [...current.text].slice(0, -1).join('')
        return true
      }
      if (pressed === 'Enter' && current.text !== '') {
        current.text += '\n'
        return true
      }
      if (pressed !== 'Shift') toTerminal()
      return false
    },
    composeStart: () => {
      composing.current = true
      taken.current = false
    },
    composeEnd: (text: string) => {
      composing.current = false
      if (taken.current) {
        taken.current = false
        return true
      }
      if (held.current) {
        held.current.text += text
        return true
      }
      if (!latest.current.fading) return false
      const field = composerNear(panel)
      if (field) insertText(field, text)
      return true
    },
  }
}
