/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { isSelectionPrompt } from './keys'

const ここ = dirname(fileURLToPath(import.meta.url))

function 画面(...path: string[]): string {
  return readFileSync(resolve(ここ, '../../../fixtures', ...path), 'utf8')
}

const 陽性: [string, string[]][] = [
  ['広い幅 permission', ['v2.1.232', 'screens', 'permission.txt']],
  ['狭い幅 permission', ['v2.1.232', 'screens-narrow', 'permission.txt']],
  ['前の版 permission', ['v2.1.228', 'screens', 'permission.txt']],
  ['前の版 trust', ['v2.1.228', 'screens', 'trust.txt']],
  ['広い幅 multi-select', ['v2.1.232', 'screens', 'multi-select.txt']],
  ['狭い幅 multi-select', ['v2.1.232', 'screens-narrow', 'multi-select.txt']],
  ['広い幅 rewind', ['v2.1.232', 'screens', 'rewind.txt']],
  ['狭い幅 rewind', ['v2.1.232', 'screens-narrow', 'rewind.txt']],
  ['前の版 rewind', ['v2.1.228', 'screens', 'rewind.txt']],
  ['選択式の質問', ['synthetic', 'screens', 'ask-user-question.txt']],
]

const 陰性: [string, string[]][] = [
  ['広い幅 working', ['v2.1.232', 'screens', 'working.txt']],
  ['広い幅 working-long', ['v2.1.232', 'screens', 'working-long.txt']],
  ['狭い幅 working', ['v2.1.232', 'screens-narrow', 'working.txt']],
  ['広い幅 numbered-echo', ['v2.1.232', 'screens', 'numbered-echo.txt']],
  ['狭い幅 numbered-echo', ['v2.1.232', 'screens-narrow', 'numbered-echo.txt']],
  ['広い幅 after-turn', ['v2.1.232', 'screens', 'after-turn.txt']],
  ['狭い幅 after-turn', ['v2.1.232', 'screens-narrow', 'after-turn.txt']],
  ['前の版 after-turn', ['v2.1.228', 'screens', 'after-turn.txt']],
  ['広い幅 welcome', ['v2.1.232', 'screens', 'welcome.txt']],
  ['狭い幅 welcome', ['v2.1.232', 'screens-narrow', 'welcome.txt']],
  ['前の版 welcome', ['v2.1.228', 'screens', 'welcome.txt']],
  ['保留された連絡の通知', ['synthetic', 'screens', 'held-peer-notice.txt']],
]

describe('サーバ側の判定（session/asking.rs の is_asking）と同じ画面・同じ答え', () => {
  it.each(陽性)('選択待ち：%s', (_name, path) => {
    expect(isSelectionPrompt(画面(...path))).toBe(true)
  })

  it.each(陰性)('選択待ちでない：%s', (_name, path) => {
    expect(isSelectionPrompt(画面(...path))).toBe(false)
  })
})
