/**
 * セッションへ指示を送る入力欄（要件「専用画面から指示を送れる」／設計§4・§6）。
 *
 * # タブの外側に常設する
 *
 * 構造化ビューとターミナルのどちらを見ていても送れるように、タブの切り替えとは
 * 独立した位置に置く。要件が言う使い方は「普段は構造化ビューを見ていて、そこから
 * 指示を出す」なので、指示を出すたびにターミナルへ切り替えさせるのは筋が悪い。
 *
 * # Ctrl+Enter で送る
 *
 * Ctrl+Enter＝送信、Enter と Shift+Enter＝改行。チャット欄の一般的な作法（Enter で送信）
 * ではなく、**すぐ隣の端末と同じ割り当て**を採っている。この画面には入力口が2つあり、
 * 押し分けが違うと結果が「いまどちらに焦点があるか」で変わってしまう。判断は
 * [`isComposerSubmit`] が持つ（端末側と同じ `lib/keys.ts`）。
 *
 * 改行を含む指示は、サーバ側が bracketed paste で包んでから PTY へ書く
 * （`crates/core/src/session/input.rs`）。ブラウザ側では加工しない。
 * 加工を両側でやると、どちらが正なのか分からなくなる。
 *
 * # 画像の添付（画像添付 設計§9）
 *
 * 付ける道は3つ（ドラッグ＆ドロップ・貼り付け・「＋」）だが、**拾う口は2つで足りる**
 * ——`onPaste` と `<input type="file">` である。**経路ごとに書き分けない。**
 *
 * **スマホで効くのは2通りだけである**（2026-09-03 に実機で確かめた）。長押しの
 * 「貼り付け」は `onPaste` に、OS の画像選択は `<input type="file">` に落ちる。
 * **キーボード上部のクリップボードの面からは、こちらへ何も届かない**——Chrome が
 * 「Chrome は、ここでの画像の貼り付けをサポートしていません」と自分で断る。
 *
 * あれは `paste` ではなく Android の `InputConnection.commitContent` という別の口で、
 * **キーボードがアプリへ直接手渡す仕組み**である。Chrome は実装を持っているものの
 * `AndroidMediaInsertion` という旗の内側にあり、**スマホでは既定で閉じている**
 * （開いているのはデスクトップ Android だけ。かつ旗自体に期限があり、
 * `expiry_milestone: 155`＝2026-10 ごろに `chrome://flags` から消える）。
 *
 * **`<textarea>` である限り、どのブラウザでも1枚も届かない。** 申告の対象が
 * 書式付きの入力欄だけだからである。**逆に言えば `contenteditable` にすれば道はある**
 * ——**Firefox for Android は 2022年から既定で効く**（期限なし）。ここを作り替えるなら、
 * **拾い口を2本持つことになる**：Chrome は `onPaste` の `clipboardData.files`、
 * Firefox は `input`（`insertFromPaste`）のあと DOM に増えた `<img src="data:...">`。
 * **しかも Firefox では `preventDefault()` を呼んではいけない**——挿入ごと取り消される。
 *
 * **やらない判断であって、できない判断ではない**（調査 2026-09-03）。作り替えの代金が
 * 大きいので見送っている。やるならイシュー
 * `キーボードのクリップボードから選んで画像を添付する`。
 *
 * **`compact` で分岐しない。** `compact` は `InputDock` が消費してここへは渡らないので、
 * ここへ足すだけで単独画面と横並びの両方に出る（§9-2）。分岐を書くと片側に出なくなる。
 *
 * **送信を押すまで、画像はブラウザの外へ出ない**（§2）。押してから運び、
 * 置き終わってから本文を組み立てる。運びに失敗したら送らない——添付も本文も残す。
 *
 * # 断られたら戻す（設計§7-2）
 *
 * **`sendInput` が `true` を返しても、届いたとは限らない。** 言えるのは WebSocket が
 * フレームを受け取ったことだけで、指示そのものは**印を待って断られる**ことがある
 * （`Session::send_instruction_with`）。
 *
 * そこで送る1件ごとに番号を付け、片付くまで `stores/outbox.ts` に持つ。断りは
 * その番号を運んでくるので、**その1件だけを戻す**。番号の無い断りでは何も戻さない。
 * 入力欄へ戻して取り消すときは、同じ番号で取り消しを頼む（`cancel_input`）。
 *
 * **文言はここに出さない。** `SessionView` が `card-error` として既に出しているので、
 * 再掲すると同じ文が上下に2つ並ぶ。
 */

import {
  type ClipboardEvent as ReactClipboardEvent,
  type ReactNode,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { ImagePreview } from '@/components/ImagePreview'
import { Button } from '@/components/ui/button'
import { PlusGlyph, SendGlyph } from '@/components/ui/glyphs'
import { Textarea } from '@/components/ui/textarea'
import {
  ACCEPT_ATTRIBUTE,
  pickImages,
  鍵を採る,
  releasePreview,
  type Attachment,
} from '@/lib/attachments'
import { report } from '@/lib/clientLogs'
import { applyAtPick } from '@/lib/atMention'
import type { AtCandidate } from '@/lib/atCandidates'
import { forgetComposerRestored, markComposerRestored, registerComposer } from '@/lib/composerBridge'
import { markComposerBusy } from '@/lib/composerBusy'
import { useDraft } from '@/lib/drafts'
import {
  insertInlineMark,
  isInlineMark,
  keepKnownMarks,
  marksAsSpaces,
  normalizeInlineInput,
  orderForSending,
  splitInlineMarks,
  withoutInlineMarks,
} from '@/lib/inlineImages'
import { takeInlineMark, 頁の名 } from '@/lib/inlineMarkPool'
import {
  addUnreadSend,
  dropUnreadSend,
  dropUnreadSendsOf,
  findUnreadSends,
  holdPreviews,
  type UnreadSend,
} from '@/lib/unreadSends'
import { uploadAttachment } from '@/lib/hostfs'
import {
  appendQueuedToDraft,
  READ_HOLD_MS,
  sendsBehindWork,
  shouldRestoreOnEsc,
  turnRunning,
} from '@/lib/escRestore'
import { historyEntriesOf, stepHistory, type HistoryState } from '@/lib/inputHistory'
import {
  historyDirectionOf,
  isCandidateAccept,
  isCandidateMove,
  isComposerSubmit,
  isPlainEscape,
} from '@/lib/keys'
import { isEnded, type SessionStatus } from '@/lib/protocol'
import type { CardId } from '@/lib/protocol'
import { 控えを持つ長さ } from '@/lib/sendRestoreWindow'
import {
  builtinHarvest,
  matchCandidates,
  slashQueryAt,
  type CandidateHarvest,
  type SlashCandidate,
} from '@/lib/slashCandidates'
import { collectCandidates, keptHarvest } from '@/lib/slashHarvest'
import { sendTerminalKey } from '@/lib/terminalBridge'
import { BUILTIN_COMMANDS } from '@/lib/builtinCommands'
import { restoreQueuedImages } from '@/lib/queuedImages'
import { preplaceBlob } from '@/lib/sharedBlob'
import type { QueuedImages } from '@/lib/composerBridge'
import { mayBeCut, sameSentText } from '@/lib/sentText'
import { useAuthStore } from '@/stores/auth'
import {
  clearCardNotices,
  pushCardNotice,
  useSessionCard,
  getSessionCard,
  subscribeSessionChanges,
} from '@/stores/sessions'
import { newOpId } from '@/lib/rewind'
import {
  dropOutgoing,
  dropOutgoingByEcho,
  endOutgoingOf,
  giveBack,
  handedOver,
  isSendFull,
  isUploading,
  onOutgoingReturned,
  outgoingByEcho,
  outgoingOf,
  SENT_LIMIT,
  settleWaitingImages,
  startOutgoing,
  useUploading,
  waitingImagesOf,
  whenSent,
  whenTooLate,
  type Outgoing,
} from '@/stores/outbox'
import { dropSentEcho, dropSentEchoesOf, sentEchoesOf, type SentEcho } from '@/stores/sentEcho'
import { addSentEcho, humanPromptTexts, queuedItems, watchUserMessage, withdrawSent } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { AtMenu } from './AtMenu'
import { InlineImageLayer, type MarkLayerHandle } from './InlineImageLayer'
import { keepInSight, MAX_VISIBLE, SlashMenu } from './SlashMenu'
import { useAtCompletion } from './useAtCompletion'
import { isPlaceImageKey, useImageDrag } from './useImageDrag'
import { useKeptEffect, usePjtHiddenCheck, usePjtScreenKey } from '@/lib/pjtTabScope'

/**
 * 送った1件を `↑`・Esc で戻せる長さ（ミリ秒）。読まれたと分からないまま、いつまでも
 * `↑` を奪わないための窓。断りで戻す分はここではなく `stores/outbox.ts` が持つ
 */
const RESTORE_WINDOW_MS = 20_000
const COMMAND_LINE = /^\/[^\s/]+(?:\s|$)/u
const 写しの型 = 'application/x-agentdashboard-inline'

function watchCardWindow(cardId: CardId, onOpen: () => void): () => void {
  const openedAt = () => {
    const meta = getSessionCard(cardId)
    return [meta?.screen_relay?.requested_at, meta?.pending_prompt?.requested_at]
  }
  const before = openedAt()
  const stop = subscribeSessionChanges(() => {
    if (openedAt().some((at, kind) => at !== undefined && at !== before[kind])) {
      stop()
      onOpen()
    }
  })
  return stop
}

/** 組み込みのスラッシュコマンドと `!` の行（シェルの実行）は、打った文の形で記録に残らないので、控えを出さない */
function isEchoed(平文: string, images: number): boolean {
  const name = /^\/([^\s/]+)(?:\s|$)/u.exec(平文.trim())?.[1]
  if (name !== undefined && BUILTIN_COMMANDS.some((command) => command.name === name)) return false
  if (平文.trimStart().startsWith('!')) return false
  return 平文.trim() !== '' || images > 0
}

/** 控えの画像の番号。利用者が字で書いた `[Image #N]` とは重ねない */
function echoNumbers(平文: string, count: number): number[] {
  const typed = new Set([...平文.matchAll(/\[Image #(\d+)\]/gu)].map((found) => Number(found[1])))
  const numbers: number[] = []
  for (let number = 1; numbers.length < count; number += 1) if (!typed.has(number)) numbers.push(number)
  return numbers
}

/** 控えの吹き出しに出す文。画像は記録と同じ `[Image #N]` にする（文の中へ置いていない画像は、文の頭に並ぶ） */
function echoTextOf(平文: string, 位置: readonly (number | null)[], 番号: readonly number[]): string {
  const chars = [...平文]
  const placed = 位置.flatMap((at, index) => (at === null ? [] : [{ at, index }]))
  for (const { at, index } of placed.sort((a, b) => b.at - a.at || b.index - a.index)) {
    chars.splice(at, 0, `[Image #${番号[index]}]`)
  }
  const loose = 位置.flatMap((at, index) => (at === null ? [`[Image #${番号[index]}] `] : []))
  return loose.join('') + chars.join('')
}

/**
 * 送った瞬間の吹き出しを出す。絵は手元の写しで見せる。
 *
 * `置いた` には、PC へ運んだ後の置き場所を渡す（本物の行が、その名で絵を引く）。
 */
function 吹き出しを出す(
  cardId: CardId,
  host: string,
  draft: string,
  並び: readonly Attachment[],
): { echo: SentEcho; 置いた: (path: string, at: number) => void } | null {
  const { text: 平文, at: 位置 } = splitInlineMarks(draft, 並び.map((one) => one.mark ?? null))
  if (!isEchoed(平文, 並び.length)) return null
  const 鍵 = 鍵を採る()
  const owner = {}
  holdPreviews(owner, 並び)
  const 手放す手: (() => void)[] = []
  const 置く = (path: string, at: number) => 手放す手.push(preplaceBlob(host, path, 並び[at]!.bytes))
  const 番号 = echoNumbers(平文, 並び.length)
  const images = 並び.map((_, at) => ({ path: `sent-echo/${鍵}/${at}`, number: 番号[at]! }))
  images.forEach(({ path }, at) => 置く(path, at))
  const echo: SentEcho = addSentEcho(cardId, {
    plain: 平文,
    draft,
    text: echoTextOf(平文, 位置, 番号),
    images,
    attachments: 並び,
    adopt: (paths) => {
      dropOutgoingByEcho(echo.id)
      paths.forEach((path, at) => {
        if (path !== null && 並び[at] !== undefined) preplaceBlob(host, path, 並び[at]!.bytes)()
      })
    },
    onGone: () => {
      手放す手.forEach((release) => release())
      holdPreviews(owner, [])
    },
  })
  return { echo, 置いた: 置く }
}

function 打ったことにして書き換える(field: HTMLTextAreaElement, next: string): boolean {
  const now = field.value
  let from = 0
  while (from < now.length && from < next.length && now[from] === next[from]) from += 1
  let end = now.length
  let nextEnd = next.length
  while (end > from && nextEnd > from && now[end - 1] === next[nextEnd - 1]) {
    end -= 1
    nextEnd -= 1
  }
  if (from > 0 && /[\ud800-\udbff]/.test(now[from - 1]!)) from -= 1
  if (/[\udc00-\udfff]/.test(now[end] ?? '')) {
    end += 1
    nextEnd += 1
  }
  field.setSelectionRange(from, end)
  const piece = next.slice(from, nextEnd)
  const done =
    piece === ''
      ? document.execCommand?.('delete')
      : document.execCommand?.('insertText', false, piece)
  return done === true && field.value === next
}

function 印ごと写す(event: ReactClipboardEvent<HTMLTextAreaElement>): boolean {
  const field = event.currentTarget
  const 選んだ = field.value.slice(field.selectionStart, field.selectionEnd)
  if (![...選んだ].some(isInlineMark)) return false
  event.preventDefault()
  event.clipboardData.setData('text/plain', withoutInlineMarks(選んだ, 'all'))
  event.clipboardData.setData(写しの型, JSON.stringify({ page: 頁の名, text: 選んだ }))
  return true
}

function この頁の写し(data: DataTransfer): string | null {
  const raw = data.getData(写しの型)
  if (!raw) return null
  try {
    const { page, text } = JSON.parse(raw) as { page?: unknown; text?: unknown }
    return page === 頁の名 && typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

/** 直前に送った1件の控え。`↑`・Esc が押されたら画面へ戻す。 */
interface 控え {
  /** 送った1件（`stores/outbox.ts`）。片付いた後も、戻す中身としてここで持つ */
  item: Outgoing
  /** 窓を閉じるための時計。差し替え・解決・畳みのときに止める */
  timer: ReturnType<typeof setTimeout>
  /**
   * 記録の見張りを外す（取り消し 設計§4）。
   *
   * **時計とは別に要る。** 時計は「届かなかったとき」の保険で、こちらは
   * 「**読まれたから、もう取り消せない**」を知る本筋である。
   */
  見張りを外す: () => void
  読まれた: boolean
  稼働を見た: boolean
  作業の後ろへ送った: boolean
  送った時刻: number
}

interface Props {
  /** 外から寸法を決める（帯へ横並びに置くため） */
  className?: string
  leading?: ReactNode
  cardId: CardId
  status: SessionStatus
  /**
   * このカードを抱えている PC（画像添付 設計§9-2）。
   *
   * **必ず在る。** `hostOf()` は `agentId ?? LOCAL_HOST` を返すので、ローカルモードでも
   * 文字列（`"local"`）になる。**「宛先が分からないから口を出さない」という分岐は
   * 作らない**——`null` になる経路が無いので、書いても一度も通らない死んだ枝になる。
   *
   * **古い PC のカードでも口は出る。** 設計§4-1 は「名乗らない PC には出さない」と
   * 書いているが、そうは作っていない（ブラウザは `supports_blob_write` を読まない）。
   * 置く側が **409 で断る**ので、押した人には「いまのこの相手ではできない」が届く——
   * **同じ仕組みを使うファイル閲覧も口を隠していない**ので、そちらへ揃えてある。
   */
  host: string
  /**
   * 十字ボタンが出ている間は高さを詰める（十字ボタン設計§11）。
   *
   * **消さない。** 要素が消えると日本語の変換中の文字が復元できない——変換途中の
   * 文字は入力欄の値としてまだ確定していないため、消えた瞬間に取り戻す先が無くなる。
   * この判断が、判定を「迷ったら出す」側へ倒せる根拠になっている。
   */
}

export function Composer({ cardId, status, host, className = '', leading }: Props) {
  const sendInput = useWsStore((state) => state.sendInput)
  const cancelInput = useWsStore((state) => state.cancelInput)
  // 下書きの鍵を分けるためのアカウント。**`lib/` から `stores/` は読まない**ので、
  // 読むのはこちら側（十字ボタン設計§11 のフェーズ3 の訂正）
  const account = useAuthStore((state) => state.auth.account)
  const [下書き, setText] = useDraft(cardId, account)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const layerRef = useRef<MarkLayerHandle>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  // 付いている添付。**下書きと違って覚えない**——`File` はページを跨いで持てないし、
  // 「前に開いたときの画像がまだ付いている」のは押す人の意図と食い違う
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const 印 = attachments.flatMap((one) => (one.mark ? [one.mark] : []))
  const text = keepKnownMarks(下書き, 印)
  const 下書きの今 = useRef(下書き)
  下書きの今.current = 下書き
  const [選択, set選択] = useState<{ start: number; end: number } | null>(null)
  // 運んでいる最中。二度押しで同じ画像を2回置かせない
  const sending = useUploading(cardId)
  // 断られた理由と、運びに失敗した理由。**画面にそのまま出す**
  // 大きく見ている1枚。**送る前に中身を確かめる道**（利用者の指定 2026-09-03）——
  // 細かい字のスクショは、小窓の大きさでは読めない
  const [拡大中, set拡大中] = useState<Attachment | null>(null)
  // 断りの並び。**文字列そのものを React の鍵にしない**——同じ名前のファイルを
  // 2つ落とすと鍵がぶつかって、片方しか出ない
  const [trouble, setTrouble] = useState<{ id: string; text: string }[]>([])
  // 直前に送った1件の控え。`↑`・Esc で戻す
  const 控え中 = useRef<控え | null>(null)
  const 絵の持ち主 = useRef({})
  const 戻している絵 = useRef(new Set<Attachment>())
  const 受け取った絵 = useRef(new Set<Attachment>())
  const 添付の今 = useRef(attachments)
  添付の今.current = attachments
  const 片付いた = useRef(false)
  const [, set片付けの回] = useState(0)
  const ended = isEnded(status)
  // 打てるものの一覧。**集めるのは1回だけ**——打鍵のたびにディスクを舐めると、
  // この機械では106件ぶんの読み取りが毎回走る
  const [harvest, setHarvest] = useState<CandidateHarvest | null>(null)
  // 一覧の中で選ばれている番号。**打ち直すたびに選び直しへ戻す**。
  // **`null` は「まだ人が選んでいない」**——厳密な一致では先頭が選ばれたものとして
  // 扱い（今日どおり）、あいまいな一致と集めている途中では**どれも選ばれていないまま**
  // 開く（設計§20-5）
  const [selected, setSelected] = useState<number | null>(null)
  // Esc で閉じたか。**打ち直せばまた開く**——閉じたまま戻らないと、打ち間違いを
  // 直すたびに一覧を諦めることになる
  const [dismissed, setDismissed] = useState(false)
  const [付け替え, set付け替え] = useState<string | null>(null)
  const 選ばれている名前 = useRef<string | null>(null)
  const 矢印で選んだ = useRef(false)
  // いま入力欄のどこに居るか。**一覧を出すかは、先頭ではなくここで決まる**——
  // 文の途中に打った `/` でも名前を思い出せるように（2026-09-08）
  const [caret, setCaret] = useState(0)
  // 確定したあとに置きたい位置。**入力欄は `text` で操られている**ので、放っておくと
  // 差し替えた瞬間に末尾へ飛び、続きを打つと文の最後へ入る
  const 置き直す位置 = useRef<number | null>(null)
  const project = useSessionCard(cardId)?.project
  const 履歴の巡り = useRef<HistoryState | null>(null)
  // 添付の口を出すかどうかは**終わっているか**だけで決まる。`host` は必ず在るので
  // 「宛先が分からない」という枝は作らない（作っても一度も通らない）
  const 添付できる = !ended

  const 片付けを頼む = () => set片付けの回((now) => now + 1)

  const 絵を持つ = (入力欄の絵: readonly Attachment[]) =>
    holdPreviews(絵の持ち主.current, [
      ...入力欄の絵,
      ...戻している絵.current,
      ...(控え中.current?.item.attachments ?? []),
    ])

  const 絵を戻す = (画像: readonly Attachment[]) => {
    for (const one of 画像) 戻している絵.current.add(one)
    絵を持つ(添付の今.current)
    setAttachments((now) => [...now, ...画像.filter((one) => !now.includes(one))])
  }

  const 控えを捨てる = () => {
    const held = 控え中.current
    if (held === null) {
      return
    }
    控え中.current = null
    clearTimeout(held.timer)
    held.見張りを外す()
    片付けを頼む()
  }

  /** 続けて2つ戻るときも、1つ目を消さない */
  const 下書きへつなぐ = (one: string) => {
    const next = appendQueuedToDraft(下書きの今.current, [one].filter(Boolean))
    下書きの今.current = next
    setText(next)
  }

  /** 入力欄へ戻した1件をやめる。画像は、先に入力欄の側で抱えてから呼ぶ */
  const 取り消す = (item: Outgoing) => {
    if (dropOutgoing(item.op)?.stage === 'sent') cancelInput(cardId, item.op)
    if (item.unread !== null) dropUnreadSend(item.unread)
  }

  /**
   * 控えを画面へ戻す。引き金は、送った直後の `↑` と Esc（取り消し 設計§5）。
   *
   * **文も添付も同じ経路で戻る。** 添付の実体はサーバ側に残っている（掃除される
   * のはセッションを畳むときで、送信では消えない）ので、戻したらそのまま送り直せる。
   */
  const 控えを戻す = (経路: '↑' | 'Esc'): boolean => {
    const held = 控え中.current
    if (held === null) {
      return false
    }
    if (held.読まれた && 経路 !== 'Esc') {
      return false
    }
    const 待たせている = 作業の後ろに居る(held)
    控えを捨てる()
    // 押したあとに書き始めた文は消さず、その後ろへつないで戻す。戻さないと、出していた
    // 吹き出しごと送った文が消える
    const { item } = held
    const 戻す前 = 下書きの今.current
    下書きへつなぐ(item.draft)
    const 戻した後 = 下書きの今.current
    if (経路 === '↑' && !待たせている) {
      whenTooLate(item.op, () => {
        // 書き足していなければ、戻した文を引っ込める。残すと、同じ指示を二重に送る
        if (!片付いた.current && 下書きの今.current === 戻した後) {
          下書きの今.current = 戻す前
          setText(戻す前)
          setAttachments((now) => now.filter((one) => !item.attachments.includes(one)))
        }
        pushCardNotice(cardId, '取り消す前に、Claude へ届いていました', 'send_input')
      })
    }
    絵を戻す(item.attachments)
    取り消す(item)
    if (item.echo !== null) dropSentEcho(item.echo)
    markComposerRestored(cardId, item.plain, item.attachments.length)
    withdrawSent(cardId, item.plain)
    return true
  }

  const statusRef = useRef(status)
  statusRef.current = status

  const 作業の後ろに居る = (held: 控え): boolean =>
    held.作業の後ろへ送った ||
    queuedItems(cardId).some((one) =>
      sameSentText(one.text.trim(), held.item.plain.trim(), held.item.attachments.length),
    )

  /**
   * `↑` で引っ込められるか。端末が受け取った後（`input_sent`）で、作業の後ろで待っても
   * いない指示は、もう Claude が読み始めている。戻すと、取り消せたように見えて実行される
   */
  const 上で戻せるか = (): boolean => {
    const held = 控え中.current
    return held !== null && !held.読まれた && (outgoingOf(held.item.op) !== undefined || 作業の後ろに居る(held))
  }

  /** 端末が受け取ったが、まだ記録に無い文。`↑` の履歴の、いちばん新しい所へ足す */
  const 受け取り済みの文 = (): string[] =>
    sentEchoesOf(cardId)
      .filter((echo) => outgoingByEcho(echo.id) === undefined)
      .map((echo) => echo.plain)

  const Escで戻せるか = (): boolean => {
    const held = 控え中.current
    return (
      !ended &&
      !isUploading(cardId) &&
      shouldRestoreOnEsc({
        held: held !== null,
        read: held?.読まれた ?? false,
        queued: held !== null && 作業の後ろに居る(held),
        composerEmpty: text === '' && attachments.length === 0,
        statusKind: status.kind,
        sinceSentMs: held === null ? Number.POSITIVE_INFINITY : Date.now() - held.送った時刻,
      })
    )
  }

  const Escで戻す = (): boolean => Escで戻せるか() && 控えを戻す('Esc')

  const 読まれたことにする = () => {
    const held = 控え中.current
    if (held === null) {
      return
    }
    held.読まれた = true
    held.見張りを外す()
    held.見張りを外す = () => {}
    clearTimeout(held.timer)
    held.timer = setTimeout(控えを捨てる, READ_HOLD_MS)
    held.稼働を見た = turnRunning(statusRef.current.kind)
  }

  const 待ちの本文を入れる = (texts: readonly string[], images?: QueuedImages) => {
    const 見つけた = findUnreadSends(cardId, texts)
    // 手元の控えが無い文（ページを開き直した後など）の絵は、PC から取り直す
    if (images?.some((one, at) => 見つけた[at] === undefined && one && one.length > 0)) {
      void 絵を取り直して入れる(texts, images, 見つけた)
      return
    }
    待ちを入れる(texts, 見つけた, [])
  }

  const 絵を取り直して入れる = async (
    texts: readonly string[],
    images: QueuedImages,
    見つけた: readonly (UnreadSend | undefined)[],
  ) => {
    let 使った印 = 下書きの今.current
    const 本文 = [...texts]
    const 取れた絵: Attachment[] = []
    let 失敗 = 0
    for (const [at, one] of texts.entries()) {
      const wanted = images[at]
      if (見つけた[at] !== undefined || !wanted?.length) continue
      const got = await restoreQueuedImages(host, one, wanted, 使った印)
      本文[at] = got.text
      使った印 += got.attachments.map((image) => image.mark ?? '').join('')
      取れた絵.push(...got.attachments)
      失敗 += got.failed
    }
    if (片付いた.current) {
      const 画像 = [...見つけた.flatMap((sent) => sent?.attachments ?? []), ...取れた絵]
      const 戻す文 = 本文.map((one, at) => 見つけた[at]?.text ?? one).filter(Boolean)
      giveBack(cardId, appendQueuedToDraft('', 戻す文), 画像)
      for (const sent of 見つけた) if (sent) dropUnreadSend(sent)
      if (失敗 > 0) pushCardNotice(cardId, `画像を${失敗}枚戻せませんでした`, 'send_input')
      return
    }
    手元の操作.current.待ちを入れる(本文, 見つけた, 取れた絵)
    if (失敗 > 0) setTrouble([{ id: 鍵を採る(), text: `画像を${失敗}枚戻せませんでした` }])
  }

  const 待ちを入れる = (
    texts: readonly string[],
    見つけた: readonly (UnreadSend | undefined)[],
    取れた絵: readonly Attachment[],
  ) => {
    const held = 控え中.current
    if (
      held !== null &&
      held.item.unread === null &&
      texts.some((one) => sameSentText(one.trim(), held.item.plain.trim(), held.item.attachments.length))
    ) {
      控えを捨てる()
    }
    const 本文 = texts.map((one, at) => 見つけた[at]?.text ?? one).filter((one) => one !== '')
    setText(appendQueuedToDraft(text, 本文))
    const 画像 = [...見つけた.flatMap((sent) => sent?.attachments ?? []), ...取れた絵]
    if (画像.length > 0) 絵を戻す(画像)
    for (const sent of 見つけた) {
      if (sent === undefined) continue
      dropUnreadSend(sent)
      if (控え中.current?.item.unread === sent) 控えを捨てる()
    }
    inputRef.current?.focus()
  }

  const 巻き戻した本文を入れる = (restored: string): boolean => {
    if (text !== '' || attachments.length > 0) {
      return false
    }
    setText(restored)
    const active = document.activeElement
    const typingElsewhere =
      active instanceof HTMLElement &&
      active !== inputRef.current &&
      (active.isContentEditable ||
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement)
    if (!typingElsewhere) {
      inputRef.current?.focus()
    }
    return true
  }

  /** 「まだ届いていないようです」の行から戻す。運んでいる途中なら、運び終えても送らない */
  const 届かない文を戻す = (echo: SentEcho) => {
    const item = outgoingByEcho(echo.id)
    if (控え中.current?.item.echo === echo.id) 控えを捨てる()
    下書きへつなぐ(echo.draft)
    絵を戻す(echo.attachments)
    if (item !== undefined) 取り消す(item)
    else for (const sent of findUnreadSends(cardId, [echo.text])) if (sent) dropUnreadSend(sent)
    dropSentEcho(echo.id)
    inputRef.current?.focus()
  }

  /** 送れなかった文と画像を戻す。打ち始めた文は消さずにつなぐ */
  const 戻りを入れる = (draft: string, 画像: readonly Attachment[]) => {
    下書きへつなぐ(draft)
    絵を戻す(画像)
  }

  const 操作 = { Escで戻す, 待ちの本文を入れる, 待ちを入れる, 届かない文を戻す, 戻りを入れる, 絵を戻す, 巻き戻した本文を入れる }
  const 手元の操作 = useRef(操作)
  手元の操作.current = 操作
  const 裏か = usePjtHiddenCheck()
  useKeptEffect(() => {
    const 外す = registerComposer(cardId, {
      parked: 裏か,
      restoreOnEsc: () => 手元の操作.current.Escで戻す(),
      appendQueued: (texts, images) => 手元の操作.current.待ちの本文を入れる(texts, images),
      restoreSent: (echo) => 手元の操作.current.届かない文を戻す(echo),
      takeReturned: (draft, 画像) => 手元の操作.current.戻りを入れる(draft, 画像),
      restoreRewound: (restored) => 手元の操作.current.巻き戻した本文を入れる(restored),
    })
    // 入力欄が無い間に戻ってきた画像を付ける
    const 待っていた = waitingImagesOf(cardId).filter((one) => !受け取った絵.current.has(one))
    if (待っていた.length > 0) {
      for (const one of 待っていた) 受け取った絵.current.add(one)
      手元の操作.current.絵を戻す(待っていた)
    }
    return 外す
  }, [cardId])

  useEffect(() => {
    const held = 控え中.current
    if (held === null || !held.読まれた) {
      return
    }
    if (turnRunning(status.kind)) {
      held.稼働を見た = true
      return
    }
    if (held.稼働を見た || status.kind === 'ended') {
      控えを捨てる()
    }
  }, [status.kind])

  // 断りで戻った1件の控えは捨てる。残すと `↑`・Esc でもう一度戻る
  useKeptEffect(
    () =>
      onOutgoingReturned((item) => {
        if (控え中.current?.item === item) 控えを捨てる()
      }),
    [cardId],
  )

  // 置いたままの添付と控えの絵は、畳まれるときに手放す。まだ読まれていない送信の絵は
  // `lib/unreadSends.ts` が持ち続け、画面を移った後の取り消しでも戻せる
  useLayoutEffect(() => {
    for (const one of attachments) 戻している絵.current.delete(one)
    絵を持つ(attachments)
    settleWaitingImages(cardId, attachments)
  })
  useKeptEffect(() => {
    片付いた.current = false
    return () => {
      片付いた.current = true
      控えを捨てる()
      戻している絵.current.clear()
      holdPreviews(絵の持ち主.current, [])
    }
  }, [])
  useEffect(() => {
    if (ended) {
      dropUnreadSendsOf(cardId)
      dropSentEchoesOf(cardId)
      endOutgoingOf(cardId)
    }
  }, [ended, cardId])

  // 抱えている間だけ、台帳へ1行置く（`lib/composerBusy.ts`）。**版が切り替わったとき、
  // このタブが自分で読み直してよいか**の判定に使う——添付は読み直すと消えるので、
  // 抱えているタブは読み直さずバナーを出して人に任せる。
  //
  // **依存は真偽値1つにする。** `attachments` を依存に置くと、上の後始末と同じ罠を踏む
  // （付け外しのたびに効果が走り、登録し直しの隙間が増える）。真偽値なら動くのは
  // 0→1 と 1→0 の2回だけで、2枚目・3枚目を足しても1枚外しても走らない。
  //
  // **`sending` も数える。** 画像つきは運んでいる間に入力欄が空になるが、読み直すと消える。
  //
  // **`控え中` も数えない。** あれは送信が通るたびに 20 秒持つが、版の入れ替えでは
  // 接続が既に切れており、戻すきっかけになる `↑`・Esc の相手が居ない。
  // 数えると「送信直後の20秒はどのタブも読み直さない」という、誰も得しない停止になる。
  const 抱えている = attachments.length > 0 || sending
  // **裏のタブに回しても札は下ろさない**（`useEffect` だと下りて、版の切り替えで添付ごと
  // 読み直される）。裏で添付が増減しても追える
  const 画面の名 = usePjtScreenKey()
  useInsertionEffect(() => (抱えている ? markComposerBusy(画面の名) : undefined), [抱えている, 画面の名])

  // 打てるものを、その PC のディスクから数え上げる（設計§2）。
  //
  // **`/` を打った時点ではなく、開いた時点で集める。** 打ってから読みに行くと、
  // 1文字目と一覧が出るまでに待ちが挟まる——この機械では106件あり、フォルダを
  // 何枚も舐めるので体感に出る。
  //
  // **終わったセッションでは集めない。** 打てないので一覧も要らない。
  useKeptEffect(() => {
    if (ended) {
      return
    }
    let 生きている = true
    // **集め終わるのを待たせない。** 前に集めたもの、無ければ組み込みだけを先に出す。
    // 回線が遅いと、集め終わるまでに何十秒もかかりうる
    setHarvest(keptHarvest(host, project) ?? builtinHarvest())
    const 入れ替える = (got: CandidateHarvest) => {
      // **↑↓ で選んだ行を、入れ替わりで別の命令にしない。** 同じ名前の行へ付け替える。
      // 自動で先頭が選ばれていただけなら引き継がず、新しい一覧の先頭を選ぶ
      set付け替え(矢印で選んだ.current ? 選ばれている名前.current : null)
      setSelected(null)
      setHarvest(got)
    }
    void (async () => {
      try {
        const got = await collectCandidates(host, project)
        if (!生きている) {
          return
        }
        入れ替える(got)
        // **集め終わりに1行だけ**（設計§11）。1件ごとには出さない——
        // 打鍵のたびに三桁の行が積まれる。
        //
        // **落としたぶんは画面から消える**ので、ここに数が残っていないと
        // 「自分のコマンドが出てこない」を切り分けられない
        report(
          'slash_candidates',
          'INFO',
          `候補 ${got.candidates.length} 件（隠し ${got.hidden}・読めず ${got.unreadable}・打ち切り ${got.truncated}）`,
          { cardId },
        )
      } catch (error) {
        if (!生きている) {
          return
        }
        // **集められなくても入力欄は使える。** 一覧が出ないだけで、打って送る道は残る
        setHarvest({
          candidates: [],
          hidden: 0,
          unreadable: 1,
          truncated: false,
        })
        report(
          'slash_candidates',
          'INFO',
          `候補を集められなかった：${String(error)}`,
          { cardId },
        )
      }
    })()
    return () => {
      生きている = false
    }
  }, [cardId, host, project, ended])

  const 判定の文 = marksAsSpaces(text)
  // いま居る語が `/` で始まっているか。**入力の先頭とは限らない**（設計§5-2）
  const 問い合わせ = slashQueryAt(判定の文, caret)
  // 打った文字で狭める。**並びは入れ替えない**（押そうとした的が逃げる）。
  // 渡すのは**入力欄の全文ではなく語のほう**——全文だと、文の途中の `/` が
  // `filterCandidates` の「`/` で始まるか」に落ちる
  const 当たり = matchCandidates(harvest?.candidates ?? [], 問い合わせ?.token ?? '')
  const 候補 = 付け替え === null ? 当たり.candidates : keepInSight(当たり.candidates, 付け替え)
  // あいまいな一致で拾えたか（設計§20-5・§20-6）。**確定キーの扱いと、添える一言が
  // これで変わる**——当たりを緩めた結果、今日0件だった入力が1件以上になるので、
  // 放っておくと**本文の途中の `/なにか` で Enter が改行でなくなる**
  const あいまい = 当たり.tier === 'words' || 当たり.tier === 'distance'
  // 一覧を出すか。**`/` の語の中に居なければ出さない**ので、普通の指示を
  // 打っている最中にも、引数を打っている最中にも被さらない
  const 候補が出ている =
    !ended && !dismissed && 問い合わせ !== null && harvest !== null

  const at = useAtCompletion({ text: 判定の文, caret, host, cwd: project, disabled: ended })

  const 集めている = harvest?.collecting ?? false

  // いま実際に選ばれている番号。**厳密なら先頭、あいまいなら「なし」から始まる**。
  // **集めている途中も「なし」**
  const 付け替え先 = 付け替え === null ? -1 : 候補.findIndex((candidate) => candidate.name === 付け替え)
  const 選んでいる番号 =
    selected !== null
      ? Math.min(selected, Math.max(0, 候補.length - 1))
      : 付け替え先 >= 0
        ? 付け替え先
        : あいまい || 集めている
          ? null
          : 0
  useLayoutEffect(() => {
    選ばれている名前.current =
      候補が出ている && 選んでいる番号 !== null ? (候補[選んでいる番号]?.name ?? null) : null
  })

  /** 選んでいるものを入力欄へ入れる。**`setText` を通す**ので書きかけが追随する */
  const 確定する = (candidate: SlashCandidate) => {
    const 場所 = 問い合わせ
    if (場所 === null) return
    // **語のぶんだけを差し替える。** 先頭から置き換えると、文の途中で選んだ瞬間に
    // 前の文が丸ごと消える
    const 次の文 = `${text.slice(0, 場所.start)}/${candidate.name}${text.slice(場所.end)}`
    const 次の位置 = 場所.start + 1 + candidate.name.length
    if (次の文 === text) {
      inputRef.current?.setSelectionRange(次の位置, 次の位置)
      setCaret(次の位置)
    } else {
      setText(次の文)
      置き直す位置.current = 次の位置
    }
    setDismissed(true)
    inputRef.current?.focus()
  }

  const 参照を確定する = (candidate: AtCandidate) => {
    if (at.query === null) return
    const 結果 = applyAtPick(text, at.query, candidate)
    setText(結果.text)
    置き直す位置.current = 結果.caret
    inputRef.current?.focus()
  }

  // 差し替えたあと、名前の直後へ戻す。**`text` が変わったあとでないと効かない**
  useLayoutEffect(() => {
    const 位置 = 置き直す位置.current
    if (位置 === null) return
    置き直す位置.current = null
    inputRef.current?.setSelectionRange(位置, 位置)
    setCaret(位置)
  }, [text])

  const 印の今 = useRef(印)
  印の今.current = 印

  const 欄を書き換える = (field: HTMLTextAreaElement, next: string, at: number) => {
    field.focus()
    if (next !== field.value && !打ったことにして書き換える(field, next)) {
      field.value = next
      setText(next)
      履歴の巡り.current = null
    }
    field.setSelectionRange(at, at)
    setCaret(at)
  }

  const 文へ入れる = (mark: string, index: number) => {
    const field = inputRef.current
    if (field === null || field.disabled || !印の今.current.includes(mark)) return
    const 次 = insertInlineMark(field.value, mark, index)
    欄を書き換える(field, 次.text, 次.caret)
  }

  const drag = useImageDrag({ formRef, inputRef, layerRef, onDrop: 文へ入れる })
  const 掴める = 添付できる && !sending

  /** 3経路の共通の入口。**判定は `pickImages` の1つを通る**（設計§9） */
  const 受け取る = async (files: readonly File[]) => {
    if (!添付できる || files.length === 0) {
      return
    }
    // **待つのは、中身の写しを取るからである**（`pickImages` の説明）。
    // 呼ぶ側（落とす・貼る・選ぶ）はどれも待たない——待たせても画面ですることが無い
    const { accepted, rejected } = await pickImages(files, {
      送り先: 'attachment',
    })
    if (片付いた.current) {
      accepted.forEach(releasePreview)
      return
    }
    const 付ける = accepted.map((one) => ({ ...one, mark: takeInlineMark(下書きの今.current) }))
    setAttachments((now) => [...now, ...付ける])
    setTrouble(rejected.map((text) => ({ id: 鍵を採る(), text })))
  }

  const 拡大する = (one: Attachment) => set拡大中(one)

  const 外す = (id: string) => {
    // 大きく見ているものを外したら、そちらも閉じる（消えた絵を見せ続けない）
    set拡大中((いま) => (いま?.id === id ? null : いま))
    const mark = attachments.find((one) => one.id === id)?.mark
    if (mark && text.includes(mark)) {
      setText(withoutInlineMarks(text, [mark]))
    }
    setAttachments((now) => now.filter((one) => one.id !== id))
  }

  const 入力欄を空にする = () => {
    履歴の巡り.current = null
    setText('')
    set拡大中(null)
    setAttachments([])
    setTrouble([])
    inputRef.current?.focus()
  }

  const submit = async () => {
    if (ended || isUploading(cardId)) {
      return
    }
    if (isSendFull(cardId)) {
      setTrouble([
        { id: 鍵を採る(), text: `まだ端末に届いていない指示が${SENT_LIMIT}件あります。届いてから送ってください` },
      ])
      return
    }

    const 並び = orderForSending(text, attachments)
    const { text: 平文, at: 位置 } = splitInlineMarks(
      text,
      並び.map((one) => one.mark ?? null),
    )
    const 置く位置 = 位置.some((one) => one !== null) ? 位置 : undefined

    // **前の断りを消してから送る。** 残したままだと、いま送ったぶんが断られたように見える
    //
    // **消すのは送信の断りだけ。** 種別を省くと全部消えるので、復旧の失敗や端末が
    // 開けない断り（どちらも消えない側・設計§7-3）が、指示を1つ送っただけで
    // **読む前に消える**——`clearCardError` の doc がまさにこれを禁じている
    clearCardNotices(cardId, 'send_input')

    const つながりの断り = () =>
      // **黙って戻らない**（2026-09-06）。線が閉じていると `sendInput` は送らずに
      // 偽を返すが、ここは以前**何も出さずに戻っていた**——押した人から見ると
      // 「押したのに何も起きない」だけで、**送れていないことが画面のどこにも出ない**。
      pushCardNotice(
        cardId,
        '送れていません（つながりが切れています）。打った文はそのまま残してあるので、つながり直してから送り直してください',
        'send_input',
      )

    const paths: string[] = []
    let item: Outgoing
    // 画像つきは、押した瞬間に入力欄を空にして吹き出しを出し、それから運ぶ（§2——
    // 先に運んでおくと、外したときに置いたものが残る）
    if (attachments.length > 0) {
      const 吹き出し = 吹き出しを出す(cardId, host, text, 並び)
      item = startOutgoing({ cardId, draft: text, plain: 平文, attachments, echo: 吹き出し?.echo.id ?? null })
      const { op } = item
      入力欄を空にする()
      // 運べなかった・送れなかったら戻す
      const 戻す = () => {
        giveBack(cardId, text, attachments)
        if (吹き出し !== null) dropSentEcho(吹き出し.echo.id)
        dropOutgoing(op)
      }
      try {
        for (const [at, one] of 並び.entries()) {
          const written = await uploadAttachment(host, cardId, one.bytes)
          // 運んでいる間に入力欄へ戻された。もう送らない
          if (outgoingOf(op) === undefined) return
          paths.push(written.path)
          吹き出し?.置いた(written.path, at)
        }
        if (!sendInput(cardId, 平文, paths, 置く位置, op)) {
          戻す()
          つながりの断り()
          return
        }
      } catch (err) {
        if (outgoingOf(op) === undefined) return
        戻す()
        const message = err instanceof Error ? err.message : '画像を置けませんでした'
        if (片付いた.current) pushCardNotice(cardId, message, 'send_input')
        else setTrouble([{ id: 鍵を採る(), text: message }])
        return
      }
    } else {
      const op = newOpId()
      // **送れたときだけ消す。** 送れていない文が消えるのが、いちばん困る形
      if (!sendInput(cardId, 平文, paths, 置く位置, op)) {
        つながりの断り()
        return
      }
      const 吹き出し = 吹き出しを出す(cardId, host, text, [])
      item = startOutgoing({ op, cardId, draft: text, plain: 平文, attachments, echo: 吹き出し?.echo.id ?? null })
    }
    handedOver(item.op)
    forgetComposerRestored(cardId, 平文)

    // **控えを取る。絵はまだ捨てない**（`↑`・Esc でそのまま戻せること）。
    // 前の控えが残っていれば、そちらはもう戻す相手が居ないので畳む
    控えを捨てる()
    item.unread =
      attachments.length > 0 || mayBeCut(平文) ? addUnreadSend({ cardId, plain: 平文, text, attachments }) : null
    const 貼る回数 =
      置く位置 !== undefined
        ? 位置.filter((one) => one !== null).length + (位置.includes(null) ? 1 : 0)
        : 0
    // **控えを先に置いてから見張りを付ける。** 逆にすると、見張りが即座に当たった
    // ときに畳む相手（`控え中.current`）がまだ居ない
    const held: 控え = {
      item,
      timer: setTimeout(
        控えを捨てる,
        控えを持つ長さ(
          RESTORE_WINDOW_MS,
          attachments.reduce((sum, one) => sum + one.bytes.size, 0),
          貼る回数,
        ),
      ),
      見張りを外す: () => {},
      読まれた: false,
      稼働を見た: false,
      作業の後ろへ送った: sendsBehindWork(status.kind),
      送った時刻: Date.now(),
    }
    控え中.current = held
    // 読まれたら畳む（取り消し 設計§4）。**時間の窓は保険として残す**——
    // 記録が届かない経路（線が切れた等）で永久に開いたままにしないため
    const 発言の見張りを外す = watchUserMessage(cardId, 平文, 読まれたことにする, attachments.length)
    const 窓の見張りを外す = COMMAND_LINE.test(平文)
      ? watchCardWindow(cardId, () => {
          const 片付ける = () => {
            if (item.unread !== null) dropUnreadSend(item.unread)
            if (item.echo !== null) dropSentEcho(item.echo)
            if (控え中.current === held) 控えを捨てる()
          }
          // 窓は前に送った命令が開けたのかもしれない。返事を待っている間は控えを残す
          if (!whenSent(item.op, 片付ける)) 片付ける()
        })
      : () => {}
    held.見張りを外す = () => {
      発言の見張りを外す()
      窓の見張りを外す()
    }

    if (attachments.length === 0) {
      入力欄を空にする()
    }
  }

  return (
    <form
      ref={formRef}
      data-testid="composer"
      // 縦に積む。**添付は入力欄の「上」**（§9-1）——下に置くと、送信ボタンとの間に
      // 押し間違えやすい列ができる
      // **`relative` は候補の一覧の寄せ先**（設計§6）。一覧は `absolute` で器の外へ
      // 重ねるので、この指定が無いと画面のどこか遠くへ飛ぶ
      className={`relative flex flex-col gap-1 ${className}`}
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
      // ドラッグ＆ドロップ。**`onDragOver` で既定を止めないと、ブラウザが
      // その画像を開いてしまい画面ごと入れ替わる**
      onDragOver={(event) => {
        if (添付できる) {
          event.preventDefault()
        }
      }}
      onDrop={(event) => {
        if (!添付できる) {
          return
        }
        event.preventDefault()
        受け取る([...event.dataTransfer.files])
      }}
    >
      {/*
        候補の一覧。**器の外へ重ねる**ので、ここに置いても入力欄の高さは動かない。
        0件でも出す——何に当たらなかったのかと、**そのまま送れる**ことを言うため（設計§6-4）
      */}
      {候補が出ている && (
        <SlashMenu
          candidates={候補}
          selected={選んでいる番号}
          fuzzy={あいまい}
          collected={harvest?.candidates.length ?? 0}
          unreadable={harvest?.unreadable ?? 0}
          truncated={harvest?.truncated ?? false}
          collecting={harvest?.collecting ?? false}
          text={問い合わせ?.token ?? text}
          onPick={確定する}
          onHover={(index) => {
            矢印で選んだ.current = false
            setSelected(index)
          }}
        />
      )}
      {at.open && (
        <AtMenu
          candidates={at.candidates}
          selected={at.selected}
          partial={at.partial}
          onPick={参照を確定する}
          onHover={at.select}
        />
      )}
      {attachments.length > 0 && (
        <ul
          data-testid="composer-attachments"
          className="flex flex-wrap items-center gap-2"
        >
          {attachments.map((one) => (
            <li
              key={one.id}
              data-testid="composer-attachment"
              data-held={drag.held?.one.id === one.id && !drag.held.dragging ? true : undefined}
              data-lifted={drag.held?.one.id === one.id && drag.held.dragging ? true : undefined}
              onPointerDown={(event) => {
                const 外すボタン = (event.target as Element).closest(
                  '[data-testid="composer-attachment-remove"]',
                )
                if (掴める && 外すボタン === null) drag.start(event, one)
              }}
              onContextMenu={drag.onContextMenu}
              // **札の形にする。** 絵だけを並べると、何を付けたのかが名前で確かめられない
              // （メッセンジャーの見せ方に揃えた・利用者の指定 2026-09-03）
              className={`border-border bg-card composer-inline-card relative flex w-[7.5rem]
                flex-col gap-1 rounded-lg border p-2 ${掴める && one.mark ? 'cursor-grab' : ''}`}
            >
              {/* **絵は切り抜かない。** 横長の画像で端が切れると、何を付けたのかが
                  確かめられない。`object-contain` で全体を入れ、余りは地の色で埋める */}
              <button
                type="button"
                data-testid="composer-attachment-open"
                aria-label={`${one.name} を大きく見る`}
                data-tip="大きく見る"
                aria-keyshortcuts="Alt+Enter"
                onClick={() => 拡大する(one)}
                onKeyDown={(event) => {
                  const { key, altKey, nativeEvent } = event
                  if (!isPlaceImageKey({ key, altKey, isComposing: nativeEvent.isComposing })) return
                  if (!掴める || !one.mark) return
                  event.preventDefault()
                  文へ入れる(one.mark, inputRef.current?.selectionEnd ?? text.length)
                }}
                className={`${掴める && one.mark ? 'cursor-grab ' : ''}bg-muted/40 focus-visible:ring-ring flex h-20 items-center
                  justify-center overflow-hidden rounded transition-opacity
                  hover:opacity-80 focus-visible:ring-2 focus-visible:outline-none
                  active:opacity-60`}
              >
                <img
                  src={one.preview}
                  alt={one.name}
                  draggable={false}
                  className="max-h-full max-w-full object-contain"
                />
              </button>
              {/* 名前は1行で切る。**全体は `data-tip` に残す**ので、乗せれば読める */}
              <span
                data-testid="composer-attachment-name"
                data-tip-cut={one.name}
                className="text-muted-foreground truncate text-[0.7rem] leading-tight"
              >
                {one.name}
              </span>
              <button
                type="button"
                data-testid="composer-attachment-remove"
                aria-label={`${one.name} を外す`}
                data-tip="外す"
                onClick={() => 外す(one.id)}
                // **当たり判定を 48px 取る**（DESIGN.md §24.3）。見た目は小さくてよいが、
                // 指で外せないと「付けたら取れない」になる
                className="text-muted-foreground hover:text-foreground active:text-foreground
                  absolute -top-3 -right-3 flex size-12 cursor-default items-center justify-center
                  transition-colors"
              >
                {/* 絵文字を使わない（DESIGN.md §33）。線で描く */}
                <span
                  aria-hidden
                  className="border-border bg-background flex size-5 items-center
                    justify-center rounded-full text-xs leading-none"
                >
                  ×
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {trouble.length > 0 && (
        <ul data-testid="composer-trouble" className="text-xs text-destructive">
          {trouble.map((断り) => (
            <li key={断り.id}>{断り.text}</li>
          ))}
        </ul>
      )}

      <div
        ref={boxRef}
        data-testid="composer-box"
        className="border-foreground/10 bg-input/30 shadow-[var(--lift-1)] has-[textarea:focus-visible]:border-ring/60 relative flex items-end gap-1 rounded-xl border p-1 transition-colors"
      >
        {leading}
        {添付できる && (
          <>
            <input
              ref={fileRef}
              type="file"
              multiple
              accept={ACCEPT_ATTRIBUTE}
              data-testid="composer-file"
              className="sr-only"
              onChange={(event) => {
                受け取る([...(event.target.files ?? [])])
                // 同じファイルを続けて選べるようにする（値が残ると change が出ない）
                event.target.value = ''
              }}
            />
            <Button
              type="button"
              /*
                **枠を外して線画だけにする**（細かい修正 設計§6-1・要件9）。お手本にした
                LINE と Discord は、どちらも入力欄まわりの補助操作に枠を持たない——
                器が並ぶと、どれが入力欄なのかが読み取りにくくなる。

                **塗らない。** 塗るのは送信だけ（`DESIGN.md` §15.1）——同じ濃さで
                並べると、どちらが「実行」なのかが読めなくなる。
              */
              variant="ghost"
              size="icon-sm"
              data-testid="composer-attach"
              aria-label="画像を添付"
              data-tip="画像を添付"
              disabled={sending}
              onClick={() => fileRef.current?.click()}
            >
              <PlusGlyph className="size-4" />
            </Button>
          </>
        )}
        <Textarea
          ref={inputRef}
          data-testid="composer-input"
          value={text}
          disabled={ended}
          // 畳んでも消さない。**行数を詰めるだけ**
          rows={1}
          placeholder={
            ended
              ? 'このセッションは終了しています'
              : 'Ctrl+Enter で送信'
          }
          onChange={(event) => {
            const field = event.target
            const 次 = normalizeInlineInput(
              text,
              field.value,
              field.selectionStart ?? field.value.length,
              印,
            )
            if (次.text !== field.value) {
              field.value = 次.text
              field.setSelectionRange(次.caret, 次.caret)
            }
            setText(次.text)
            setCaret(次.caret)
            // 打ち直したら、選び直しも一覧の開き直しもする。**閉じたまま戻らないと、
            // 打ち間違いを直すたびに一覧を諦めることになる**
            setSelected(null)
            set付け替え(null)
            矢印で選んだ.current = false
            setDismissed(false)
            履歴の巡り.current = null
          }}
          // **矢印やクリックで動いただけでも追う。** 打っていないのに居場所が変わる
          // 道はここしか無く、拾わないと `/` の語へ戻っても一覧が出ない
          onSelect={(event) => {
            const { selectionStart, selectionEnd } = event.currentTarget
            setCaret(selectionStart ?? 0)
            set選択(
              selectionStart === selectionEnd ? null : { start: selectionStart, end: selectionEnd },
            )
          }}
          onBlur={() => set選択(null)}
          onCopy={(event) => void 印ごと写す(event)}
          onCut={(event) => {
            const field = event.currentTarget
            const { selectionStart, selectionEnd } = field
            if (field.disabled || !印ごと写す(event)) return
            欄を書き換える(
              field,
              field.value.slice(0, selectionStart) + field.value.slice(selectionEnd),
              selectionStart,
            )
          }}
          // 貼り付け。**PC の Ctrl+V もスマホの長押し貼り付けも、ここへ来る**（§9）
          onPaste={(event) => {
            const files = [...event.clipboardData.files]
            if (files.length > 0) {
              // 画像が来たときだけ既定を止める。字を貼る動きは邪魔しない
              event.preventDefault()
              受け取る(files)
              return
            }
            const 写し = この頁の写し(event.clipboardData)
            if (写し === null) return
            event.preventDefault()
            const field = event.currentTarget
            const { selectionStart, selectionEnd } = field
            const 中身 = keepKnownMarks(写し, 印の今.current)
            const 次 = normalizeInlineInput(
              field.value,
              field.value.slice(0, selectionStart) + 中身 + field.value.slice(selectionEnd),
              selectionStart + 中身.length,
              印の今.current,
            )
            欄を書き換える(field, 次.text, 次.caret)
          }}
          onKeyDown={(event) => {
            // 候補の一覧が出ている間だけの押し分け（設計§7）。**必ず最初に見る。**
            //
            // **`候補が出ている` が偽なら、この枝は何も奪わずに下へ素通りする**——
            // 素の Enter は既存の経路のまま textarea の既定で改行になる。ここが
            // 崩れると、候補と関係なく Enter が改行でなくなるという、いちばん重い
            // 回帰になる（判定そのものは `lib/keys.ts` が持ち、ここには条件を散らさない）。
            //
            // **下の `ArrowUp`（送信の取り消し）とは同時に成立しない。** あちらは
            // 「入力欄が空」を要求し、こちらは `/` で始まっていることを要求するので、
            // 両方が真になる文字列が無い。**それでも順序を決めてある**のは、
            // 将来どちらかの条件が緩んだときに、どちらが勝つのかを読めるようにするため。
            const 押し分けの材料 = {
              key: event.key,
              ctrlKey: event.ctrlKey,
              altKey: event.altKey,
              metaKey: event.metaKey,
              shiftKey: event.shiftKey,
              isComposing: event.nativeEvent.isComposing,
            }
            if (
              集めている &&
              選んでいる番号 === null &&
              isCandidateAccept(押し分けの材料, 候補が出ている)
            ) {
              const 同じ名前 = 候補.find((one) => `/${one.name}` === 問い合わせ?.token)
              if (同じ名前) {
                event.preventDefault()
                確定する(同じ名前)
                return
              }
              if (問い合わせ?.start === 0 || isCandidateAccept(押し分けの材料, 候補が出ている, false)) {
                event.preventDefault()
                return
              }
            }
            // **選んでいない Enter は奪わない**（設計§20-5）。あいまいの層は「どれも
            // 選ばれていない」状態で開くので、素の Enter は今日と同じく改行になる。
            // **Tab は選んでいなくても確定する**ので、そのときは先頭を採る。
            // **集めている途中だけは別で**、選んでいない Enter・Tab は打った語と同じ名前だけを
            // 確定する。無ければ何も入れない（文の途中の語なら、改行はそのまま入る）
            if (
              isCandidateAccept(
                押し分けの材料,
                候補が出ている && 候補.length > 0,
                選んでいる番号 !== null,
              )
            ) {
              event.preventDefault()
              確定する(候補[Math.min(選んでいる番号 ?? 0, 候補.length - 1)])
              return
            }
            if (at.open) {
              if (isCandidateAccept(押し分けの材料, true, at.selected !== null)) {
                event.preventDefault()
                参照を確定する(at.candidates[at.selected ?? 0])
                return
              }
              const 動き = isCandidateMove(押し分けの材料, true)
              if (動き === 'close') {
                event.preventDefault()
                at.dismiss()
                return
              }
              if (動き !== null) {
                event.preventDefault()
                const いま = at.selected
                if (いま === null) {
                  at.select(0)
                } else {
                  at.select(
                    動き === 'up'
                      ? Math.max(0, いま - 1)
                      : Math.min(at.candidates.length - 1, いま + 1),
                  )
                }
                return
              }
            }
            const 操作 = isCandidateMove(押し分けの材料, 候補が出ている)
            // **当たるものが0件のときは、↑↓ を奪わない。** 動かす行が1つも無いのに
            // `preventDefault()` すると、`/` で始まる複数行を書いている最中に
            // **行を上下へ移動できなくなる**——一覧は「当たりません」を出したまま
            // 開いているので、`候補が出ている` だけを見ると奪ってしまう。
            // **Esc は0件でも要る**（畳む道が無くなるため）ので、そちらは通す。
            if (操作 === 'close' || (操作 !== null && 候補.length > 0)) {
              event.preventDefault()
              if (操作 === 'close') {
                setDismissed(true)
              } else if (選んでいる番号 === null) {
                // **どれも選ばれていないところから動かしたら、先頭が選ばれる**
                // （設計§20-5）。ここから先の Enter は確定してよい——
                // **人が明示的に選んだ**ので、選んでから送る道を塞ぐ理由が無い
                矢印で選んだ.current = true
                setSelected(0)
              } else {
                // 端で止める。**巡回させない**——長い一覧で端まで送ったつもりが
                // 反対の端へ飛ぶと、目で追っていた行を見失う。
                // **数えるのは「いま選ばれている番号」**——厳密な一致では `selected`
                // が `null` のまま先頭を指しているので、生の値で数えると1つずれる
                const 幅 = Math.min(候補.length, MAX_VISIBLE)
                矢印で選んだ.current = true
                setSelected(
                  操作 === 'up'
                    ? Math.max(0, Math.min(選んでいる番号, 幅 - 1) - 1)
                    : Math.min(幅 - 1, 選んでいる番号 + 1),
                )
              }
              return
            }
            // 送った直後の取り消し。**焦点を移さずに端末へ `↑` を回す**（取り消し 設計§3）。
            // これが無いと、ターミナルを一度クリックしてからでないと取り消せない——
            // 文を書いている時点で焦点はこの入力欄に在るので、毎回その手間が挟まる。
            //
            // **常時は回さない。** 回すと、複数行を書いているときに行を上へ移動できなくなる。
            // 回すのは次が揃ったときだけ：
            //   - **控えが生きている**……戻す中身が無いなら、取り消しても何も戻らない
            //   - **入力欄が空**……打ち直しを始めているなら、そちらのほうが新しい
            // 2つ目は断りによる復元と同じ判断で、**新しい規則は増やしていない**。
            //
            // **変換中は触らない。** IME の候補を上下で選んでいる最中に奪うと、
            // 変換そのものができなくなる。**修飾キー付きも通す**——素の `↑` だけを見る。
            if (
              event.key === 'ArrowUp' &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.metaKey &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              上で戻せるか() &&
              !isUploading(cardId) &&
              text === '' &&
              attachments.length === 0
            ) {
              event.preventDefault()
              // **送信の取り消し（`cancel_input`）を、端末の `↑` より先に出す。**
              // 描画はこの操作の後なので、端末へ回すのは遅れない
              控えを戻す('↑')
              // 端末の受け口が無いカードでは、`sendTerminalKey` が黙って捨てる。
              // **こちらで受け口の有無を見ない**——判定を2箇所に持つと必ず食い違う
              sendTerminalKey(cardId, 'up')
              return
            }
            const 巡る向き = historyDirectionOf(押し分けの材料)
            if (巡る向き !== null) {
              const field = event.currentTarget
              const 一歩 = stepHistory(
                履歴の巡り.current,
                巡る向き,
                {
                  text,
                  attachments: attachments.length,
                  selectionStart: field.selectionStart,
                  selectionEnd: field.selectionEnd,
                  loadEntries: () =>
                    historyEntriesOf([...humanPromptTexts(cardId), ...受け取り済みの文()]),
                },
              )
              if (一歩 !== null) {
                event.preventDefault()
                履歴の巡り.current = 一歩.state
                setText(一歩.text)
                置き直す位置.current = 一歩.caret
                setDismissed(true)
                at.dismiss(一歩.text)
                return
              }
            }
            if (isPlainEscape(押し分けの材料) && Escで戻せるか()) {
              event.preventDefault()
              控えを戻す('Esc')
              sendTerminalKey(cardId, 'esc')
              return
            }
            // 送信でないキーは何もせず通す。素の Enter は textarea の既定が改行にする
            // （`<form>` の中でも textarea の Enter は submit を起こさない）
            if (
              !isComposerSubmit({
                key: event.key,
                ctrlKey: event.ctrlKey,
                altKey: event.altKey,
                metaKey: event.metaKey,
                isComposing: event.nativeEvent.isComposing,
              })
            ) {
              return
            }
            event.preventDefault()
            void submit()
          }}
          className="composer-inline-text min-h-7 max-h-[min(40dvh,19.25rem)] flex-1 resize-none overflow-y-auto rounded-none border-0 bg-transparent px-1.5 py-1 leading-5 shadow-none focus-visible:ring-0 disabled:bg-transparent dark:bg-transparent dark:disabled:bg-transparent"
        />
        {/*
          **入力欄まわりで唯一塗るもの**（`DESIGN.md` §15.1「主要操作は1つだけ塗る」・
          細かい修正 設計§6-1）。枠は外したが、ここだけは Primary Accent で塗る——
          枠を全部外したうえで塗りも無くすと、**送信がどれか分からなくなる**。

          色は `DESIGN.md` §11.2 の Primary Accent。**新しい色は増やしていない**
          （`index.css` の `--accent-face` / `--accent-edge` と同じ値を、
          `color-mix` を通さずそのまま塗っているだけ）。

          **文字を絵に替えたので、言葉は `aria-label` と `data-tip` に残す。**
        */}
        <Button
          type="submit"
          variant="ghost"
          size="icon-sm"
          data-testid="composer-send"
          aria-label={sending ? '送信中' : '送信'}
          data-tip={sending ? '送信中' : '送信'}
          data-tip-keys={sending ? undefined : 'Ctrl+Enter'}
          disabled={ended || sending}
          className="rounded-full bg-[#3dd9e6] text-neutral-900 hover:bg-[#3dd9e6]/85 disabled:opacity-50"
        >
          <SendGlyph className="size-4" />
        </Button>
        {(drag.held !== null || [...text].some(isInlineMark)) && (
          <InlineImageLayer
            ref={layerRef}
            inputRef={inputRef}
            boxRef={boxRef}
            text={text}
            images={attachments}
            selection={選択}
            liftedMark={drag.held?.dragging ? (drag.held.one.mark ?? null) : null}
            onGrab={(event, one) => {
              if (掴める) drag.start(event, one)
            }}
            onOpen={拡大する}
            onContextMenu={drag.onContextMenu}
          />
        )}
      </div>
      {drag.overlay}

      {拡大中 !== null && (
        <ImagePreview
          name={拡大中.name}
          src={拡大中.preview}
          testId="composer-preview"
          onClose={() => set拡大中(null)}
        />
      )}
    </form>
  )
}
