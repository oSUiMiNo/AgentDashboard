import { useEffect, useLayoutEffect, useState } from 'react'
import type { RelayKeyName } from '@/lib/protocol'
import { textKeys } from '@/lib/relayKeys'
import type { ParsedRelay } from '@/lib/relayScreen'
import { amendState, amendTarget, amendText, type AmendSide } from './relayAmend'

export const AMEND_WAIT_MS = 4_000
export const AMEND_REFUSED = 'ターミナルが受け取りませんでした'

interface Run {
  phase: 'aim' | 'clear' | 'tab' | 'text'
  identity: string
  seq: number
}

export function useAmend({
  screen,
  identity,
  stamp,
  cursorAt,
  fading,
  latestSeq,
  refusalSince,
  send,
  aim,
  finish,
  fail,
}: {
  screen: ParsedRelay
  identity: string
  stamp: string
  cursorAt: number
  fading: boolean
  latestSeq: () => number
  refusalSince: (seq: number) => string | undefined
  send: (key: RelayKeyName) => boolean
  aim: (index: number) => void
  finish: () => void
  fail: (message: string | null) => void
}) {
  const [box, setBox] = useState<{ side: AmendSide; identity: string; touched: boolean } | null>(null)
  const [draft, setDraft] = useState<{ identity: string; text: string }>({ identity, text: '' })
  const [run, setRun] = useState<Run | null>(null)
  const text = draft.identity === (box?.identity ?? identity) ? draft.text : ''
  const state = box === null ? null : amendState(screen, box.side, amendText(text))
  const amended = state === 'placeholder' || state === 'other' || state === 'ours'
  const stillOurs = box?.touched === true && (state === 'other' || state === 'ours')

  const close = () => {
    setRun(null)
    setBox(null)
  }
  const stop = (message: string | null) => {
    setRun(null)
    fail(message)
  }
  const step = (phase: Run['phase'], keys: RelayKeyName[]) => {
    setBox((now) => now && { ...now, touched: true })
    if (keys.every(send)) setRun((now) => now && { ...now, phase })
    else setRun(null)
  }

  useLayoutEffect(() => {
    if (box === null) return
    if (run === null) {
      if (box.identity !== identity && !stillOurs) close()
      return
    }
    const refused = refusalSince(run.seq)
    if (refused !== undefined || fading) {
      stop(refused ?? null)
      return
    }
    const done = () => {
      close()
      finish()
    }
    if (run.phase === 'text') {
      if (state === 'ours') done()
      else if (run.identity !== identity && !stillOurs) close()
      return
    }
    if (run.identity !== identity) {
      close()
      return
    }
    const typeIn = () => step('text', textKeys(amendText(text)))
    if (run.phase === 'aim') {
      if (cursorAt < 0 || cursorAt !== amendTarget(screen, box.side)) return
      if (state === 'ours') done()
      else if (state === 'placeholder') typeIn()
      else if (state === 'bare') step('tab', ['tab'])
      else if (state === 'other') step('clear', ['tab'])
    } else if (run.phase === 'clear') {
      if (state === 'bare') step('tab', ['tab'])
    } else if (state === 'placeholder') {
      typeIn()
    }
  }, [run, box, identity, stamp, cursorAt, fading, state])

  useEffect(() => {
    if (run === null) return
    const timer = setTimeout(() => stop(AMEND_REFUSED), AMEND_WAIT_MS)
    return () => clearTimeout(timer)
  }, [run])

  return {
    side: box?.side ?? null,
    sending: run !== null,
    text,
    write: (next: string) => setDraft({ identity: box?.identity ?? identity, text: next }),
    open: (side: AmendSide) => setBox({ side, identity, touched: false }),
    back: () => {
      if (box?.touched && amended) send('tab')
      close()
    },
    submit: () => {
      if (box === null || run !== null || fading || amendText(text) === '') return
      setRun({ phase: 'aim', identity, seq: latestSeq() })
      aim(amendTarget(screen, box.side))
    },
  }
}
