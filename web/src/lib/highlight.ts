/**
 * 差分のシンタックスハイライト（設計§10）。
 *
 * # 開いたツールコールの分だけを色付けする
 *
 * 履歴には数百のツールコールが並ぶ。全部を先に色付けすると、見ていない差分のために
 * CPU とメモリを使うことになる。ここでは**展開されたツールコールの差分だけ**を
 * 対象にし、しかもハイライタ本体は最初に必要になった瞬間に読み込む
 * （`import()` で分割する）。一覧画面の初期表示にハイライタを巻き添えにしない。
 *
 * # まとめて1回だけ用意する
 *
 * ハイライタの生成は重いので、1度だけ作って使い回す。言語とテーマを絞った
 * 「細粒度バンドル」を使い、正規表現エンジンも WASM を読まない JavaScript 実装にする。
 * ここを既定の `shiki` 本体にすると、使わない言語まで初期バンドルに載る。
 */

import type { HunkData, HunkTokens, TokenNode } from 'react-diff-view'

/**
 * 対応する言語の読み込み口。
 *
 * 動的 import の指定は**文字列リテラルで書く**こと。変数を混ぜるとバンドラが
 * 何を含めればよいか判断できず、実行時に読み込みが失敗する。
 */
const LANG_LOADERS = {
  typescript: () => import('@shikijs/langs/typescript'),
  tsx: () => import('@shikijs/langs/tsx'),
  javascript: () => import('@shikijs/langs/javascript'),
  jsx: () => import('@shikijs/langs/jsx'),
  python: () => import('@shikijs/langs/python'),
  rust: () => import('@shikijs/langs/rust'),
  json: () => import('@shikijs/langs/json'),
  toml: () => import('@shikijs/langs/toml'),
  yaml: () => import('@shikijs/langs/yaml'),
  markdown: () => import('@shikijs/langs/markdown'),
  shell: () => import('@shikijs/langs/shell'),
  css: () => import('@shikijs/langs/css'),
  html: () => import('@shikijs/langs/html'),
} as const

/** 拡張子 → 言語。トランスクリプトで実際によく出るものに絞る。 */
const EXTENSIONS: Record<string, keyof typeof LANG_LOADERS> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  py: 'python',
  rs: 'rust',
  json: 'json',
  toml: 'toml',
  yaml: 'yaml',
  yml: 'yaml',
  md: 'markdown',
  sh: 'shell',
  bash: 'shell',
  css: 'css',
  html: 'html',
}

const THEME = 'github-dark-default'
const MAX_LINE_CHARS = 2000

type Highlighter = {
  codeToHast: (
    code: string,
    options: { lang: string; theme: string; tokenizeMaxLineLength?: number; grammarState?: unknown },
  ) => unknown
  codeToTokensBase: (
    code: string,
    options: { lang: string; theme: string; tokenizeMaxLineLength?: number; grammarState?: unknown },
  ) => LineToken[][]
  getLastGrammarState: (hast: unknown) => unknown
}

let highlighter: Promise<Highlighter | null> | null = null

/** 拡張子から言語を決める。分からなければ色付けしない。 */
export function languageOf(filePath: string): string | null {
  const extension = filePath.split('.').pop()?.toLowerCase() ?? ''
  return Object.hasOwn(EXTENSIONS, extension) ? EXTENSIONS[extension] : null
}

/**
 * ハイライタを用意する（最初の1回だけ実際に読み込む）。
 *
 * 失敗しても `null` を返すだけにする。色が付かないだけで差分そのものは読めるので、
 * ここで例外を投げて画面を壊す価値はない。
 */
async function ensureHighlighter(): Promise<Highlighter | null> {
  if (!highlighter) {
    highlighter = (async () => {
      try {
        const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
          import('shiki/core'),
          import('shiki/engine/javascript'),
        ])
        return (await createHighlighterCore({
          themes: [import('@shikijs/themes/github-dark-default')],
          langs: Object.values(LANG_LOADERS).map((load) => load()),
          // WASM を読まない正規表現エンジン。ブラウザでの起動が速く、
          // 取得するファイルも増えない
          engine: createJavaScriptRegexEngine(),
        })) as unknown as Highlighter
      } catch {
        return null
      }
    })()
  }
  return highlighter
}

/** HAST のノードを react-diff-view の TokenNode へ写す（形はほぼ同じ）。 */
function toTokenNodes(value: unknown): TokenNode[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value as TokenNode[]
}

/** shiki が返す木から「行ごとのトークン列」を取り出す。 */
function linesOf(hast: unknown): TokenNode[][] {
  const root = hast as { children?: unknown[] } | undefined
  const pre = root?.children?.[0] as { children?: unknown[] } | undefined
  const code = pre?.children?.[0] as { children?: unknown[] } | undefined
  const lines = (code?.children ?? []).filter(
    (child) => (child as { type?: string }).type === 'element',
  )
  return lines.map((line) => toTokenNodes((line as { children?: unknown[] }).children))
}

/**
 * 差分の左右それぞれを色付けして、表示ライブラリが読める形にする。
 *
 * かたまり1つごとに、変更前・変更後をそれぞれ1つのコードとして色付けしてから行に
 * 切り分ける。1行ずつ色付けすると、複数行にまたがる文字列やコメントの色が壊れる。
 * 表示ライブラリは**行番号で**色を引くので、切り分けた行は行番号の位置へ置く
 * （先頭から詰めると、1行目から始まらないかたまりの色が別の行のものになる）。
 */
export async function tokenizeHunks(
  hunks: HunkData[],
  filePath: string,
): Promise<HunkTokens | null> {
  const lang = languageOf(filePath)
  if (!lang) {
    return null
  }
  const shiki = await ensureHighlighter()
  if (!shiki) {
    return null
  }

  const oldTokens: TokenNode[][] = []
  const newTokens: TokenNode[][] = []
  try {
    for (const hunk of hunks) {
      const oldLines: string[] = []
      const oldNumbers: number[] = []
      const newLines: string[] = []
      const newNumbers: number[] = []
      for (const change of hunk.changes) {
        if (change.type === 'delete') {
          oldLines.push(change.content)
          oldNumbers.push(change.lineNumber)
        } else if (change.type === 'normal') {
          oldLines.push(change.content)
          oldNumbers.push(change.oldLineNumber)
          newLines.push(change.content)
          newNumbers.push(change.newLineNumber)
        } else {
          newLines.push(change.content)
          newNumbers.push(change.lineNumber)
        }
      }
      placeLines(oldTokens, oldNumbers, linesOf(shiki.codeToHast(oldLines.join('\n'), { lang, theme: THEME })))
      placeLines(newTokens, newNumbers, linesOf(shiki.codeToHast(newLines.join('\n'), { lang, theme: THEME })))
    }
    return { old: oldTokens, new: newTokens }
  } catch {
    // 言語の判定を外した場合など。色が付かないだけで差分は読める
    return null
  }
}

export interface CodeTokens {
  lines: TokenNode[][]
  state: unknown
}

export async function tokenizeCode(code: string, lang: string, after?: unknown): Promise<CodeTokens | null> {
  if (!Object.hasOwn(LANG_LOADERS, lang)) {
    return null
  }
  const shiki = await ensureHighlighter()
  if (!shiki) {
    return null
  }
  try {
    const hast = shiki.codeToHast(code.replace(/\r\n?/g, '\n'), {
      lang,
      theme: THEME,
      tokenizeMaxLineLength: MAX_LINE_CHARS,
      grammarState: after,
    })
    return { lines: linesOf(hast), state: shiki.getLastGrammarState(hast) }
  } catch {
    return null
  }
}

function placeLines(target: TokenNode[][], numbers: readonly number[], lines: readonly TokenNode[][]): void {
  numbers.forEach((lineNumber, index) => {
    const tokens = lines[index]
    if (tokens !== undefined) {
      target[lineNumber - 1] = tokens
    }
  })
}

/** 1行の中の、同じ色で続く一片。`fontStyle` は 1=斜体 2=太字 4=下線 8=取り消し線 のビット。 */
export interface LineToken {
  content: string
  color?: string
  fontStyle?: number
}

export interface LinePainter {
  /** 新しい全文を渡す。変わった行の色だけを捨て、ほかの行の色は残す。同じ全文なら何もしない。 */
  update(text: string): void
  /** 残っている行を、最大 `budget` ミリ秒だけ色付けする（1行は必ず進む）。残りが在れば `true`。 */
  run(budget: number): boolean
  /** その行の色。`null` はまだ。付け直していない行には、同じ配列を返す。 */
  tokens(line: number): readonly LineToken[] | null
  readonly lines: readonly string[]
}

interface LineState {
  getInternalStack: (theme: string) => { equals: (other: never) => boolean } | undefined
}

interface PaintedLine {
  tokens: LineToken[] | null
  /** この色を付けた時の、前の行の終わりの状態 */
  from?: LineState
  out?: LineState
  /** 色を付け直すか、前の行の状態が変わっていないかを確かめる必要がある */
  check: boolean
}

function sameState(a: LineState | undefined, b: LineState | undefined): boolean {
  if (a === b) {
    return true
  }
  const left = a?.getInternalStack(THEME)
  const right = b?.getInternalStack(THEME)
  return left !== undefined && right !== undefined && left.equals(right as never)
}

/**
 * ファイル1枚を、行ごとに色付けする（`ファイルビュアにエディタ機能を追加` 設計§6-3）。
 * **エディタの色付き層が使う。**
 *
 * 行ごとに「その行の終わりの文法の状態」を覚えておき、打たれた行から付け直す。終わりの
 * 状態が前と同じになった所で止まるので、1打の付け直しはふつう1行で済む。全部を
 * 付け直すと、長いファイルでは打鍵の間に終わらない。
 *
 * ハイライタは[`ensureHighlighter`]の1つを差分の色付けと使い回す。
 * 言語が分からない・用意できない時は `null`。
 */
export async function createLinePainter(filePath: string): Promise<LinePainter | null> {
  const lang = languageOf(filePath)
  if (!lang) {
    return null
  }
  const shiki = await ensureHighlighter()
  if (!shiki) {
    return null
  }

  let text: string | null = null
  let lines: string[] = []
  let rows: PaintedLine[] = []
  /** これより前の行は、確かめる必要がない */
  let first = 0

  function paint(row: PaintedLine, line: string, before: LineState | undefined): void {
    // CRLF の `\r` は色付けにも画面にも渡さない
    const code = line.endsWith('\r') ? line.slice(0, -1) : line
    row.from = before
    try {
      const tokens = shiki!.codeToTokensBase(code, {
        lang: lang!,
        theme: THEME,
        tokenizeMaxLineLength: MAX_LINE_CHARS,
        grammarState: before,
      })
      row.tokens = (tokens[0] ?? []).map(({ content, color, fontStyle }) => ({ content, color, fontStyle }))
      row.out = shiki!.getLastGrammarState(tokens) as LineState | undefined
    } catch {
      row.tokens = [{ content: code }]
      row.out = before
    }
  }

  return {
    get lines() {
      return lines
    },
    tokens: (line) => rows[line]?.tokens ?? null,
    update(next) {
      if (next === text) {
        return
      }
      text = next
      const now = next.split('\n')
      const limit = Math.min(lines.length, now.length)
      let head = 0
      while (head < limit && lines[head] === now[head]) {
        head += 1
      }
      let tail = 0
      while (tail < limit - head && lines[lines.length - 1 - tail] === now[now.length - 1 - tail]) {
        tail += 1
      }
      const added = Array.from({ length: now.length - head - tail }, (): PaintedLine => ({ tokens: null, check: true }))
      // `splice` に広げて渡すと、行の多い貼り付けで引数の上限を超える
      rows = rows.slice(0, head).concat(added, rows.slice(rows.length - tail))
      const after = rows[head + added.length]
      if (after) {
        after.check = true
      }
      lines = now
      first = Math.min(first, head)
    },
    run(budget) {
      const until = performance.now() + budget
      while (first < rows.length) {
        const row = rows[first]
        if (row.check) {
          const before = rows[first - 1]?.out
          row.check = false
          if (row.tokens === null || !sameState(row.from, before)) {
            paint(row, lines[first], before)
            const next = rows[first + 1]
            if (next) {
              next.check = true
            }
            if (performance.now() >= until) {
              first += 1
              break
            }
          }
        }
        first += 1
      }
      while (first < rows.length && !rows[first].check) {
        first += 1
      }
      return first < rows.length
    },
  }
}
