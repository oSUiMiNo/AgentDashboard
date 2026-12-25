import { useEffect, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { RelayKeyName } from '@/lib/protocol'
import { textKeys } from '@/lib/relayKeys'
import { composerOf } from './useRelayKeyboard'
import { useKeptLayoutEffect } from '@/lib/pjtTabScope'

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
    fading,
    waiting,
    silent,
    searching,
    coarse,
    send,
  }: {
    fading: boolean
    waiting: boolean
    silent: boolean
    searching: boolean
    coarse: boolean
    send: (key: RelayKeyName) => void
  },
) {
  const held = useRef<string | null>(null)
  const composing = useRef(false)
  const taken = useRef(false)
  const gave = useRef(false)
  const latest = useRef({ fading, silent, coarse })
  useLayoutEffect(() => {
    latest.current = { fading, silent, coarse }
  })

  const release = () => {
    const text = held.current ?? ''
    held.current = null
    return text
  }
  const toTerminal = (text: string) => {
    text.split('\n').forEach((line, at) => {
      if (at > 0) send('enter')
      textKeys(line).forEach(send)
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
      const field = composerNear(panel)
      if (!field) return
      const text = held.current ?? ''
      if (text !== '') {
        held.current = ''
        insertText(field, text)
      }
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
  }, [fading, panel, input])

  useLayoutEffect(() => {
    if (waiting || held.current === null) return
    const text = release()
    if (searching) {
      toTerminal(text)
      return
    }
    const field = composerNear(panel)
    if (!field) return
    if (text !== '') insertText(field, text)
    salvage(field, input.current)
  })

  const showHeld = () => {
    const field = composerNear(panel)
    if (!field || held.current === null) return
    const text = held.current
    held.current = ''
    if (text !== '') insertText(field, text)
    if (!latest.current.coarse && panel.current?.contains(document.activeElement)) field.focus({ preventScroll: true })
  }
  const showing = useRef(showHeld)
  useLayoutEffect(() => {
    showing.current = showHeld
  })
  useEffect(() => {
    if (silent && !composing.current) showing.current()
  }, [silent])

  // 裏のタブに回しただけで、控えた字を入力欄へ吐き出さない
  useKeptLayoutEffect(() => {
    const element = panel.current
    const typing = input.current
    const field = element ? composerOf(element) : null
    return () => {
      const unfinished = composing.current && typing ? typing.value : ''
      const text = release() + unfinished
      composing.current = false
      if (field && text !== '') queueMicrotask(() => insertText(field, text))
    }
  }, [panel, input])

  return {
    start: () => {
      held.current ??= ''
    },
    type: (pressed: string) => {
      if (held.current === null) return false
      if ([...pressed].length === 1) {
        held.current += pressed
        return true
      }
      if (pressed === 'Backspace') {
        held.current = [...held.current].slice(0, -1).join('')
        return true
      }
      if (pressed === 'Enter' && held.current !== '') {
        held.current += '\n'
        return true
      }
      return false
    },
    write: (text: string) => {
      if (held.current === null) return false
      held.current += text
      return true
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
      if (held.current !== null) {
        held.current += text
        if (latest.current.silent) showHeld()
        return true
      }
      if (!latest.current.fading) return false
      const field = composerNear(panel)
      if (field) insertText(field, text)
      return true
    },
  }
}
