import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * レールの面の行き来（`lib/useRailPanes.ts`）が、**両方の画面に入っていること**をソースで固定する。
 *
 * # なぜソースを読むのか
 *
 * 入れ物が2つある（PJT 専用画面の `group-rail` と、セッション専用画面の `session-rail`）。
 * 片方だけ直すと、もう片方は読み上げにもキーボードにも現れないまま、緑が続く。
 * 実際に描く試験（`GroupView.rail.test.tsx`・`SessionView.rail.test.tsx`）は動作を見るが、
 * **面の印を付ける3つ目の場所（ファイルの列）は、画面を開かないと描かれない**ので、
 * 「在るべき所に書いてあるか」はここで見る（`close.test.ts` と同じ作り）。
 */

function 読む(rel: string): string {
  return readFileSync(resolve(process.cwd(), 'src', rel), 'utf8')
}

/** コメントを落とす。**呼び出しの有無を、コメントに書いた名前で満たさない**ため */
function コードだけ(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/** レールの開始タグ（`<div` から、最初の子 `{column}` の手前まで）を切り出す */
function レールの開始タグ(src: string, testId: string): string {
  const 目印 = src.indexOf(`data-testid="${testId}"`)
  expect(目印, `${testId} が見つからない`).toBeGreaterThan(-1)
  const 頭 = src.lastIndexOf('<div', 目印)
  const 尻 = src.indexOf('{column}', 目印)
  expect(頭, `${testId} の開始タグが見つからない`).toBeGreaterThan(-1)
  expect(尻, `${testId} の最初の子が見つからない`).toBeGreaterThan(目印)
  return src.slice(頭, 尻)
}

const GROUP = コードだけ(読む('components/GroupView/GroupView.tsx'))
const SESSION = コードだけ(読む('components/SessionView/SessionView.tsx'))
const FILE_COLUMN = コードだけ(読む('components/ProjectFiles/FileColumn.tsx'))
const HOOK = コードだけ(読む('lib/useRailPanes.ts'))

describe('PJT 専用画面のレール', () => {
  it('useRailPanes を呼ぶ', () => {
    expect(GROUP).toMatch(/\buseRailPanes\(railRef\)/)
  })

  it('レールに role="group" と読み上げの名前を付ける', () => {
    const tag = レールの開始タグ(GROUP, 'group-rail')
    expect(tag).toContain('role="group"')
    expect(tag).toContain('aria-label={RAIL_LABEL}')
  })
})

describe('セッション専用画面のレール', () => {
  const rail = SESSION.slice(SESSION.indexOf('function SessionRail('))

  it('useRailPanes を、compact の早期 return より前に呼ぶ', () => {
    const 呼び出し = rail.search(/\buseRailPanes\(railRef\)/)
    const 早期return = rail.indexOf('if (compact)')
    expect(呼び出し, 'SessionRail が useRailPanes を呼んでいない').toBeGreaterThan(-1)
    expect(早期return).toBeGreaterThan(-1)
    expect(呼び出し, '条件付きフックになっている').toBeLessThan(早期return)
  })

  it('レールに role="group" と読み上げの名前を付ける', () => {
    const tag = レールの開始タグ(rail, 'session-rail')
    expect(tag).toContain('role="group"')
    expect(tag).toContain('aria-label={RAIL_LABEL}')
  })

  it('横並び（compact）のときだけ、区画そのものが面になる', () => {
    // 中身のある区画と無い区画で同じ属性を渡すので、まとめて1つの物に書いてある
    expect(SESSION).toMatch(/'data-rail-pane': compact \? '' : undefined/)
    expect(SESSION).toMatch(/'data-rail-title': compact \? 名前 : undefined/)
  })

  it('レールの直接の子のセッションの面に印を付ける', () => {
    expect(SESSION).toMatch(/data-rail-pane=""\s+data-rail-title="セッション"/)
  })
})

describe('ファイルの列', () => {
  it('どちらのレールでも面として数えられる', () => {
    expect(FILE_COLUMN).toMatch(/data-rail-pane=""\s+data-rail-title="ファイル"/)
  })
})

describe('フックの取り込み', () => {
  it('焦点の輪の CSS を取り込む', () => {
    expect(HOOK).toContain("import '@/rail.css'")
    expect(読む('rail.css')).toMatch(/\[data-rail-pane\]:focus-visible\s*\{[^}]*outline:/)
  })
})
