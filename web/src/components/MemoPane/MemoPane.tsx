/**
 * メモの面（メモ設計§6-1・§6-8・§6-9・§7）。
 *
 * # 部品は1つ、宛先は props
 *
 * **全体メモとセッションメモは、この同じ部品を宛先違いで使う**（要件9・利用者の指定）。
 * 二重に実装すると、仕様を1つ変えるたびに2か所を直すことになり、やがて片方だけが直る。
 *
 * **面の中は宛先を1度も見ない。** 宛先を運ぶのは口5つのうち2つ（一覧を引く・足す）
 * だけで、直す・片付ける・消すは `id` が1件を指す。**面の中で `target` を参照したく
 * なったら、設計を疑うこと。**
 *
 * # 並べ直さない
 *
 * **並びはサーバが決めている**（設計§7-1）。ここでするのは**2段に割ること**だけで、
 * 段の中の順は受け取ったまま。
 *
 * # 溜まったら畳む（設計§6-8）
 *
 * 全体メモはセッションと違って終わらないので、いちばん長くなる。下段は直近だけ出し、
 * **上段（チェック済み）は既定で畳む**——片付けたものが画面の上半分を占めると、
 * 「片付ける」が達成感にならない。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'

import { targetKey } from '@/lib/annotationTarget'
import {
  sweepAttachments,
  大きさの字,
  type AttachmentSweep,
} from '@/lib/attachmentSweep'
import { copyToClipboard } from '@/lib/clipboard'
import { markComposerBusy } from '@/lib/composerBusy'
import { useDraft } from '@/lib/drafts'
import { MEMO_REMARK_PLUGINS, REHYPE_PLUGINS } from '@/lib/markdown'
import { readMemoBody, sameMemoBody, 画像の幅, type MemoBody } from '@/lib/memoBody'
import { 直しかけを忘れる, 直しかけを覚える, 直しかけを読む } from '@/lib/memoEditDraft'
import { 外の印, 外の文言, 外を取る札, 外で何が起きたか, type 外の変化 } from '@/lib/memoOutside'
import { 消えるまでの字 } from '@/lib/memoRetention'
import { 画像を運ぶ as 一枚運ぶ, type 画像の置き場所 } from '@/lib/memoImage'

/**
 * 送れなかったときの断り。**`Composer` と同じ事象なので、同じ文面を使う。**
 *
 * 別の文面を作ると、利用者から見て**同じことが2通りの言い方で出る**。同じものは同じ
 * 言葉で言う。
 */
const 送れていない文言 =
  '送れていません（つながりが切れています）。打った文はそのまま残してあるので、つながり直してから送り直してください'
import type { AnnotationTarget, MemoView } from '@/lib/protocol'
import { useAuthStore } from '@/stores/auth'
import { useSettingsStore } from '@/stores/settings'
import { splitMemos, useMemos } from '@/stores/memos'
import { useWsStore } from '@/stores/ws'
import { MemoEditor } from './MemoEditor'
import { useKeptEffect, usePjtScreenKey } from '@/lib/pjtTabScope'

/**
 * 掃く先。**全体メモは `null`（サーバの記録）、セッションメモはその PC。**
 *
 * **置き場所が2つあるのは帰属が違うから**（メモ設計§10-1 の【決着】）だが、
 * **利用者から見ると「メモの画像が溢れた」は1つの出来事**なので、同意の画面は1つ。
 */
function 掃く先(保存先: 画像の置き場所): string | null {
  return 保存先.where === 'account' ? null : 保存先.host
}

/** 下段に出す件数。超えたぶんは「ほか N 件」で畳む（§47.4 と同じ形）。 */
export const 下段に出す数 = 8

interface Props {
  target: AnnotationTarget
  /**
   * 抜け殻・終了したカード（設計§6-9）。**読めるが書けない。**
   *
   * 入力欄を出さず、チェックの付け外しもできない。**コピーはできる**——読むためだけに
   * 開く面なので、持ち出す道は残す。
   */
  readOnly?: boolean
  /** 読み上げ用の名。**全体とセッションで文言を分ける**（設計§6-4）。 */
  label: string
  /**
   * 画像の置き場所（設計§10-1）。**渡さなければ画像を貼れない。**
   *
   * # なぜ宛先から引けないのか
   *
   * **添付は PC のディスクへ置く**（`<state_dir>/attachments/<カードID>/`）ので、
   * 宛先のほかに**どの PC か**と**どのカードか**が要る。宛先（`AnnotationTarget`）が
   * 持っているのは `claude_session_id` だけで、**そこから PC もカードも引けない**
   * ——カードは呼ぶ側が知っているので、呼ぶ側が渡す。
   *
   * **全体メモには渡せない**（カードが無く、どの PC かも決まらない）。
   * 設計§10-1 の【未解決】がここに出ている。
   */
  /**
   * **省略できない。** 渡し忘れても画面は動く（押しても貼れないだけ）ので、
   * **言われるまで気づけない**——`assertNever` と同じ発想で、
   * **「誰も捕まえない」を `make ci` が拾う側へ移してある。**
   *
   * 画像を置かない面（読むだけ）は `null` を**明示する**。
   */
  保存先: 画像の置き場所 | null
  on閉じる?: () => void
  Escを層が先に受ける?: boolean
}

export function MemoPane({
  target,
  readOnly = false,
  label,
  保存先,
  on閉じる,
  Escを層が先に受ける = false,
}: Props) {
  const memos = useMemos(target)
  const { memoList, memoClose, memoAdd } = useWsStore()

  // 開いたら引き直す。**宛先が変わったら引き直す**のも同じ効果で足りる
  const key = targetKey(target)
  const account = useAuthStore((state) => state.auth.account)
  const 直しの鍵 = `${account ?? ''}::${key}`
  useEffect(() => {
    memoList(target)
    // **閉じたら台帳から外す**（レビュー対応3）。外さないと、開いていない宛先まで
    // 繋ぎ直しのたびに引く
    return () => memoClose(target)
    // `target` は毎回新しい物になりうるので、**鍵で見る**
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const 配られた = splitMemos(memos)
  const 面Ref = useRef<HTMLDivElement>(null)
  const [畳んだ上段, set畳んだ上段] = useState(true)
  const [下段を全部, set下段を全部] = useState(false)
  /**
   * いま直している吹き出しの**写し**（設計§7-7）。
   *
   * # なぜ吹き出しではなく面が持つのか
   *
   * **編集欄がサーバの配る一覧の中に建っている**と、外でかたづけられた・消された
   * 瞬間に**行ごと外れて書きかけが消える**（実測 0.1.143。`lib/memoOutside.ts` の表）。
   * 面が持てば、**配られた一覧から居なくなっても行を留めておける。**
   *
   * **写しを持つのは、消されたときに描くものが要るから。** id だけ持つと、
   * 外で消された瞬間に描く材料が無くなる。
   */
  const [直している, set直している] = useState<MemoView | null>(
    () => 直しかけを読む(直しの鍵)?.memo ?? null,
  )
  const 直し始める = (memo: MemoView) => {
    直しかけを覚える(直しの鍵, memo, readMemoBody(memo.body))
    set直している(memo)
  }
  const 直し終える = (memoId: string) => {
    直しかけを忘れる(直しの鍵, memoId)
    set直している(null)
  }
  const 直しを覚える = (body: MemoBody) => {
    if (直している !== null) {
      直しかけを覚える(直しの鍵, 直している, body)
    }
  }
  /**
   * 送った回数。**入力欄を作り直して空にするためだけに持つ**（§6-5）。
   *
   * 送ったのに字が残ると、**送れたのかどうかが分からない**。もう一度押して同じものが
   * 2つ積まれるうえ、次に打った字が**前の続きとして同じ吹き出しへ入る**——E2E で
   * 実際にそうなった（2件送ったつもりが、2件目が1件目に継ぎ足された1件になる）。
   *
   * **エディタは中身を外から差し替えられない**ので、`key` を変えて作り直す。
   */
  const [送った回数, set送った回数] = useState(0)
  /**
   * 送れなかったことを、**面の中に出す**（レビュー対応1）。
   *
   * **`Composer` は黙っていられる**——あちらは `SessionView` が `card-error` で
   * 出してくれるからである。**独立した面には、出してくれる親が居ない。** 全体メモは
   * 設定画面の上にも出るので、なおさら外に頼れない。
   *
   * **宛先で出し分けない。** セッションメモだけ `card-error` に乗せる形も採れるが、
   * それをすると**面の中が宛先を見る**ことになる——この部品が守っている「面の中は
   * 宛先を1度も見ない」（要件9）が崩れる。
   */
  const [送れなかった, set送れなかった] = useState<string | null>(null)
  /*
    **書きかけ**（設計§8-1）。鍵は宛先の綴り（`global` ／ `session:<id>`）で、
    `targetKey()` が決める。**カードの書きかけと同じ表に同居する**が、押し出しの
    対象からは外れている（`drafts.ts`）——全体メモは「どの画面からでも開く1つ」
    なので、カードの枚数と寿命が連動する理由が無い。
  */
  const [書きかけ, set書きかけ] = useDraft(key, account)

  /*
    **いつ消えるかは設定から引く**（設計§11-3）。**固定文言にしない**——
    90日を30日へ縮めた人に「3か月で消えます」と言うと、3倍の嘘になる。
  */
  const 消えるまで = 消えるまでの字(
    useSettingsStore((state) => state.settings.memo_limits.retention_days),
  )

  /*
    **溢れたときの同意**（要件10・設計§10-2）。

    **既存の `sweep()` を変えていない。** PC が起きたときの掃除は toml の値のまま
    黙って走る——ここが挟むのは**メモから画像を置いたあと**の経路だけである。

    **3か月の掃除には同意を求めない。** 期間で消えるのは既存の振る舞いで、
    要件10 が同意を求めているのは**容量で溢れたとき**だけ。
  */
  const [溢れ, set溢れ] = useState<AttachmentSweep | null>(null)
  const [消している, set消している] = useState(false)
  /** 掃除が失敗したことを出す（レビュー対応7）。**黙って閉じない。** */
  const [掃けなかった, set掃けなかった] = useState(false)

  /** 画像を置いたあとに1度だけ数える。**消さない。** */
  const 溢れを見る = useCallback(async () => {
    if (保存先 === null) {
      return
    }
    try {
      // **掃く先も宛先で分かれる**（メモ設計§10-1 の【決着】）。全体メモは
      // サーバの記録、セッションメモはその PC のディスク
      const 下見 = await sweepAttachments(掃く先(保存先), false)
      // **収まっていれば何も出さない。** 出すと、押す必要のない確認が毎回挟まる
      set溢れ(下見.over_budget ? 下見 : null)
    } catch {
      // **数えられなくても書く道は塞がない。** 掃除は起動時にも走る（既存の振る舞い）
      set溢れ(null)
    }
  }, [保存先])

  /*
    **画像を運ぶ道**（設計§10-1）。保存先を渡されたときだけ組み立てる。

    **中身は `lib/memoImage.ts` に在る**——ふるいと置き場所の決め方を面から出して
    おかないと、**エディタを立てないと確かめられない**（jsdom では画像を貼る操作を
    再現できないので、貼る道が1本も守られないまま緑になる）。
  */
  const 画像を運ぶ = useCallback(
    async (file: File): Promise<string> => {
      if (保存先 === null) {
        throw new Error('画像の置き場所が決まっていません')
      }
      const url = await 一枚運ぶ(保存先, file)
      // **置いたあとに数える。** 置く前に数えると、いま置くぶんが勘定に入らない
      void 溢れを見る()
      return url
    },
    [保存先, 溢れを見る],
  )

  /*
    **運んでいる間は版切替の門に札を上げる**（設計§8-2）。

    札は**オブジェクト**なので、登録ごとに別物であり解除に本人確認が要らない。
    **面が画面外にありうる**ことに注意——PJT 専用画面はセッション全数を仮想化なしに
    描くので、横スクロールの外にあるメモの面が読み直しを止めうる。
  */
  /**
   * **抱えている数を数える**（レビュー対応6）。
   *
   * 以前は `??=` で1枚だけ取っていたが、**2人目は自分の札を取らない**ので、
   * **先に終わった側が下ろしていた**。その窓で版が切り替わると運搬中の画像が
   * 消える——**この札が防ぐはずだった事故そのもの**である。
   *
   * **面は複数のエディタを抱えうる**（本体の入力欄と、直している吹き出し）。
   * だから**数える**。0 になって初めて下ろす。
   */
  const 札 = useRef<{ 数: number; 下ろす: (() => void) | null }>({ 数: 0, 下ろす: null })
  const 画面の名 = usePjtScreenKey()
  const 抱える = useCallback((抱えている: boolean) => {
    const いま = 札.current
    if (抱えている) {
      いま.数 += 1
      いま.下ろす ??= markComposerBusy(画面の名)
      return
    }
    // **0 より下へ行かせない。** 面ごと消えるときの後始末が、抱えていない状態で
    // 呼ばれることがある
    いま.数 = Math.max(0, いま.数 - 1)
    if (いま.数 === 0) {
      いま.下ろす?.()
      いま.下ろす = null
    }
  }, [画面の名])
  // 面ごと消えるときに札を残さない。**残すと、以後どの版切替も止まる**
  useKeptEffect(() => () => 抱える(false), [抱える])

  /*
    **直している1件は、サーバが何を配ってきても下段に留める**（設計§7-7）。

    留めないと、外でかたづけられた・消された瞬間に**編集欄ごと外れて書きかけが
    消える**。留めたうえで「外でこうなった」と知らせ、**外の内容を取るか書きかけを
    残すかを利用者に選ばせる**（§47.5 と同じく、消す道を2つ残す）。

    **本文が書き換わっただけなら留める必要は無い**（行は下段に残るのでエディタも
    生きている）が、**知らせる相手を見つける道は同じ**なので一緒に通す。
  */
  const 直しているID = 直している?.id ?? null
  const いまの直している =
    直しているID === null ? undefined : memos.find((memo) => memo.id === 直しているID)
  const 外の変化 = 直している === null ? null : 外で何が起きたか(直している, いまの直している)
  const 直している印 = 直している === null ? '' : 外の印(いまの直している)

  /*
    **留める先は「直し始めた段」。** いまサーバがどちらに置いているかでは決めない——
    外でかたづけられた瞬間に段をまたがせると、**押してもいない利用者の目の前で
    吹き出しが飛ぶ**うえ、上段は既定で畳まれているので**そのまま消えたように見える。**
  */
  const 留める先が上段 = 直している?.checked_at !== undefined
  const 留める = (段: readonly MemoView[], ここへ留めるか: boolean): readonly MemoView[] => {
    const 写し = 直している
    if (写し === null) {
      return 段
    }
    if (!ここへ留めるか) {
      // **もう一方の段からは外す。** 外さないと同じメモが2つ描かれる
      return 段.filter((memo) => memo.id !== 写し.id)
    }
    if (段.some((memo) => memo.id === 写し.id)) {
      return 段
    }
    // **配られた中に居ない＝外で段を移されたか消された。** 末尾へ留める
    // （末尾＝いちばん新しい側なので、`出す下段` の切り出しからも落ちない）
    return [...段, いまの直している ?? 写し]
  }
  const checked = 留める(配られた.checked, 留める先が上段)
  const unchecked = 留める(配られた.unchecked, !留める先が上段)

  const 隠れている数 = Math.max(0, unchecked.length - 下段に出す数)
  const 出す下段 = 下段を全部 ? unchecked : unchecked.slice(隠れている数)

  const 候補が開いていた = useRef(false)
  const Escの前に候補を見る = (event: React.KeyboardEvent) => {
    候補が開いていた.current =
      event.key === 'Escape' &&
      document.querySelector('.bn-suggestion-menu, .bn-grid-suggestion-menu') !== null
  }
  const Escで抜ける = (event: React.KeyboardEvent) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) {
      return
    }
    if (候補が開いていた.current) {
      return
    }
    if (!(event.target instanceof Node) || !面Ref.current?.contains(event.target)) {
      return
    }
    const 的 = event.target instanceof Element ? event.target : null
    const 居る = document.activeElement
    const まだ書いている =
      居る instanceof Element && 居る.closest('[contenteditable="true"]') !== null
    if (event.defaultPrevented && !Escを層が先に受ける && まだ書いている) {
      return
    }
    if (的?.closest('[data-testid="memo-editing"], [data-testid="memo-compose"]')) {
      event.preventDefault()
      event.stopPropagation()
      面Ref.current?.focus()
      return
    }
    if (on閉じる === undefined) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    on閉じる()
  }

  return (
    /*
      **`flex-1` は、入力欄を常に見せるために要る**（利用者の報告・2026-09-14
      「メッセージ入力欄が、一番下までスクロールしないと表示されない」）。

      **置き場所（`PopoverContent`）が自分でスクロールしていた。** あちらは
      `max-h` と `overflow-y-auto` を既定で持つので、**面の高さが頭打ちになった
      とき、溢れたぶんを外側がスクロールする**——入力欄はこの面のいちばん下に
      あるので、下まで繰らないと現れない。**メッセンジャーではない。**

      **中の `memo-list` だけがスクロールする形にする。** そのためには、
      この面自身が親の高さに合わせて縮まなければならない——`flex-1` と
      `min-h-0` の対で、伸びずに縮む側になる。置き場所の側は
      `overflow-y-hidden` で外側のスクロールを止める（3箇所とも）。

      **親が flex でないときは何も起きない**（`flex-1` は親が flex のときだけ
      効く）ので、置き場所ごとに書き分けなくてよい。
    */
    <div
      ref={面Ref}
      data-testid="memo-pane"
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col gap-2 outline-none"
      aria-label={label}
      onKeyDownCapture={Escの前に候補を見る}
      onKeyDown={Escで抜ける}
    >
      {/* ------- 上段：片付けたもの。既定で畳む ------- */}
      {checked.length > 0 && (
        <div className="shrink-0">
          <button
            type="button"
            data-testid="memo-checked-toggle"
            aria-expanded={!畳んだ上段}
            onClick={() => set畳んだ上段((前) => !前)}
            className="text-muted-foreground hover:text-foreground text-xs"
          >
            片付けたもの {checked.length} 件
          </button>
          {!畳んだ上段 && (
            <div data-testid="memo-checked" className="mt-1 flex flex-col gap-3">
              {checked.map((memo) => (
                <MemoBubble
                  key={memo.id}
                  memo={memo}
                  readOnly={readOnly}
                  画像を運ぶ={保存先 === null ? undefined : 画像を運ぶ}
                  抱える={抱える}
                  直している={
                    直しているID === memo.id
                      ? {
                          外の変化,
                          外の印: 直している印,
                          書きかけ: 直しかけを読む(直しの鍵)?.body,
                          on書く: 直しを覚える,
                        }
                      : null
                  }
                  on直す={() => 直し始める(memo)}
                  on閉じる={() => 直し終える(memo.id)}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* ------- 下段：いま関係のあるもの ------- */}
      {/*
        **隙間は `gap-3`**（0.75rem）。`gap-1`（0.25rem）の3倍で、利用者の指定
        ——「メモカード同士の隙間を3倍に開いて」（2026-09-14）。上段（片付けた
        もの）も同じカードなので、**両方を同じ値にする**。片方だけ変えると、
        畳みを開いた瞬間に詰まって見える。
      */}
      <div
        data-testid="memo-list"
        data-edge-fade-y=""
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
      >
        {隠れている数 > 0 && !下段を全部 && (
          <button
            type="button"
            data-testid="memo-more"
            onClick={() => set下段を全部(true)}
            className="text-muted-foreground hover:text-foreground self-start text-xs"
          >
            ほか {隠れている数} 件
          </button>
        )}
        {出す下段.map((memo) => (
          <MemoBubble
            key={memo.id}
            memo={memo}
            readOnly={readOnly}
            画像を運ぶ={保存先 === null ? undefined : 画像を運ぶ}
            抱える={抱える}
            直している={
              直しているID === memo.id
                ? {
                    外の変化,
                    外の印: 直している印,
                    書きかけ: 直しかけを読む(直しの鍵)?.body,
                    on書く: 直しを覚える,
                  }
                : null
            }
            on直す={() => 直し始める(memo)}
            on閉じる={() => 直し終える(memo.id)}
          />
        ))}
        {memos.length === 0 && (
          <p className="text-muted-foreground text-xs">まだ何も書かれていません。</p>
        )}
      </div>

      {/* ------- 書くところ。抜け殻には出さない（設計§6-9） ------- */}
      {readOnly ? (
        <p data-testid="memo-readonly" className="text-muted-foreground shrink-0 text-xs">
          このセッションは終わっているので、読むだけです。
        </p>
      ) : (
        <div className="shrink-0">
          <MemoEditor
            key={`compose:${key}:${送った回数}`}
            data-testid="memo-compose"
            initial={{ blocks: [], markdown: 書きかけ }}
            label={`${label}に書く`}
            onChange={set書きかけ}
            onUploadImage={保存先 === null ? undefined : 画像を運ぶ}
            on抱える={抱える}
            onSubmit={(body) => {
              if (body.markdown.trim() === '') {
                return
              }
              // **送れたときだけ消す。** 送れていない文が消えるのが、いちばん困る
              // 形である（`Composer.tsx` の同じ約束・`send` の doc が名指しで禁じて
              // いる）。**型が `boolean` を返すので、確かめずに進む道が無い**
              if (!memoAdd(target, body)) {
                set送れなかった(送れていない文言)
                return
              }
              set送れなかった(null)
              // **送ったぶんは書きかけではない。** 忘れさせてから入力欄を作り直す——
              // 順が逆だと、作り直した入力欄へ送ったばかりの字が戻ってくる
              set書きかけ('')
              set送った回数((前) => 前 + 1)
            }}
          />
          {/*
            **送れなかったことを、面の中に出す**（レビュー対応1）。**黙って戻らない**——
            押したのに何も起きないのが、利用者から見ていちばん困る。

            **打った文は消していない**ので、つながり直して押し直せばよい。そのことも
            書いて渡す。
          */}
          {送れなかった !== null && (
            <p
              data-testid="memo-send-failed"
              role="status"
              className="text-destructive mt-1 text-xs"
            >
              {送れなかった}
            </p>
          )}
          {/*
            **溢れたときの同意**（要件10・設計§10-2）。**消す前に必ず押させる。**

            既存の掃除は黙って消すが、**要件10 は容量で溢れたときだけ同意を求めて
            いる**。3か月の掃除はここを通らない。
          */}
          {溢れ !== null && (
            <div
              data-testid="memo-sweep-consent"
              role="alertdialog"
              aria-label="画像の置き場所が上限を超えました"
              className="border-destructive/50 mt-1 rounded border p-2 text-xs"
            >
              <p>
                画像の置き場所が上限（{大きさの字(溢れ.total)} 使用中）を超えました。
                <strong>古いものから {溢れ.removed} 件（{大きさの字(溢れ.freed)}）</strong>
                を消すと空きます。
              </p>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  data-testid="memo-sweep-apply"
                  disabled={消している}
                  onClick={async () => {
                    if (保存先 === null) {
                      return
                    }
                    set消している(true)
                    try {
                      await sweepAttachments(掃く先(保存先), true)
                      set溢れ(null)
                      set掃けなかった(false)
                    } catch {
                      // **黙って閉じない・黙って残さない**（レビュー対応7）。
                      // 下見のほうには `catch` が在るのに、実行側だけ抜けていた。
                      // 失敗すると `set溢れ(null)` に届かず、**ダイアログが押す前と
                      // 同じ姿のまま残る**——押しても何も起きない無反応になる
                      set掃けなかった(true)
                    } finally {
                      set消している(false)
                    }
                  }}
                  className="border-destructive text-destructive rounded border px-2 py-0.5"
                >
                  {消している ? '消しています…' : '消す'}
                </button>
                <button
                  type="button"
                  data-testid="memo-sweep-dismiss"
                  onClick={() => set溢れ(null)}
                  className="text-muted-foreground rounded border px-2 py-0.5"
                >
                  そのままにする
                </button>
              </div>
              {/*
                **掃除が失敗したことを出す**（レビュー対応7）。出さないと、押した人から
                見て**ダイアログが押す前と同じ姿のまま残る**——「押しても何も起きない」
                になる
              */}
              {掃けなかった && (
                <p
                  data-testid="memo-sweep-failed"
                  role="status"
                  className="text-destructive mt-1 text-xs"
                >
                  消せませんでした。そのままにして、しばらくしてからやり直してください。
                </p>
              )}
            </div>
          )}
          <p
            data-testid="memo-retention-note"
            className="text-muted-foreground mt-1 text-[0.65rem]"
          >
            Ctrl+Enter で送ります。
            {消えるまで !== '' &&
              `最終更新から${消えるまで}経つと自動で消えます。`}
          </p>
        </div>
      )}
    </div>
  )
}

/**
 * 吹き出し1つ。
 *
 * **3つのボタンは `onMouseDown` ＋ `preventDefault()` で押す**（設計§6-6）。
 * `onClick` だと、その前に入力欄から焦点が外れて面が閉じ、**押したはずのボタンが
 * 消える**——`Composer/SlashMenu.tsx` に理由付きの先例がある。
 *
 * **独立した面（全体メモ）でも同じ押し方にする。** 焦点が外れて閉じる作りでなくても、
 * **押し方が違うと片方だけ直す変更ができてしまう**（要件9）。
 */
function MemoBubble({
  memo,
  readOnly,
  画像を運ぶ,
  抱える,
  直している,
  on直す,
  on閉じる,
}: {
  memo: MemoView
  readOnly: boolean
  /** 直すときにも画像を貼れる（要件2）。**渡されなければ貼れない。** */
  画像を運ぶ?: (file: File) => Promise<string>
  抱える: (抱えている: boolean) => void
  /**
   * 直しているなら、**外で何が起きたか**（設計§7-7）。直していなければ `null`。
   *
   * **どれを直しているかは面が持つ**（面の側に理由が書いてある）。ここで持つと、
   * 外でかたづけられた・消された瞬間に**この部品ごと外れて書きかけが消える。**
   */
  直している: {
    外の変化: 外の変化 | null
    外の印: string
    書きかけ: MemoBody | undefined
    on書く: (body: MemoBody) => void
  } | null
  on直す: () => void
  on閉じる: () => void
}) {
  const { memoEdit, memoCheck, memoRemove } = useWsStore()
  const [写せなかった値, set写せなかった値] = useState<string | null>(null)
  /**
   * 知らせを見送った相手の**印**（設計§7-7）。
   *
   * **真偽値で持ってはいけない。** 「もう見た」を旗1つで持つと、見送ったあとに
   * **もう一度別の端末が書き換えても二度と知らせない**——黙って踏み潰す形へ戻る。
   */
  const [見送った印, set見送った印] = useState<string | null>(null)
  const [消す確認, set消す確認] = useState(false)
  /**
   * この吹き出しで送れなかったことを出す（レビュー対応1）。**本体とは別に持つ。**
   *
   * 直す・片付ける・消すは**この吹き出しの中で完結する**ので、断りも同じ場所に出す。
   * 本体の入力欄の下へ出すと、**どの吹き出しの話か分からない。**
   */
  const [送れなかった, set送れなかった] = useState<string | null>(null)

  const body = readMemoBody(memo.body)
  /*
    **確定した本文には幅が書いていない**ので、隣に置いてある `blocks` から引く
    （`lib/memoBody.ts` の [`画像の幅`] に、なぜ表示側で引くのかが書いてある）。

    **`memo.body` が変わったときだけ引き直す。** 描くたびに走らせると、画像を
    持たないメモでも本文の長さぶん舐めることになる——溜まるほど効く場所である。
  */
  const 画像の幅表 = useMemo(() => 画像の幅(body.blocks), [body.blocks])
  /*
    **`components` は毎回作らない。** `react-markdown` は渡されたものが別物だと
    木を作り直すので、**幅が変わっていないのに画像が読み込み直る**（一瞬消える）。
  */
  const 描き方 = useMemo<Components>(
    () => ({
      img: ({ node: _node, style, src, ...ほか }) => {
        const 幅 = typeof src === 'string' ? 画像の幅表.get(src) : undefined
        return (
          <img
            {...ほか}
            src={src}
            /*
              **`width` だけを足す。** 高さは指定しない——`height: auto` のまま
              なら縦横の比が保たれる。**面より広い幅を指定されても溢れない**
              （`max-width: 100%` が効く）。
            */
            style={幅 === undefined ? style : { ...style, width: `${幅}px` }}
          />
        )
      },
    }),
    [画像の幅表],
  )
  const チェック済み = memo.checked_at !== undefined

  const 写す = useCallback(async (value: string) => {
    // **新しく書かない**（設計§6-7）。`copyToClipboard` を import するだけ
    const 写せた = await copyToClipboard(value)
    // **見せ方は呼ぶ側が作る。** 偽が返ったら値を選ばせる（手本は `folder-copy-fallback`）
    set写せなかった値(写せた ? null : value)
  }, [])

  if (直している !== null) {
    /** 知らせる相手。**見送ったのと同じ印なら黙る**（別の変化が来れば印が変わる） */
    const 知らせ = 見送った印 === 直している.外の印 ? null : 直している.外の変化
    return (
      <div data-testid="memo-editing" className="rounded border p-1">
        {/*
          **外から変わったことを知らせる**（設計§7-7）。**書きかけは捨てない**ので、
          ここに出るのは「入れ替えました」ではなく「入れ替わっていますが、あなたの
          書きかけは残してあります」という断りである。

          **消す道を2つ置く**（§47.5）。1つしか無いと、それを知らない人が知らせを
          消せないまま、覆われた側をずっと読めない——ここでは**確定してよいのか
          どうかを決められないまま**になる。
        */}
        {知らせ !== null && (
          <div
            data-testid="memo-outside-change"
            role="status"
            className="border-border bg-muted/60 mb-1 rounded border px-2 py-1"
          >
            <p className="text-muted-foreground text-xs">
              {外の文言(知らせ)}書きかけはそのまま残してあります。
            </p>
            <div className="mt-1 flex gap-3">
              <button
                type="button"
                data-testid="memo-outside-take"
                onMouseDown={(event) => {
                  event.preventDefault()
                  // **書きかけを捨てて閉じる。** 閉じれば外の内容がそのまま出る
                  on閉じる()
                }}
                className="text-muted-foreground hover:text-foreground text-xs underline"
              >
                {外を取る札(知らせ)}
              </button>
              <button
                type="button"
                data-testid="memo-outside-keep"
                onMouseDown={(event) => {
                  event.preventDefault()
                  // **断りだけを消す。** 直しているものには触らない（後勝ち＝§7-7）
                  set見送った印(直している.外の印)
                }}
                className="text-muted-foreground hover:text-foreground text-xs underline"
              >
                書きかけを残す
              </button>
            </div>
          </div>
        )}
        <MemoEditor
          initial={直している.書きかけ ?? body}
          onChange={(_字, 中身) => 直している.on書く(中身)}
          label="メモを直す"
          onUploadImage={画像を運ぶ}
          on抱える={抱える}
          onSubmit={(次) => {
            // 中身が同じなら送らない。**時刻を動かすかどうかの判定はサーバがする**
            // （設計§7-3）が、線を1往復無駄にする必要も無い
            if (!sameMemoBody(body, 次)) {
              // **送れなければ閉じない。** 閉じると直した内容が消え、しかも
              // サーバには1行も残らない（`Composer` の「送れたときだけ消す」と
              // 同じ約束）
              if (!memoEdit(memo.id, 次)) {
                set送れなかった(送れていない文言)
                return
              }
            }
            set送れなかった(null)
            on閉じる()
          }}
        />
        <div className="mt-1 flex items-center gap-2">
          {/*
            **消す道は編集の中に置く**（設計§7-8）。吹き出しの4つ目のボタンにしない——
            要件3 が「3つ出る」と数を決めている。**確認を1回挟む**（戻せないため）
          */}
          {消す確認 ? (
            <>
              <span className="text-muted-foreground text-xs">消すと戻せません。</span>
              <button
                type="button"
                data-testid="memo-remove-confirm"
                onMouseDown={(event) => {
                  event.preventDefault()
                  if (!memoRemove(memo.id)) {
                    set送れなかった(送れていない文言)
                    return
                  }
                  set送れなかった(null)
                  /*
                    **自分で消したら、自分で閉じる。**

                    以前は消えた行ごと編集欄が外れたので、閉じる必要が無かった。
                    いまは直している1件を**面が留めている**（§7-7）ので、閉じないと
                    **編集欄が居残り、自分の操作を「別の画面で消されました」と
                    言い出す。** E2E で踏んだ。
                  */
                  on閉じる()
                }}
                className="text-destructive text-xs"
              >
                消す
              </button>
              <button
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault()
                  set消す確認(false)
                }}
                className="text-muted-foreground text-xs"
              >
                やめる
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid="memo-remove"
              onMouseDown={(event) => {
                event.preventDefault()
                set消す確認(true)
              }}
              className="text-muted-foreground hover:text-destructive text-xs"
            >
              消す
            </button>
          )}
          <button
            type="button"
            /*
              **「消す」の確認にも同じ字の「やめる」が出る**ので、印を付けて見分ける
              ——付けないと、確認が開いている間は文字で指せない（E2E で踏んだ）
            */
            data-testid="memo-edit-cancel"
            onMouseDown={(event) => {
              event.preventDefault()
              on閉じる()
            }}
            className="text-muted-foreground ml-auto text-xs"
          >
            やめる
          </button>
        </div>
        {/*
          **編集中の枝にも断りが要る。** ここは早期 return なので、下の枝に置いた
          断りは描画されない——**消す・直すはこの枝の中で押される**ので、断りも
          ここに無いと「押しても何も起きない」に戻る
        */}
        {送れなかった !== null && (
          <p
            data-testid="memo-row-send-failed"
            role="status"
            className="text-destructive mt-1 text-xs"
          >
            {送れなかった}
          </p>
        )}
      </div>
    )
  }

  return (
    <div
      data-testid="memo-bubble"
      data-checked={チェック済み ? 'true' : 'false'}
      /*
        **地の色は、面から離す**（利用者の報告・2026-09-14「各メモカードの背景と
        メモ画面自体の背景色が近すぎて見にくい」）。

        **`bg-muted/40` は薄すぎた。** 面は `bg-popover`（`oklch(0.205)`）で、
        `--muted` は `oklch(0.269)`。40% で混ぜると実効 `oklch(0.231)` ——
        **差は 0.026 しかない**。透かした意味がほとんど無かった。

        **不透明の `bg-muted` にして、輪郭を足す。** 差は 0.064（2.5倍）になり、
        さらに縁が付くことで**1枚のカードとして切り出される**——メッセンジャーの
        吹き出しが必ず持っている手掛かりである。隙間（`gap-3`）と対で効く。
      */
      className="memo-bubble bg-muted border-border rounded border px-2 py-1"
    >
      {/*
        **本文は `prose-dashboard` で描く**——履歴（`TranscriptRow`）とファイルビュア
        （`FileView`）が使っているのと同じ共用クラスである。

        **`prose-sm` と書いてあったが、あれはどこにも無いクラスだった**——Tailwind
        Typography はこの PJT に入っていない。要素は出ているのに**スタイルが1つも
        当たらず**、表もコードブロックも平文に見えていた（利用者の報告・2026-09-13）。

        **文字サイズは `text-sm` のまま効く。** `prose-dashboard` は自分で文字サイズを
        決めず、見出しもコードも `em` 指定なので**入れ物に追随する**。
      */}
      <div data-testid="memo-body" className="prose-dashboard min-w-0 text-sm break-words">
        <ReactMarkdown
          remarkPlugins={MEMO_REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          components={描き方}
        >
          {body.markdown}
        </ReactMarkdown>
      </div>

      {/*
        **時刻と3つのボタンを同じ行に置く。** 以前はボタンを本文の上へ重ねていたが、
        **1行目が長いと必ず潜った**（`memo.css` に理由がある）。時刻は短いので右側は
        元から空いており、**重なりが起こせなくなる。**

        **3つ**（コピー・鉛筆・チェック）。要件3 が数を決めているので増やさない。
        **出し入れは `.memo-ops` が群ごと持つ**（カードの `tile-ops` と同じ作法）——
        ここで個別に持つと、指の画面への配慮が片方だけ抜ける。
      */}
      <div className="mt-0.5 flex items-center gap-2">
        <time className="text-muted-foreground text-[0.65rem]">
          {new Date(memo.noted_at).toLocaleString()}
        </time>
        <div data-testid="memo-ops" className="memo-ops ml-auto flex gap-1">
          <button
            type="button"
            data-testid="memo-copy"
            title="この吹き出しをコピー"
            aria-label="この吹き出しをコピー"
            onMouseDown={(event) => {
              event.preventDefault()
              void 写す(body.markdown)
            }}
            className="text-muted-foreground hover:text-foreground text-xs"
          >
            コピー
          </button>
          {!readOnly && (
            <>
              <button
                type="button"
                data-testid="memo-edit"
                title="この吹き出しを直す"
                aria-label="この吹き出しを直す"
                onMouseDown={(event) => {
                  event.preventDefault()
                  // **前に見送った印を持ち越さない。** 持ち越すと、開き直した
                  // ときに同じ変化を二度と知らせない
                  set見送った印(null)
                  on直す()
                }}
                className="text-muted-foreground hover:text-foreground text-xs"
              >
                直す
              </button>
              <button
                type="button"
                data-testid="memo-check"
                title={チェック済み ? '戻す' : '片付ける'}
                aria-label={チェック済み ? '戻す' : '片付ける'}
                onMouseDown={(event) => {
                  event.preventDefault()
                  if (!memoCheck(memo.id, !チェック済み)) {
                    set送れなかった(送れていない文言)
                    return
                  }
                  set送れなかった(null)
                }}
                className="text-muted-foreground hover:text-foreground text-xs"
              >
                {チェック済み ? '戻す' : '片付ける'}
              </button>
            </>
          )}
        </div>
      </div>

      {/*
        **写せなかったときの逃げ道**（設計§6-7）。安全なオリジンでない環境
        （スマホから LAN のアドレスで開いた場合）でも**値を取れる形**にする。
        **消すのは人の手だけ**——時間で消すと、選んで取る前に逃げ道が消える
      */}
      {/*
        **この吹き出しで送れなかったことを出す**（レビュー対応1）。**黙って戻らない。**

        直す・片付ける・消すは、押しても画面が変わらないと**押せていないのか、
        送れていないのかが区別できない**。
      */}
      {送れなかった !== null && (
        <p
          data-testid="memo-row-send-failed"
          role="status"
          className="text-destructive mt-1 text-xs"
        >
          {送れなかった}
        </p>
      )}
      {写せなかった値 !== null && (
        <p className="mt-1 flex items-start gap-1 text-xs">
          <span className="min-w-0 flex-1">
            コピーできません。この値を選んで取ってください：{' '}
            <code
              data-testid="memo-copy-fallback"
              className="bg-muted/60 rounded px-1 py-0.5 font-mono break-all select-all"
            >
              {写せなかった値}
            </code>
          </span>
          <button
            type="button"
            aria-label="閉じる"
            onMouseDown={(event) => {
              event.preventDefault()
              set写せなかった値(null)
            }}
            className="text-muted-foreground shrink-0"
          >
            ✕
          </button>
        </p>
      )}
    </div>
  )
}
