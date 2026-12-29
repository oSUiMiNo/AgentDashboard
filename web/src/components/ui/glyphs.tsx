import { useId } from 'react'

/**
 * 手書きのインライン SVG の印（並べ替え設計§5-2）。
 *
 * # ライブラリを使い始めない
 *
 * `lucide-react` は依存に入っているが、**`web/src` から1件も使われていない**。
 * この PJT はアイコンですら自分で線を引いてきた（`方針.md` §6-3）——線の太さと
 * `viewBox` を自分で握れるほうが、`DESIGN.md` の寸法と揃えやすいためである。
 * ここで使い始めると、**同じ画面に2つの流儀が並ぶ**。
 *
 * # なぜ切り出したか
 *
 * まとめて操作の帯（§5-2）が、セッション画面と**同じ印**を使う。同じものを2度
 * 引くと、片方だけ直されて**同じ意味の印が2つの形になる**。
 *
 * # ここに在るのは印だけ
 *
 * **ボタンは `ui/power-button.tsx` にある。** セッション画面の電源ボタンは「点いているか」
 * 「起こし直せるか」「連打よけ」を抱えているので、印とは別の場所に置いてある——
 * **カードでも同じものを出す**ことになったので（細かい修正 設計§2-1）、`SessionView` の
 * 中から出したが、印と一緒にはしていない。
 *
 * **帯（まとめて操作）の電源は、いまも別物のまま。** あちらは「選んだうちの何枚に効くか」を
 * 持っており、**中身が違うものを1つにまとめない**。共有しているのは `PowerGlyph` だけである。
 */

/** 電源の印（設計§15-1）。**言葉は `aria-label` と `data-tip` に残す。** */
export function PowerGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 3v9" />
      <path d="M18.4 7a9 9 0 1 1-12.8 0" />
    </svg>
  )
}

/** 「終了」の印（設計§15-2）。**言葉は `aria-label` と `data-tip` に残す。** */
export function TrashGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 6h16" />
      <path d="M9 6V3.5h6V6" />
      <path d="m18.5 6-1 15h-11l-1-15" />
      <path d="M10 10.5v7" />
      <path d="M14 10.5v7" />
    </svg>
  )
}

/**
 * 「書き換える」の印（名前付け設計§9-6）。**絵文字は使わない**（`DESIGN.md` §14.4）。
 *
 * **2つの場所で共有している**——セッションに**名前を付ける**ボタンと、ファイルビュアの
 * **編集へ切り替える**トグルである。`DESIGN.md` §18.5 は「同じ印になる種別は、同じ印だと
 * 決めておく」と定めている——共有してよいが、**共有すると決めて書く**。だからここへ書く。
 * どちらも「この文字列をこれから書き換える」ことを指しており、**同じ画面には並ばない**。
 *
 * 鉛筆の軸と頭を、すき間を空けて塗りつぶす（利用者の指定・2026-12-06）。
 */
export function PencilGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        fill="currentColor"
        stroke="none"
        d="M3 21l1.2-4.2L16.8 4.2a2.4 2.4 0 0 1 3.4 3.4L7.2 19.8 3 21z"
      />
    </svg>
  )
}

/**
 * メモの印（メモ設計§6-4）。**罫の入った紙。**
 *
 * **鉛筆（[`PencilGlyph`]）と分ける。** あちらは「名前を付ける」で、こちらは
 * 「書き残す」——同じカードの同じあたりに並ぶので、**形が似ていると取り違える**。
 * 鉛筆は斜めの線1本、こちらは四角と横線にしてある。
 */
export function NoteGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 3h14a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" />
      <path d="M8 8h8" />
      <path d="M8 12h8" />
      <path d="M8 16h5" />
    </svg>
  )
}

/**
 * 「前へ／後ろへ」「上へ／下へ」の印（並べ替え設計§15-6）。**言葉は `aria-label` と `data-tip` に残す。**
 *
 * 帯（まとめて操作）に置き、1つ選んでいるときだけ出す——ドラッグ以外の道
 * （WCAG 2.2 SC 2.5.7）。向きは4つで、同じ山形を回して使う。
 */
export function ChevronGlyph({
  direction,
  className,
}: {
  direction: 'up' | 'down' | 'left' | 'right'
  className?: string
}) {
  const rotate = { up: 0, right: 90, down: 180, left: 270 }[direction]
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m6 15 6-6 6 6" transform={`rotate(${rotate} 12 12)`} />
    </svg>
  )
}

/**
 * 「閉じる」の印（細かい修正 設計§2-2・§9-1）。**言葉は `aria-label` と `data-tip` に残す。**
 *
 * **同じ絵が `GroupView` と `SessionView` に1文字違わず写されていた。** 片方だけ直されて
 * 同じ意味の印が2つの形になる前に、ここへ寄せた。
 *
 * **「面を閉じる」だけに使う。**「操作をやめる」は文字のまま残す（§9-1）——
 * 取り返しの付かなさが違うものを、同じ形にしない。
 */
export function CloseGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

/**
 * 「別の窓で開く」の印（細かい修正 設計・項目3）。**言葉は `aria-label` と `data-tip` に残す。**
 *
 * # `Expand` と書き分ける
 *
 * `DESIGN.md` §14.3 の一覧には **`Expand`（画面の中で大きくする）** が既にあるが、これは
 * **画面の外へ出す**——別物である。どちらも「広げる」に見えるので、書き分けが無いと
 * 次に足す人が `Expand` を流用する。
 *
 * # 形は2つだけ
 *
 * **右上の角が開いた四角**と、**そこから外へ出ていく矢印**。§18.4 の門（他と見分けが
 * 付くか・その意味に見えるか）に対し、**開いた角が「外へ通じている」ことを、絵の側で
 * 言っている**——閉じた四角＋矢印だと、ただの「送信」に寄る。
 *
 * 矢印は**1本の `path` に折り返しの角と軸をまとめて**描く。別々の要素にすると、
 * §18.2 の「要素は3つ以下」を矢印だけで使い切る。
 */
export function ExternalLinkGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {/* 右上の角が開いた四角 */}
      <path d="M19 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h6" />
      {/* 外へ出ていく矢印（角と軸で1本） */}
      <path d="M15 3h6v6M21 3l-9 9" />
    </svg>
  )
}

/**
 * 「設定」の印（細かい修正 設計§9-2）。**絵文字（`⚙️`）は使わない**（`DESIGN.md` §14.4 が
 * 禁止例に名指しで挙げている）。
 *
 * **歯は6枚。** はじめ「中心の輪＋8本の軸」で描いたが、**焼いて見たら太陽（明るさ調整）
 * だった**——`DESIGN.md` §18.4 の門は「他と見分けが付くか」だけでなく、**その意味に
 * 見えるか**を見る門である。歯を持たない図は、歯車の代わりにならない。
 *
 * 8枚だと 18px で歯が隣とくっついて丸に戻るので、**6枚**にしてある（実際に焼いて比べた）。
 * 歯先は平ら、谷は浅く、中心の穴は `r=3`。
 */
export function GearGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M 9.36 2.15 L 14.64 2.15 L 14.61 5.94 L 15.95 6.71 L 19.21 4.79 L 21.85 9.36 L 18.55 11.22 L 18.55 12.78 L 21.85 14.64 L 19.21 19.21 L 15.95 17.29 L 14.61 18.06 L 14.64 21.85 L 9.36 21.85 L 9.39 18.06 L 8.05 17.29 L 4.79 19.21 L 2.15 14.64 L 5.45 12.78 L 5.45 11.22 L 2.15 9.36 L 4.79 4.79 L 8.05 6.71 L 9.39 5.94 Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

export function InfoGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5.5" />
      <path d="M12 7.5h.01" />
    </svg>
  )
}

export function BranchGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 21V4" />
      <path d="M5 12c0-3 3-4 6-4h5" />
      <circle cx="19" cy="8" r="2.5" />
    </svg>
  )
}

/**
 * 「送信」の印（細かい修正 設計§6-1）。**入力欄まわりで唯一塗るもの**——
 * `DESIGN.md` §15.1「主要操作は1つだけ塗る」。
 *
 * **山形（`ChevronGlyph`）と見分けが付くこと**が、この絵に課された条件である（§18.4 の門）。
 * どちらも三角と線でできているので、**折り目の線を必ず入れる**——これが無いと、
 * 小さくしたときにただの三角になる。
 */
export function SendGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M21 3 3 10.5l8 2.5 2.5 8z" />
      <path d="M21 3 11 13" />
    </svg>
  )
}

/**
 * 「コピー」の印（細かい修正 設計§8-3）。**結果の文字（`コピーしました` /
 * `コピーできません`）は絵にしない**——成功と失敗が見分けられなくなる。
 *
 * **鉛筆（`PencilGlyph`）と見分けが付くこと**が条件である（§18.4 の門）。あちらは
 * 斜めの軸と先端、こちらは**2枚の紙が重なった形**で、線の向きがまったく違う。
 */
export function CopyGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
    </svg>
  )
}

/**
 * LAN のアドレスを写す印（LAN アドレス 設計§8-1）。
 *
 * **[`CopyGlyph`] と同じ形に「IP」を入れたもの。** 帯には写す操作が他にもあるので、
 * 素のコピーの絵だと**何を写すのかが分からない**（利用者の指摘・2026-09-05）。
 *
 * # なぜ別の部品にしたか
 *
 * [`CopyGlyph`] はサイドバーのパスのコピーでも使っている。**あちらに「IP」が出ると嘘になる。**
 *
 * # 文字を入れてよい理由
 *
 * 「アイコンに文字を入れる」を禁じているのは**ファイル一覧の Compact アイコン**についてで
 * （§16〜§19）、20px の器に種別を詰め込む話である。**操作アイコンは対象外**（§14.3・§15）で、
 * ここでは器が 40px あり、**1アイコン1メッセージ**（§20.6）がむしろ強まる。
 */
export function LanAddressGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {/* 手前の紙。**この中へ字を入れる**ので、他の線と重ならない大きさに保つ */}
      <rect x="9" y="9" width="11" height="11" rx="2" />
      {/* 奥の紙（左上へ覗く） */}
      <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
      {/*
        **字は塗りで描く。** 線で描くと `strokeWidth={2}` が乗って、
        11px の枠の中で潰れる。
      */}
      <text
        x="14.5"
        y="15"
        fill="currentColor"
        stroke="none"
        fontSize="7.5"
        fontWeight="700"
        textAnchor="middle"
        dominantBaseline="central"
      >
        IP
      </text>
    </svg>
  )
}

/**
 * 「溜まっている知らせ」の印（細かい修正 設計§7-4）。**1件以上あるときだけ出す**——
 * 常に出すと、押す意味のない印が画面に居座る。
 */
export function BellGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
    </svg>
  )
}

/**
 * 「足す」の印（帯設計§16-4・細かい修正 設計§4-3）。
 *
 * **全角の `＋` という文字ではなく、線で描く**（`DESIGN.md` §14.4）。✕・ゴミ箱・電源と
 * 同じ作りに揃える。
 *
 * **器や立体は持たせない。** この形は**一覧の枠のヘッダでも出る**ので、`DESIGN.md` §12.3
 * 「一覧の行に物質を持たせない」が効く。**形だけを直す。**
 */
export function PlusGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  )
}

/**
 * 「文字を小さく」の印（`ファイルビュアの文字を小さめに始め…` 設計）。
 *
 * **`PlusGlyph` と対で使う。** 全角の `−` という文字ではなく線で描くのは、
 * あちらと同じ理由（`DESIGN.md` §14.4）——**字形が機械ごとに変わると、線の太さが
 * 隣の印と揃わない。**
 */
export function MinusGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 12h14" />
    </svg>
  )
}

/**
 * 「探す」の印（`ファイルビュアの中を Ctrl+F で探せるようにする` 設計）。
 *
 * **輪と柄の2要素だけ**（`DESIGN.md` §18.2 の「1アイコンの要素数は3つ以下」）。
 * 輪は `r=7` で、24px の格子に対して外接 14px——§18.2 の下限（格子の70%＝約17px）は
 * **柄まで含めた外接**で満たす。
 *
 * **絵文字（🔍）は使わない**（§14.4 が名指しで禁じている）。
 */
export function SearchGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="10.5" cy="10.5" r="7" />
      <path d="M15.6 15.6 21 21" />
    </svg>
  )
}

/**
 * 「見る（整形して見る）」の印。ファイルビュアのトグルが、書ける／書けないで
 * 行き先を変える3状態の一角を占める（`書ける` 判定と並べて足した設計）。
 *
 * **[`SearchGlyph`]（虫眼鏡）と見分けが付くこと**が条件である（§18.4 の門）。
 * 同じツールバーに並ぶうえ、どちらも丸を持つので取り違えやすい組——あちらは
 * 正円1つに柄が生えた形、こちらは**横長のアーモンド＋瞳の丸**で、外形そのものが
 * 縦横比から違う。
 *
 * アーモンド（輪郭）と瞳の丸（`r=3`）の2要素だけ（`DESIGN.md` §18.2 の「要素数は
 * 3つ以下」）。外接の横幅は 3→21（24 のうち18＝75%）で、下限の70%を満たす。
 */
export function EyeGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 12C3 12 7 5.5 12 5.5C17 5.5 21 12 21 12C21 12 17 18.5 12 18.5C7 18.5 3 12 3 12Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

/**
 * 「生テキストで見る」の印。**書けない場所のファイル**でトグルに出る。
 *
 * **はじめは狭い窓で文字を落とすために足した**（`DESIGN.md` §39.6 のターミナルトグルと
 * 同じ手）。この帯には3つの工事が同時に入り、**折り返しを禁じたぶん、いちばん広い部品が
 * 入らなくなった**——約120px の文字を印1つ（28px）に替えて場所を作った。
 * **いまはどの幅でも印だけ**で、3状態（目・ペン・`<>`）を出し分けている。
 *
 * **書けない場所ではペンにしない。** 保存できないのにペンを出すと嘘になるので、
 * ここだけ `<>`（ソースをそのまま見る）が受け持つ。
 *
 * `<>` は**記号型**なので、塗り面積ではなく線の太さで §18.2 の下限を満たす
 * （24px の格子に対して 2px。記号型の下限は 1/8＝3px だが、ここは他の印と同じ
 * `strokeWidth={2}` に揃える——**帯の中で線の太さが1つだけ違うほうが目立つ**）。
 */
export function CodeGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m9 7-6 5 6 5" />
      <path d="m15 7 6 5-6 5" />
    </svg>
  )
}

/**
 * キーボードの印（設計§12）。**言葉は `aria-label` と `data-tip` に残す。**
 *
 * 端末へ文字を打つ唯一の入口に付ける。**絵文字（⌨）は使わない**——`DESIGN.md` §35.1 の
 * 台帳が増えるうえ、字形が機械ごとに変わるので線の太さを揃えられない。
 */
export function KeyboardGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="2" y="6" width="20" height="12" rx="2" />
      <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8" />
    </svg>
  )
}

/**
 * 「1つ上のフォルダへ」の印（細かい修正 設計§8-2。2026-09-05 の指定）。
 *
 * # なぜ `ChevronGlyph` では駄目だったのか
 *
 * **フェーズ1では「上向き矢印は足さない、`ChevronGlyph({direction:'up'})` がある」と決めた。
 * それを覆している。**
 *
 * 理由は意味と見た目の2つ。**山形は「前へ／後ろへ」（並びの中の移動）に割り当ててある**ので、
 * **階層を1つ上がる**という別の意味に同じ形を使うと、同じ絵が2つのことを指す。そして
 * 実物では**細い `^` がパスの区切り（`/`）や文字に紛れ、押せるものだと分からなかった**
 * ——利用者の指摘そのものである。
 *
 * # なぜこれだけ太いのか
 *
 * **`DESIGN.md` §18.2 は下限を型で分けている。** 外形が意味を持つ「面型」は塗り面積 40%以上、
 * **記号そのものが意味を持つ「記号型」は線の太さがグリッドの 1/8 以上**——24 のグリッドなら
 * **3px** である。矢印は記号型なので、**太さ3が下限であって、破っているのではなく満たしている**。
 *
 * **他の印が `strokeWidth={2}` なのは、それらが面型に寄っているため**（鉛筆・ゴミ箱・歯車は
 * 外形で読める）。**同じ理由で、細くすると真っ先に読めなくなるのがこの矢印である。**
 *
 * **軸を必ず描くこと。** 矢じりだけにすると山形へ戻り、区別が消える。
 */
export function ArrowUpGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={3}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 20V5.5" />
      <path d="M5 12.5 12 5l7 7.5" />
    </svg>
  )
}

export function SaveGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
      <path d="M7 3v4a1 1 0 0 0 1 1h7" />
    </svg>
  )
}

/**
 * 「エクスプローラで開く」と「VSCode で開く」の印が共有する、右上へ抜ける矢印
 * （サイドバーにエクスプローラで開くボタンが欲しい 設計§7-3）。2つの印を「塗った物＋外へ」の
 * 1組にそろえるため、同じ位置・同じ大きさで描く。
 */
const 外へ出る矢印 = 'M17 2.5h4.5V7M21.5 2.5 17.5 6.5'

/**
 * 「エクスプローラで開く」の印。**言葉は呼ぶ側の `aria-label` と `data-tip` に残す。**
 *
 * 塗ったフォルダが主役（幅は升目の 70% 以上＝`DESIGN.md` §18.2）で、矢印は右上に小さく
 * 添える。矢印はフォルダの面から 2 以上離す（§18.2 の隙間）——面に重ねると同じ色で
 * 塗りつぶされて消える。タブの段差は 3（18px で 2px 以上残る）。
 *
 * **塗りは `path` の側に置く。** `svg` の `fill` は `none` のまま（印の作法のテストが見る）。
 */
export function FolderOutGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        fill="currentColor"
        stroke="none"
        d="M2 10a2 2 0 0 1 2-2h4a2 2 0 0 1 1.6.8L11 11h6a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"
      />
      <path d={外へ出る矢印} />
    </svg>
  )
}

/**
 * 「VSCode で開く」の印。**VSCode の商標のロゴは使わない**（仮置き）。
 *
 * 塗った角丸の窓に `<>` を**抜き**で入れ、右上へ抜ける矢印を窓の外に置く。
 * `ExternalLinkGlyph`（線の四角）とは「塗りの塊か線か」の外形で、`CodeGlyph`（線の `<>`
 * だけ）とは窓の面で、`FolderOutGlyph` とはタブの有無と抜きの `<>` で見分ける
 * （6-B の判定で、線の窓だと `ExternalLinkGlyph` と同じ外形になると分かった）。
 * 抜きの太さと縁からの距離はどちらも 2 以上（§18.2）。上の帯は描かない（14px で消える）。
 * 窓は主役として升目の 70% 以上（幅 17）。下端は `FolderOutGlyph` とそろえて 22 にする
 * （同じ枠で 2px 隣に並ぶので、下端が 1 ずれると目に付く）。
 *
 * 抜きは `mask` で作る。同じ画面に何個並んでも取り違えないよう、`id` は `useId` で分ける。
 */
export function EditorOutGlyph({ className }: { className?: string }) {
  const 抜き = `editor-out-${useId().replace(/[^\w-]/g, '')}`
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <mask id={抜き} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
        <rect width="24" height="24" fill="white" stroke="none" />
        <path d="M8.5 13 6 16l2.5 3M12.5 13l2.5 3-2.5 3" stroke="black" />
      </mask>
      <rect
        x="2"
        y="10"
        width="17"
        height="12"
        rx="2.5"
        fill="currentColor"
        stroke="none"
        mask={`url(#${抜き})`}
      />
      <path d={外へ出る矢印} />
    </svg>
  )
}

export function SubagentGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="5" r="2.2" />
      <circle cx="6" cy="19" r="2.2" />
      <circle cx="18" cy="19" r="2.2" />
      <path d="M12 7.2v4.3" />
      <path d="M12 11.5H6v5.3" />
      <path d="M12 11.5h6v5.3" />
    </svg>
  )
}

/** このセッションで変えたファイル（操作の強化 設計§4-7）。紙に＋と−で、差分を言う。 */
export function ChangedFilesGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
      <path d="M12 9.5v5" />
      <path d="M9.5 12h5" />
      <path d="M9.5 17.5h5" />
    </svg>
  )
}

/**
 * 巻き戻し（操作の強化 設計§4-4）。**反時計回りの矢印**で「前の時点へ戻る」を言う。
 *
 * **矢じりを円弧の端に付ける**（`ArrowUpGlyph` の直線の軸とは別の形）。コピーの重なった2枚の
 * 四角・枝分かれの分かれ道とは、外形（開いた輪と角の付いた矢じり）で見分ける。
 */
export function RewindGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2.4}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" />
      <path d="M3.5 4.5v5h5" />
    </svg>
  )
}

/**
 * PJT タブの列を出し入れする印（`DESIGN.md` §63）。縦に並ぶ見出しと、選んでいる1枚の太い線。
 * **サイドバーの印（縦線入りの枠）と同じ形にしない**——開くものが違う。
 */
export function PjtTabsGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="4" width="13" height="4.5" rx="1.4" />
      <rect x="3" y="15.5" width="13" height="4.5" rx="1.4" />
      {/* 選んでいる1枚。ほかの2枚より太くする */}
      <path d="M3 12h18" strokeWidth={4} />
    </svg>
  )
}

/** PJT タブの列の「一覧」の印。4つの枠。 */
export function GridGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />
    </svg>
  )
}

/** PJT のグループの印。重ねた2枚の板の上に、見出しの帯。 */
export function GroupGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 5h6" />
      <rect x="3.5" y="9" width="7" height="10.5" rx="1.4" />
      <rect x="13.5" y="9" width="7" height="10.5" rx="1.4" />
    </svg>
  )
}
