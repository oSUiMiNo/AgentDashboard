import { cleanup, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import { resetDockKeys } from '@/lib/dockKeys'
import { ASIDE_ANSWERING } from './RelayAsideBody'
import { LivePanel } from './RelayPanel'
import { ASIDE_TITLE } from './relayWords'

function cardOf(name: string) {
  const all = readFileSync(resolve(__dirname, `../../../../fixtures/v2.1.358/screens/${name}.txt`), 'utf8').split('\n')
  const from = all.findIndex((line) => line.startsWith('  /btw '))
  const to = all.findLastIndex((line) => line.endsWith('esc to close'))
  render(<LivePanel cardId="c" relay={{ text: all.slice(from, to + 1).join('\n'), requested_at: 1, rev: 1, decides: true }} />)
  expect(screen.getByTestId('relay-title')).toHaveTextContent(ASIDE_TITLE)
  return (id: string) => screen.queryByTestId(`relay-aside${id}`)
}

beforeEach(() => resetDockKeys())

it('横道の質問は、質問と答えに分けて出し、答えの中の番号を選択肢にしない', () => {
  const part = cardOf('btw-answers')
  expect(part('-earlier')).toHaveTextContent('富士山の高さは？1行で。')
  expect(part('-question')).toHaveTextContent('日本の県を10個、理由つきで長めに説明して')
  expect(part('-answer')?.textContent).toContain('酪農・農業・海の幸が豊かなことで知られています。\n2. 青森県')
  expect(screen.queryAllByRole('radio')).toEqual([])
  expect(screen.queryByRole('button', { name: /決める/u })).toBeNull()
  expect(screen.getByRole('button', { name: /会話を分ける/u })).toBeInTheDocument()
})

it('答えを待つ間は、端末の字の代わりに待っている印を出す', () => {
  const part = cardOf('btw-answering')
  expect(part('-answering')).toHaveTextContent(ASIDE_ANSWERING)
  expect(part('-answer')).toBeNull()
})

it('1行ずつの答えは、つなげずにそのまま並べる', () => {
  expect(cardOf('btw-scroll')('-answer')?.textContent).toMatch(/^1\n2\n3\n/u)
})

it('横道の答えに窓の境目や罫線に似た行があるときも、答えのまま出し、選択肢にしない', () => {
  for (const mark of ['▔'.repeat(12), `▶ next\n    ${'─'.repeat(50)}`]) {
    const text = [
      '  /btw 手順は？',
      '',
      `    ${mark}`,
      '    1. first',
      '    2. second',
      '',
      '  c to copy · f to fork · esc to close',
    ].join('\n')
    render(<LivePanel cardId="c" relay={{ text, requested_at: 1, rev: 1, decides: true }} />)
    expect(screen.getByTestId('relay-aside-answer').textContent).toContain('1. first\n2. second')
    expect(screen.queryByTestId('relay-option')).toBeNull()
    expect(screen.queryByTestId('relay-decide')).toBeNull()
    cleanup()
  }
})
