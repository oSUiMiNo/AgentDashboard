/**
 * JSON の値を「項目名と値の組」で描く（構造化ビューの展開表示）。
 *
 * # なぜ生の JSON をそのまま出さないか
 *
 * 未知のレコードとツールコールの入力は、`JSON.stringify` のまま `<pre>` へ出していた。
 * `white-space: pre` は折り返さないので、実測では**1件で横 26,735px**（表示幅の約22倍）に
 * なり、右へ送らないと読めなかった。さらに項目名と値が同じ色・同じ字で並び、どこまでが
 * 名前かが目で追えない。
 *
 * **値を削らない。** 最上位から葉まで全部を出し、キーの並びは元の JSON の順のまま。
 * 加えて、呼ぶ側（[`TranscriptRow`]）は生の JSON を全文で読む道を別に残している。
 *
 * # 読み分け
 *
 * - 名前：`--fold-muted`（地に対して 5.44:1）の等幅。値より一段静か
 * - 文字列：`--muted-foreground`。**折り返す**（`pre-wrap` ＋ `anywhere`）ので、
 *   ハッシュや長い本文も窓の幅で読める
 * - 数・真偽・null：`--fold-muted` の等幅（文字列と見分ける）
 * - 入れ子：名前の行を分け、値の列の中へ同じ格子をもう1つ置く。字下げは格子が作る
 * - 配列：素の値だけの短い配列は1行。それ以外は1件1行で縦に積む
 *
 * **線も枠も色も増やさない。** 余白と字の濃さだけで分ける（`ui_design` の 1・45）。
 */

interface Props {
  value: unknown
}

/** JSON のオブジェクトか（配列と null を除く）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 1行に並べても読みやすい素の値か。 */
function isPrimitive(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
}

/** 素の値を1行で並べたときの見込みの長さ（文字数）。 */
function inlineLength(value: unknown): number {
  if (typeof value === 'string') {
    return value.length
  }
  return String(value).length
}

/** 1行に並べてよい配列の長さの上限（文字数）。 */
const INLINE_LIMIT = 60

/**
 * 1件ずつ組で描く配列の上限。
 *
 * **記録は最大 256KB まで来る**（パーサが切り詰める上限）。数千件の配列を1件ずつ
 * 要素にすると、開いた瞬間に数万ノードを作って画面が固まる。**上限を超えたら
 * JSON のまま出す**——並べ方は変わるが、値は1つも落とさない（要件「情報を削らない」）。
 */
const MAX_STRUCTURED_ITEMS = 200

/**
 * JSON の値の組。
 *
 * **オブジェクト以外が来てもよい。** ツールの結果は文字列や配列のことがあり、
 * 呼ぶ側で型ごとに分けると、分け方が2箇所（呼ぶ側とこの部品）に散る。
 */
export function RecordFields({ value }: Props) {
  if (!isRecord(value)) {
    return <ValueView value={value} />
  }
  const entries = Object.entries(value)
  if (entries.length === 0) {
    return <span className="record-literal">{'{}'}</span>
  }
  // **項目数にも同じ上限を置く。** 配列だけを逃がしても、数千キーのオブジェクトを
  // 開けば同じだけノードを作って画面が固まる（`file-history-snapshot` のような記録）
  if (entries.length > MAX_STRUCTURED_ITEMS) {
    return <pre className="record-json-fallback">{JSON.stringify(value, null, 2)}</pre>
  }
  return (
    <dl className="record-fields">
      {entries.map(([key, inner]) => (
        <div
          key={key}
          // **入れ子は名前の行を分ける。** 同じ行に並べると `message content text` と
          // 3つの名前が横に続き、3つの項目に見える。名前の下へ字下げして積む
          className={`record-field${isNested(inner) ? ' record-field-block' : ''}`}
        >
          <dt className="record-field-key">{key}</dt>
          <dd className="record-field-value">
            <ValueView value={inner} />
          </dd>
        </div>
      ))}
    </dl>
  )
}

/**
 * 値の列ではなく、名前の下へ積む値か（オブジェクト・オブジェクトを含む配列）。
 *
 * **素の値の列は格子に並べる**（1行で読み比べられる）。入れ子は行を分ける。
 */
function isNested(value: unknown): boolean {
  if (isRecord(value)) {
    return true
  }
  return (
    Array.isArray(value) &&
    value.some((item) => typeof item === 'object' && item !== null)
  )
}

/** 値ひとつ。型ごとの作り分けはここだけに置く。 */
function ValueView({ value }: { value: unknown }) {
  if (value === undefined) {
    // JSON には無い値。記録が壊れていても「無い」ことが分かるように出す
    return <span className="record-literal">undefined</span>
  }
  if (value === null) {
    return <span className="record-literal">null</span>
  }
  if (typeof value === 'string') {
    // **空文字を「何も無い」と混同させない。** 空の値は `""` と出す
    if (value === '') {
      return <span className="record-literal">{'""'}</span>
    }
    return <span className="record-string">{value}</span>
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return <span className="record-literal">{String(value)}</span>
  }
  if (Array.isArray(value)) {
    return <ArrayView items={value} />
  }
  if (isRecord(value)) {
    return <RecordFields value={value} />
  }
  return <span className="record-string">{String(value)}</span>
}

/**
 * 配列。
 *
 * **素の値だけの短い配列は1行**にする（`betas` のような小さな一覧を、縦に何行も
 * 積まない）。それ以外は1件1行——**長い配列を1行に並べると、折り返しで項目の切れ目が
 * 分からなくなる**。
 */
function ArrayView({ items }: { items: unknown[] }) {
  if (items.length === 0) {
    return <span className="record-literal">[]</span>
  }
  if (items.length > MAX_STRUCTURED_ITEMS) {
    return (
      <pre className="record-json-fallback">{JSON.stringify(items, null, 2)}</pre>
    )
  }
  const inline =
    items.every(isPrimitive) &&
    items.reduce<number>((sum, item) => sum + inlineLength(item) + 2, 0) <= INLINE_LIMIT
  if (inline) {
    return (
      <span className="record-array-inline">
        {items.map((item, index) => (
          <span key={index}>
            {index > 0 && <span className="record-separator">, </span>}
            <ValueView value={item} />
          </span>
        ))}
      </span>
    )
  }
  return (
    <div className="record-array">
      {items.map((item, index) => {
        // **オブジェクトの並びは、順番の札を付ける。** 付けないと、2件目以降が
        // 1件目の続きに見え、どこまでが1件か分からない（実物で確認）。
        // 素の値の並び（ハッシュの一覧など）は札を付けない——数が増えるだけで読む手掛かりにならない
        const indexed = !isPrimitive(item)
        return (
          <div
            key={index}
            className={`record-array-item${indexed ? ' record-array-item-indexed' : ''}`}
          >
            {indexed && <span className="record-array-index">#{index + 1}</span>}
            <div className="record-array-value">
              <ValueView value={item} />
            </div>
          </div>
        )
      })}
    </div>
  )
}
