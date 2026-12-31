/**
 * エディタの中身（`ファイルビュアにエディタ機能を追加` 設計§6）。
 *
 * # 3層を重ねる
 *
 * `shiki` は**色付け器であってエディタではない**ので、打つのは `<textarea>` が
 * 受け持ち、その下に色付きの `<pre>` を敷く。行番号はさらに左へ置く。
 *
 * ```
 *   行番号      色付きの <pre>      透明な <textarea>
 *   （見せる）   （見せる）          （打つ。文字は透明）
 * ```
 *
 * # 組版は器へ1回だけ書く
 *
 * 3層の文字が1ピクセルでもずれると、**カーソルが文字の上から外れる**。「同じ指定を
 * 3箇所へ書く」で揃えると**2箇所が直されて1箇所が取り残される余地**が残るので、
 * **器（`file-editor-stack`）へ1回書いて、3層は継承で受け取る**。ずれる余地を
 * 構造から消す。
 *
 * # 打った行は、同じ描画で色を付け直す
 *
 * 打つ層の字は透明で、**見えるのは色付きの層だけ**である。色付けを打ち終わりまで
 * 待つと、続けて打っている間は打った字が見えない（2026-12-31 の利用者の指摘）。
 *
 * `shiki` は同期・CPU 依存なので、全部は付け直さない。[`createLinePainter`] が
 * 変わった行だけを付け直し、後ろの行まで及ぶ時（コードの囲みを開いた時など）は
 * 数ミリ秒ずつに分けて続ける。まだの行は前の色のまま出る（字は新しい）。
 *
 * # 見えている行の前後だけを描く
 *
 * 全部の行を打鍵のたびに作り直すと、長いファイルで打つのが遅れる。折り返さないので
 * 行の高さはどれも同じで、上の描かない分は高さだけの箱で場所を取る。
 */

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react'
import { flushSync } from 'react-dom'

import { 字下げする, 字下げを戻す } from '@/lib/fileIndent'
import { createLinePainter, type LinePainter, type LineToken } from '@/lib/highlight'
import { useKeptEffect } from '@/lib/pjtTabScope'

/**
 * 色付けを諦める大きさ。
 *
 * 整形 Markdown の既定（`FORMAT_DEFAULT_LIMIT`）と同じ 256KiB に揃えてある。
 * **別の数にすると「大きい」の意味が面によって変わる。**
 */
export const PAINT_LIMIT = 256 * 1024

/** 打鍵と同じ描画で色付けに使う時間（ミリ秒） */
const 描画中の持ち時間 = 4
/** 残りを裏で続ける時の、1回ぶんの時間（ミリ秒） */
const 裏の持ち時間 = 6
/** 大きさをまだ測れていない間に描く行数 */
const 測る前の行数 = 200

/** 描く行の決め方。`'全部'` は大きさを測れない環境 */
type 窓の形 = { 行の高さ: number; 一画面: number; 起点: number } | '全部' | null

/** 字下げ1つぶんの既定。**中身から推定しない**（設計§6-6）。 */
export const DEFAULT_INDENT = '  '

interface Props {
  value: string
  readOnly?: boolean
  onChange: (次: string) => void
  /** `Ctrl+S`／`Cmd+S` の行き先。**押せるかは呼ぶ側が決める** */
  onSave: () => void
  /**
   * 保存を押せるか。**ボタンと同じ述語を受け取る**（設計§6-7）——
   * ここで別の条件を書くと「ボタンは押せないのに鍵盤では保存できる」が起こる。
   */
  保存できる: boolean
  /** 色付けの言語を決めるための道 */
  path: string
  /** 読み上げ用の名前 */
  ラベル: string
  /** 字下げ1つぶん */
  インデント?: string
  /**
   * 打つ層（`<textarea>`）を外から掴むための道。**探す窓が当たりを示すのに要る。**
   *
   * **送り（スクロール）を持っているのは打つ層だけ**なので、当たりへ飛ぶときは
   * ここを動かす。色の層・番号の層は `transform` で追従しており、**直接動かすと
   * 次の送りで上書きされる**——一瞬だけ合ってすぐずれる、という最も追いにくい
   * 壊れ方になる。
   */
  打つ層Ref?: RefObject<HTMLTextAreaElement | null>
  印?: 打つ層の印 | null
}

export interface 打つ層の印 {
  当たり: readonly (readonly [number, number])[]
  いま: number
}

function 色の付け方({ color, fontStyle = 0 }: LineToken): CSSProperties {
  const 様 = Math.max(0, fontStyle)
  const 線 = [様 & 4 ? 'underline' : '', 様 & 8 ? 'line-through' : ''].filter(Boolean).join(' ')
  return {
    color: color || undefined,
    fontStyle: 様 & 1 ? 'italic' : undefined,
    fontWeight: 様 & 2 ? 'bold' : undefined,
    textDecoration: 線 || undefined,
  }
}

/** 色付きの1行。**`innerHTML` を使わない**（中身は利用者のファイルである）。 */
const 色の行 = memo(function 色の行({ 字, 色 }: { 字: string; 色: readonly LineToken[] | null }) {
  const 素の字 = 字.endsWith('\r') ? 字.slice(0, -1) : 字
  return (
    <div>
      {素の字 === ''
        ? '\n'
        : 色 === null
          ? 素の字
          : 色.map((一片, i) => (
              <span key={i} style={色の付け方(一片)}>
                {一片.content}
              </span>
            ))}
    </div>
  )
})

export function FileEditor({
  value,
  readOnly = false,
  onChange,
  onSave,
  保存できる,
  path,
  ラベル,
  インデント = DEFAULT_INDENT,
  打つ層Ref,
  印 = null,
}: Props) {
  const 内なる打つ層 = useRef<HTMLTextAreaElement>(null)
  /** **渡されたらそれを使う。** 2つ持つと、外から掴めるものと中で使うものがずれる */
  const 打つ層 = 打つ層Ref ?? 内なる打つ層
  const 色の層 = useRef<HTMLPreElement>(null)
  const 番号の層 = useRef<HTMLDivElement>(null)
  const 印の層 = useRef<HTMLPreElement>(null)
  /** 1行ぶんの高さを持つ見えない箱。倍率が変わると大きさが変わる */
  const 物差し = useRef<HTMLDivElement>(null)
  const [用意, set用意] = useState<{ path: string; painter: LinePainter } | null>(null)
  const [, set色の版] = useState(0)
  const [窓, set窓] = useState<窓の形>(null)
  const 窓Ref = useRef<窓の形>(null)
  /** いま画面に描いてある行の範囲と、全部の行数 */
  const 描いた範囲 = useRef<readonly [number, number, number]>([0, 0, 0])
  /**
   * 次の `Tab` を焦点移動に譲るか（設計§6-6）。
   *
   * **`Tab` を奪ったままにすると、鍵盤だけで画面から出られなくなる。** `Escape` で
   * 1回だけ譲る形は CodeMirror や Monaco が採っている定石である。
   */
  const [逃げる, set逃げる] = useState(false)

  const 重い = value.length > PAINT_LIMIT
  const 行 = useMemo(() => value.split('\n'), [value])
  const 行数 = 行.length
  /** 桁が増えても本文が横へずれないよう、**総行数から先に幅を決める**（設計§6-5）。 */
  const 桁 = String(行数).length
  const 字の余白 = `${桁 + 2.5}ch`

  // 裏の PJT タブから戻るたびに作り直すと、色が一度消える
  useKeptEffect(() => {
    if (重い) return
    let 生きている = true
    void createLinePainter(path).then((painter) => {
      if (生きている && painter) set用意({ path, painter })
    })
    return () => {
      生きている = false
    }
  }, [path, 重い])

  const 塗り手 = !重い && 用意?.path === path ? 用意.painter : null
  // **描画の中で済ませる。** effect へ回すと、打った字が色の無いまま1コマ出る
  if (塗り手) {
    塗り手.update(value)
    塗り手.run(描画中の持ち時間)
  }

  useEffect(() => {
    if (塗り手 === null) return
    let 待ち: ReturnType<typeof setTimeout>
    const 続ける = () => {
      const [先, 末] = 描いた範囲.current
      const 前 = Array.from({ length: 末 - 先 }, (_, i) => 塗り手.tokens(先 + i))
      const 残り = 塗り手.run(裏の持ち時間)
      if (前.some((色, i) => 色 !== 塗り手.tokens(先 + i))) set色の版((版) => 版 + 1)
      if (残り) 待ち = setTimeout(続ける, 0)
    }
    待ち = setTimeout(続ける, 0)
    return () => clearTimeout(待ち)
  }, [塗り手, value])

  let 先 = 0
  let 末 = 行数
  if (窓 === null) {
    末 = Math.min(行数, 測る前の行数)
  } else if (窓 !== '全部') {
    // 中身が短くなった直後は、起点が末尾より後ろに残っている
    const 起点 = Math.min(窓.起点, Math.max(0, 行数 - 窓.一画面))
    先 = Math.max(0, 起点 - 窓.一画面)
    末 = Math.min(行数, 起点 + 窓.一画面 * 2)
  }
  const 上の高さ = 窓 !== null && 窓 !== '全部' ? 先 * 窓.行の高さ : 0

  useLayoutEffect(() => {
    描いた範囲.current = [先, 末, 行数]
  })

  const 窓を置く = useCallback((次: 窓の形) => {
    窓Ref.current = 次
    set窓(次)
  }, [])

  const 測る = useCallback(() => {
    const 打つ = 打つ層.current
    // 裏に回っている間（高さ 0）は、前の寸法のまま
    if (!打つ || !物差し.current || 打つ.clientHeight <= 0) return
    // 指定の行送り（16.2px）と実際の1行（16.1875px）は食い違い、何千行も下ではずれになる
    const 行の高さ =
      parseFloat(getComputedStyle(物差し.current).height) || parseFloat(getComputedStyle(打つ).lineHeight)
    if (!(行の高さ > 0)) {
      窓を置く('全部')
      return
    }
    const 一画面 = Math.ceil(打つ.clientHeight / 行の高さ) + 1
    const 前 = 窓Ref.current
    if (前 !== null && 前 !== '全部' && 前.行の高さ === 行の高さ && 前.一画面 === 一画面) return
    窓を置く({ 行の高さ, 一画面, 起点: Math.floor(打つ.scrollTop / 行の高さ) })
  }, [打つ層, 窓を置く])

  /** 打つ層の送りを、見せる2層へ写し（設計§6-1 の条件3）、描く行を追従させる。 */
  const 送りを合わせる = useCallback(
    (送りの最中 = false) => {
      const 打つ = 打つ層.current
      if (!打つ) {
        return
      }
      for (const 層 of [色の層.current, 印の層.current]) {
        if (層) 層.style.transform = `translate(${-打つ.scrollLeft}px, ${-打つ.scrollTop}px)`
      }
      if (番号の層.current) {
        番号の層.current.style.transform = `translateY(${-打つ.scrollTop}px)`
      }
      const いま = 窓Ref.current
      if (いま === null || いま === '全部') return
      const 見える先 = Math.floor(打つ.scrollTop / いま.行の高さ)
      const [描いた先, 描いた末, 全行] = 描いた範囲.current
      const 外 = 見える先 < 描いた先 || (描いた末 < 全行 && 見える先 + いま.一画面 > 描いた末)
      if (!外 && Math.abs(見える先 - いま.起点) <= いま.一画面 / 2) return
      const 次 = { ...いま, 起点: 見える先 }
      // 描いていない所まで一気に飛んだら、その場で描く（次のコマが空白になる）
      if (送りの最中 && 外) flushSync(() => 窓を置く(次))
      else 窓を置く(次)
    },
    [打つ層, 窓を置く],
  )

  useLayoutEffect(() => {
    測る()
    if (typeof ResizeObserver === 'undefined') return
    const 見張り = new ResizeObserver(() => {
      測る()
      // 裏から戻ると送りが先頭へ戻ることがあり、送りの出来事は起きない
      送りを合わせる()
    })
    for (const 相手 of [打つ層.current, 物差し.current]) {
      if (相手) 見張り.observe(相手)
    }
    return () => 見張り.disconnect()
  }, [測る, 送りを合わせる, 打つ層])

  // 中身が入れ替わったとき（別のファイルを開いた・保存した）も合わせ直す
  useLayoutEffect(() => {
    送りを合わせる()
  }, [value, 送りを合わせる])

  const 塗る印 = useMemo(() => {
    if (印 === null || 印.当たり.length === 0) return null
    const 片: React.ReactNode[] = []
    let 先頭 = 0
    印.当たり.forEach(([から, まで], i) => {
      if (から > 先頭) 片.push(value.slice(先頭, から))
      片.push(
        <mark key={i} data-current={i === 印.いま || undefined}>
          {value.slice(から, まで)}
        </mark>,
      )
      先頭 = まで
    })
    片.push(value.slice(先頭))
    return 片
  }, [印, value])

  useKeptEffect(() => {
    const 打つ = 打つ層.current
    const いま = 印の層.current?.querySelector<HTMLElement>('mark[data-current]')
    if (!打つ || !いま) return
    const 左の余白 = 番号の層.current?.offsetWidth ?? 0
    const 行の高さ = いま.offsetHeight
    const 窓の下 = 48
    if (いま.offsetTop < 打つ.scrollTop + 窓の下 || いま.offsetTop + 行の高さ > 打つ.scrollTop + 打つ.clientHeight) {
      打つ.scrollTop = Math.max(0, いま.offsetTop - 打つ.clientHeight / 3)
    }
    if (いま.offsetLeft < 打つ.scrollLeft + 左の余白 || いま.offsetLeft + いま.offsetWidth > 打つ.scrollLeft + 打つ.clientWidth) {
      打つ.scrollLeft = Math.max(0, いま.offsetLeft - 左の余白 - 打つ.clientWidth / 4)
    }
    送りを合わせる()
  }, [塗る印, 打つ層, 送りを合わせる])

  const 鍵盤 = useCallback(
    (出来事: React.KeyboardEvent<HTMLTextAreaElement>) => {
      const 打つ = 出来事.currentTarget
      // **`Ctrl+S`／`Cmd+S`。** 止めないとブラウザのページ保存が始まる（設計§6-7）
      if ((出来事.ctrlKey || 出来事.metaKey) && 出来事.key.toLowerCase() === 's') {
        出来事.preventDefault()
        if (保存できる) {
          onSave()
        }
        return
      }
      if (readOnly) return
      if (出来事.key === 'Escape') {
        // **止めない。** 探す帯など、外側が `Escape` で閉じる道を塞がない
        set逃げる(true)
        return
      }
      if (出来事.key === 'Tab') {
        if (逃げる) {
          // 1回だけ譲る。**止めないので、ブラウザが次の要素へ移す**
          set逃げる(false)
          return
        }
        出来事.preventDefault()
        const 効かせる = 出来事.shiftKey ? 字下げを戻す : 字下げする
        const 結果 = 効かせる(打つ.value, 打つ.selectionStart, 打つ.selectionEnd, インデント)
        onChange(結果.text)
        // **React が値を書き戻したあとに選択を置く。** 先に置くと、書き戻しで消える
        requestAnimationFrame(() => {
          打つ.setSelectionRange(結果.start, 結果.end)
        })
        return
      }
      if (逃げる) {
        set逃げる(false)
      }
    },
    [逃げる, インデント, onChange, onSave, 保存できる, readOnly],
  )

  return (
    <div className="file-editor-stack relative h-full w-full overflow-hidden font-mono">
      {/* **行番号。** 選択にもコピーにも付いてこない——付くと、貼ったときに壊れる */}
      <div
        aria-hidden
        className="file-editor-gutter pointer-events-none absolute top-0 left-0 select-none"
        style={{ width: `${桁 + 2}ch` }}
        ref={番号の層}
      >
        {上の高さ > 0 && <div style={{ height: 上の高さ }} />}
        {Array.from({ length: 末 - 先 }, (_, i) => (
          <div key={先 + i}>{先 + i + 1}</div>
        ))}
      </div>
      {/* **色付きの層。** 打つ層の真下に重なる。

          **行番号のぶんの空けかたを、打つ層と同じ `padding-left` で書く**（設計§6-2）。
          片方を `left` で寄せると、**同じ位置に見えていても組版の値が食い違う**——
          `padding` は器から継承されないので、**揃っていることを誰も見張れない**。
          実ブラウザで両層の組版を突き合わせる検査（`打つ層と見せる層の組版が…`）は、
          この食い違いを捕まえるために在る。 */}
      {塗る印 !== null && (
        <pre
          aria-hidden
          data-testid="file-editor-marks"
          className="file-editor-marks pointer-events-none absolute top-0 left-0"
          style={{ paddingLeft: 字の余白 }}
          ref={印の層}
        >
          {塗る印}
        </pre>
      )}
      <pre
        aria-hidden
        className="file-editor-paint pointer-events-none absolute top-0 left-0"
        style={{ paddingLeft: 字の余白 }}
        ref={色の層}
      >
        {上の高さ > 0 && <div style={{ height: 上の高さ }} />}
        {Array.from({ length: 末 - 先 }, (_, i) => (
          <色の行 key={先 + i} 字={行[先 + i]} 色={塗り手?.tokens(先 + i) ?? null} />
        ))}
      </pre>
      <textarea
        data-testid="file-editor"
        className="file-editor file-scroll absolute top-0 h-full w-full resize-none overflow-auto border-0 bg-transparent outline-none"
        style={{ paddingLeft: 字の余白 }}
        wrap="off"
        spellCheck={false}
        aria-label={ラベル}
        value={value}
        readOnly={readOnly}
        ref={打つ層}
        onScroll={() => 送りを合わせる(true)}
        onKeyDown={鍵盤}
        onChange={(出来事) => {
          if (!readOnly) onChange(出来事.target.value)
        }}
      />
      <div
        aria-hidden
        ref={物差し}
        className="file-editor-ruler pointer-events-none invisible absolute top-0 left-0"
      >
        {'\u00a0'}
      </div>
      {/* **逃げ道は、存在を知られて初めて逃げ道になる**（設計§6-6）。焦点があるときだけ出す */}
      <p
        data-testid="file-editor-hint"
        className="file-editor-hint pointer-events-none absolute right-1 bottom-1 opacity-0"
      >
        {readOnly ? '読み取り専用' : 'Tab で字下げ／Escape のあと Tab で次へ'}
      </p>
      {重い && (
        <p data-testid="file-paint-heavy" className="file-editor-note pointer-events-none absolute bottom-1 left-1 text-amber-300">
          大きいので色を付けていません
        </p>
      )}
    </div>
  )
}
