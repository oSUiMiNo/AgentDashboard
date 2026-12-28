import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { resetDockKeys } from '@/lib/dockKeys'
import { useWsStore } from '@/stores/ws'
import { LivePanel } from './RelayPanel'

function cardOf(name: string) {
  const all = readFileSync(resolve(__dirname, `../../../../fixtures/v2.1.358/screens/${name}.txt`), 'utf8')
  const text = all.split(/^─{40,}\n/mu).at(-1)!
  render(<LivePanel cardId="c" relay={{ text, requested_at: 1, rev: 1, decides: true }} />)
  return screen.getByTestId('screen-relay')
}

beforeEach(() => resetDockKeys())

it('裏で動いている作業の一覧は、端末の英語を残さず、止めるボタンを出す', () => {
  const card = cardOf('tasks-running')
  expect(card).toHaveTextContent('動いている作業 2件')
  expect(card.textContent).not.toMatch(/background tasks|Shells|Background agents|running|stop/u)
  expect(within(card).getByRole('button', { name: /止める/u })).toBeInTheDocument()
  expect(card).toHaveTextContent('動いています · Haiku 5.5 xhigh')
})

it('終わった作業の行も、端末の英語と印を残さず、モデルの名前を分けない', () => {
  const card = cardOf('tasks-completed')
  expect(card.textContent).not.toMatch(/shell|Completed|done|✔/u)
  expect(card).toHaveTextContent('動いている作業 1件')
  expect(card).toHaveTextContent('終わった作業')
  expect(card).toHaveTextContent('終わりました · Haiku 5.5 xhigh')
})

it('裏で動いている作業の行だけに、回る輪を付ける', () => {
  const card = cardOf('tasks-running')
  const moving = [...card.querySelectorAll('.relay-line')].filter((row) => row.querySelector('.running-ring'))
  expect(moving.map((row) => row.querySelector('.relay-cell')?.textContent)).toEqual(['sleep 60', 'sleep 20 を流す係'])
  expect(card.querySelectorAll('.running-ring')).toHaveLength(2)
})

it('作業を1つ開いた窓は、項目と値に分け、「閉じる」の下に一覧へ戻るボタンを出す', () => {
  const card = cardOf('tasks-detail')
  expect([...card.querySelectorAll('dt')].map((name) => name.textContent)).toEqual(['いまの状態', '動いている時間', 'コマンド'])
  expect(card.textContent).not.toMatch(/Output|No output yet|enter\/space/u)
  expect([...card.querySelectorAll('dd')].map((value) => value.textContent)).toEqual(['動いています', '21秒', 'sleep 60'])
  expect(card.textContent?.match(/コマンド/gu)).toHaveLength(1)
  const buttons = within(card).getAllByRole('button').map((button) => button.querySelector('span')?.textContent ?? '')
  expect(buttons.filter((name) => /閉じる|戻る|止める/u.test(name))).toEqual(['閉じる', '戻る', '止める'])
})

it('作業の一覧で行を選んですぐ止めるときは、行に着いてから x を押す stop@ だけを送る', () => {
  const sent: string[] = []
  useWsStore.setState({
    relayKey: (_card, key) => {
      sent.push(key)
      return true
    },
  })
  vi.useFakeTimers()
  const card = cardOf('tasks-running')
  act(() => vi.advanceTimersByTime(5_000))
  const row = [...card.querySelectorAll<HTMLButtonElement>('[data-testid="relay-line"]')].find((one) =>
    one.textContent?.startsWith('sleep 20'),
  )!
  fireEvent.click(row, { detail: 1 })
  fireEvent.click(within(card).getByRole('button', { name: /止める/u }))
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(/^stop@\d+:● sleep 20 を流す係 +running · Haiku 5\.5 \(xhigh\)$/u)
  vi.useRealTimers()
})

it('作業のコマンドと出力は、状態や時間に似た字があっても訳さず、改行と字下げのまま出す', () => {
  const text = [
    '  done',
    '  shell',
    '',
    '  Status:   completed',
    '  Runtime:  1m 2s',
    '  Command:  for f in a b; do',
    '              echo running',
    '            done',
    '',
    '  Output',
    '  running tests',
    '    failed: 2',
    '',
    '',
    '  done',
    '  20s',
    '',
    '  ← to go back · x to stop · enter/space to close · esc to close',
  ].join('\n')
  render(<LivePanel cardId="c" relay={{ text, requested_at: 1, rev: 1, decides: true }} />)
  const card = screen.getByTestId('screen-relay')
  expect(within(card).getByTestId('relay-title').textContent).toBe('done')
  expect([...card.querySelectorAll('dd')].slice(0, 2).map((value) => value.textContent)).toEqual(['終わりました', '1分2秒'])
  expect(within(card).getByTestId('relay-command').textContent).toBe('for f in a b; do\n  echo running\ndone')
  expect(within(card).getByTestId('relay-screen').textContent).toBe('running tests\n  failed: 2\n\n\ndone\n20s')
})
