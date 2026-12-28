import { render, screen, within } from '@testing-library/react'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { resetDockKeys } from '@/lib/dockKeys'
import { LivePanel, RELAY_TITLE } from './RelayPanel'

const ROOT = resolve(__dirname, '../../../../fixtures')
const COMPOSER_SCREENS =
  /^(after-turn|welcome|working|working-long|numbered-echo|held-peer-notice|rewind-idle-empty-input|rewind-restored-in-input|rewind-summarized)$/u

const fixtures = ['v2.1.358/screens', 'v2.1.354/screens', 'v2.1.353/screens', 'v2.1.232/screens', 'v2.1.228/screens', 'synthetic/screens'].flatMap((folder) =>
  readdirSync(join(ROOT, folder))
    .filter((file) => file.endsWith('.txt'))
    .map((file) => ({ folder, name: file.slice(0, -'.txt'.length) })),
)
const CROPPED_BY_HOST = 'btw-while-working'
const windows = fixtures.filter(({ name }) => !COMPOSER_SCREENS.test(name) && name !== CROPPED_BY_HOST)
const NEW = ['permission-rule-add', 'permissions-heading', 'permissions-list', 'sandbox-list', 'settings-auto-compact-window', 'settings-config-open', 'settings-config-toggle']
const composers = fixtures.filter(({ name }) => COMPOSER_SCREENS.test(name))

const LEFTOVERS: [string, RegExp][] = [
  ['枠の罫線', /[│╭╮╰╯╌]/u],
  ['英語の問い', /Do you want/u],
  ['英語の Yes / No', /(?<![A-Za-z-])(Yes|No),|^(Yes|No)$/mu],
  ['ctrl+ の文', /ctrl\+[a-z] to/iu],
  ['省略の行', /more lines|lines? hidden/iu],
  ['足元の英語', /tab to amend|esc to (cancel|close)|enter to (confirm|select|submit)/iu],
  ['状態の字', /[\u2718\u2714\u25EF]/u],
  ['巻き戻しの英語', /The conversation|The code (will|has)|Messages (after|before)|Summarizing|Restore to the point|Restored files|Summarize up to/u],
  ['道具の窓の英語', /Claude wants|only allowing|Use skill|Claude may use|About the|Tool use|\(MCP\)|allow reading from/u],
  ['設定の名前', /Auto-compact|Show tips|Reduce motion|Thinking mode|Session recap|Rewind code|Verbose output|Default permission mode|Theme mode|Copy on select|Editor mode|Local notifications|Output style|ANSI colors|New custom theme|For complex work|For your toughest|Most efficient|Fastest for/u],
  ['タブの英語', /^(Recently blocked|Auto mode|Workspace|Installed|Built-in|Marketplaces|Overrides|Discover)$/mu],
  ['英語の決まり文句', /\b(seconds?|minutes?|days?|weeks?) ago\b|No code changes|Code changes unknown|files changed/u],
]

function shownText(panel: HTMLElement): string {
  const copy = panel.cloneNode(true) as HTMLElement
  copy.querySelectorAll('textarea, pre, [data-testid="relay-command"], [data-testid="relay-diff"], [data-testid="relay-screen"].decision-surface').forEach((node) => node.remove())
  return [...copy.querySelectorAll('h2, p, span, b, button, dt, dd, li, summary')].map((node) => node.textContent ?? '').join('\n')
}

function bracketed(panel: HTMLElement): string[] {
  return [...panel.querySelectorAll('h2, button, dt, summary, .decision-kind, .relay-tab, .relay-badge, .relay-adjust-label')]
    .filter((node) => node.closest('[data-user-text]') === null)
    .map((node) => node.textContent ?? '')
    .filter((text) => /（[^（）]*）|(?<=\s|[^\x20-\x7e])\([^()]*\)|^\([^()]*\)/u.test(text))
}

function problemsOf({ folder, name }: { folder: string; name: string }): string[] {
  const text = readFileSync(join(ROOT, folder, `${name}.txt`), 'utf8')
  const { unmount } = render(<LivePanel cardId="c" relay={{ text, requested_at: 1, rev: 1, decides: true }} />)
  const panel = screen.getByTestId('screen-relay')
  const title = within(panel).getByTestId('relay-title').textContent ?? ''
  const shown = shownText(panel)
  const found: [string, boolean][] = [
    ['文の途中から始まる見出し', !/^[\p{L}\p{N}"'「『（(]/u.test(title)],
    ['文の途中で終わる見出し', /[…:：,、]$/u.test(title)],
    ...LEFTOVERS.map(([what, pattern]): [string, boolean] => [`${what}「${shown.match(pattern)?.[0]}」`, pattern.test(shown)]),
    ...bracketed(panel).map((words): [string, boolean] => [`括弧の補足「${words}」`, true]),
  ]
  if (/^permission(?!s)/u.test(name)) {
    found.push(
      ['等幅の貼り付け', panel.querySelector('pre.relay-mono') !== null],
      ['中身の分からない見出し', title === RELAY_TITLE],
      ['許可のボタンが無い', panel.querySelector('.decision-btn[data-side="yes"]') === null],
      ['拒否のボタンが無い', panel.querySelector('.decision-btn[data-side="no"]') === null],
    )
  }
  unmount()
  return found.filter(([, bad]) => bad).map(([what]) => `${folder}/${name}：${what}`)
}

beforeEach(() => resetDockKeys())

describe('実物の窓の写しを、全部カードで出す', () => {
  it('写しが揃っている', () => {
    expect(windows.length).toBeGreaterThan(20)
    expect(windows.filter(({ name }) => /^permission(?!s)/u.test(name)).length).toBeGreaterThanOrEqual(17)
    expect(windows.map(({ name }) => name)).toEqual(expect.arrayContaining(NEW))
  })

  it('どの窓の写しも、端末の線・英語の決まり文句・切れ端の見出し・括弧の補足を残さない', () => {
    expect(windows.flatMap(problemsOf)).toEqual([])
  }, 60_000)
})

describe('入力欄が見えている写しは、サーバーが選択待ちと見ないので台にならないため、描く試験から外す', () => {
  it.each(composers)('$folder/$name には入力欄が見えている', ({ folder, name }) => {
    const lines = readFileSync(join(ROOT, folder, `${name}.txt`), 'utf8').split('\n')
    const at = lines.findLastIndex((line) => /^❯/u.test(line))
    expect(lines[at - 1]).toMatch(/^─{8,}/u)
    expect(lines[at + 1]).toMatch(/^─{8,}/u)
  })
})
