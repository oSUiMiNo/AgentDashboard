/**
 * ブロックエディタ（メモ設計§9-2・方針の分かれ道2）。
 *
 * **ここが BlockNote を載せる唯一の場所である。** 読むだけの吹き出しは
 * `react-markdown` で描く（`lib/memoBody.ts`）——溜まったメモの数だけ ProseMirror を
 * 立てると重いので、**立つのは「いま書いているもの」と「いま直しているもの」だけ**に
 * 抑えてある。
 *
 * # キーの割り当て
 *
 * | キー | 何が起きるか |
 * |---|---|
 * | Enter | **ブロックを割る**（エディタの既定） |
 * | Shift+Enter | 改行 |
 * | **Ctrl+Enter** | **確定**（[`isComposerSubmit`]） |
 *
 * **この2つは衝突しない**（設計§9-2）——奪われるのは素の Enter だけで、確定のキーは
 * 入力欄・ターミナルと同じ Ctrl+Enter のままである。
 *
 * **`isComposerSubmit` の型には手を入れていない**（設計§9-1）。判断材料を増やすと
 * 「Shift の扱いを間違える余地そのものが無い」という性質が壊れるので、**そのまま
 * import して使う**。
 *
 * # 画像（設計§10）
 *
 * **貼る道はエディタが持っている。** 落とす・貼り付ける・選ぶのどれでも
 * `uploadFile` が呼ばれるので、**こちらが3経路を書き分ける必要は無い**
 * （`Composer` が3経路を1つの入口へ寄せているのと、結果は同じ形になる）。
 *
 * **ふるいは `pickImages` を通す。** 種別と大きさの線を入力欄と揃えるためで、
 * ここで独自に判定すると **svg が片方だけ通る**ような食い違いが生まれる。
 *
 * **貼った直後の幅もここで決める**（`lib/memoImage.ts` の [`貼るときの幅`]）。
 * 3経路が1箇所へ寄っているので、**幅を載せるのも1箇所で済む。**
 *
 * **保存先を渡されなければ、画像は貼れない。** 全体メモにはカードが無く、
 * **どの PC のディスクへ置くかが決まらない**（設計§10-1 の【未解決】）。
 * 決まっていないものを黙って既定の PC へ置くと、**別の機械から読めない画像**が
 * 残る。だから**渡されるまで口を開けない**。
 */

import { BlockNoteView } from '@blocknote/shadcn'
import { useCreateBlockNote } from '@blocknote/react'
import { useCallback, useLayoutEffect, useRef } from 'react'

import { メモの見た目を借りる } from './blockNoteStyles'
import { isComposerSubmit } from '@/lib/keys'
import type { MemoBody } from '@/lib/memoBody'
import { 貼るときのブロック } from '@/lib/memoImage'
import { useKeptEffect } from '@/lib/pjtTabScope'

/**
 * 貼った絵が**入る場所**の横幅（px）。測れなければ `undefined`。
 *
 * **掴み手が上限に使っているのと同じ場所を測る**（`@blocknote/core` の実測——
 * `t.domElement?.firstElementChild?.clientWidth`）。`domElement` は文字を打つ面
 * そのもので**左右に余白を持っている**ので、そちらを測ると余白のぶんだけ広い数字に
 * なる。**貼った幅と、掴んで作れる最大の幅が、同じものさしで測られる。**
 *
 * **決める側はここに置かない**（`lib/memoImage.ts` の [`貼るときの幅`]）。jsdom は
 * CSS を1バイトも当てないので、測る側と混ぜると**何も確かめないまま緑になる。**
 */
function 入る幅を測る(面: HTMLElement | undefined): number | undefined {
  const 内側 = 面?.firstElementChild
  if (内側 === null || 内側 === undefined) {
    return undefined
  }
  return 内側.clientWidth > 0 ? 内側.clientWidth : undefined
}

interface Props {
  /** 初期の中身。**空なら新規、入っていれば編集。** */
  initial: MemoBody
  /** Ctrl+Enter で確定したとき。**中身を作って渡す。** */
  onSubmit: (body: MemoBody) => void
  /** 打つたび。書きかけを覚えるために使う（渡さなくてよい）。 */
  onChange?: (markdown: string, body: MemoBody) => void
  /** 読み上げ用。全体メモとセッションメモで**文言を分ける**（設計§6-4）。 */
  label: string
  /**
   * 画像を置く道。**渡さなければ画像を貼れない**（上の doc）。
   *
   * 返すのは**画面から読める URL** で、そのまま本文の Markdown へ入る。
   */
  onUploadImage?: (file: File) => Promise<string>
  /**
   * 画像を抱えているかが変わったとき（設計§8-2）。
   *
   * **抱えている間は版切替の門に札を上げる**——上げないと、版が切り替わった
   * ときにタブが自分で読み直して**運んでいる最中の画像が黙って消える**。
   */
  on抱える?: (抱えている: boolean) => void
  'data-testid'?: string
}

export function MemoEditor({
  initial,
  onSubmit,
  onChange,
  label,
  onUploadImage,
  on抱える,
  'data-testid': testId,
}: Props) {
  /** 最新の運び手を持つ。**エディタは作り直さない**ので参照で渡す */
  const uploadRef = useRef(onUploadImage)
  uploadRef.current = onUploadImage
  const 抱えるRef = useRef(on抱える)
  抱えるRef.current = on抱える

  /** 運んでいる最中の枚数。**0 でなければ抱えている** */
  const 運び中 = useRef(0)

  const editor = useCreateBlockNote({
    initialContent: initial.blocks.length > 0 ? (initial.blocks as never) : undefined,
    /*
      **渡されたときだけ口を開ける。** `undefined` にすると、エディタは画像の
      ブロックを作らせない——「貼れないこと」が押す前に分かる形になる。

      **運んでいる間は札を上げる**（設計§8-2）。10 MiB を運ぶ最中に版が切り替わると、
      読み直しで**運んでいる最中のものが消える**。
    */
    uploadFile:
      onUploadImage === undefined
        ? undefined
        : async (file: File) => {
            運び中.current += 1
            抱えるRef.current?.(true)
            try {
              /*
                **落とした瞬間の幅で決める**（`lib/memoImage.ts` の [`貼るときの幅`]）。
                運び終えてから測ると、10 MiB を運んでいる間に面の幅を変えられた場合に
                **貼った覚えのない幅**が入る。
              */
              const 入る幅 = 入る幅を測る(editor.domElement)
              const url = await uploadRef.current!(file)
              return await 貼るときのブロック(file, url, 入る幅)
            } finally {
              運び中.current -= 1
              if (運び中.current === 0) {
                抱えるRef.current?.(false)
              }
            }
          },
  })

  /*
    **見た目は、開いている間だけ借りる**（`blockNoteStyles.ts` に理由を書いてある）。
    `useLayoutEffect` は最初の描画の前に走るので、素の HTML が一瞬見えることはない。
  */
  useLayoutEffect(() => メモの見た目を借りる(), [])

  // 裏の PJT タブから戻ると BlockNote は編集面を作り直し、戻された焦点が置く先頭の
  // キャレットを取り込む。焦点が来た瞬間に、覚えている位置を書き戻す
  const 一度隠れた = useRef(false)
  useLayoutEffect(() => {
    const view = editor.prosemirrorView
    if (一度隠れた.current && view) {
      const 戻す = () => view.focus()
      view.dom.addEventListener('focus', 戻す, { once: true })
      // 焦点は同じ確定の中で戻される。後から押した位置は書き換えない
      queueMicrotask(() => view.dom.removeEventListener('focus', 戻す))
    }
    return () => {
      一度隠れた.current = true
    }
  }, [editor])

  /** 開いた時点の中身。**戻すのは1度だけ**なので参照で持つ（毎回の再描画で走らせない） */
  const initialRef = useRef(initial)

  /** 最新の確定先を持つ。**エディタは作り直さない**ので、参照で渡す */
  const submitRef = useRef(onSubmit)
  submitRef.current = onSubmit
  const changeRef = useRef(onChange)
  changeRef.current = onChange

  /** いまの中身を [`MemoBody`] にする。**確定と書きかけで同じ道を通す。** */
  const 読み取る = useCallback((): MemoBody => {
    return {
      blocks: editor.document as unknown[],
      markdown: editor.blocksToMarkdownLossy(editor.document),
    }
  }, [editor])

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      // **入力欄と同じ述語を使う。** ここで独自に判定すると、同じ Ctrl+Enter が
      // 画面によって違う意味になる。**組み立て方も `Composer` と同じ**——
      // `isComposing` は React の合成イベントではなく生のイベントが持っている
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
      // エディタが素の Enter を持っていくのは既定のまま。**確定だけを横取りする**
      event.preventDefault()
      event.stopPropagation()
      submitRef.current(読み取る())
    },
    [読み取る],
  )

  /*
    **書きかけを戻す**（設計§8-1）。

    表が持っているのは**マークダウンの文字列だけ**なので、ブロックへ戻す一手が要る。
    **`tryParseMarkdownToBlocks` は同期である**——`blocksToMarkdownLossy` と同じで、
    名前から非同期に見えるが待たなくてよい（【実測 0.1.137 時点】型が `Block[]` を
    返しており `then` が無い）。**待つ形で書くと `tsc` が落ちる。**
  */
  // **1回だけ**。裏のタブから戻るたびに走ると、打ち足した字が開いた時点の中身へ戻る
  useKeptEffect(() => {
    const 戻す字 = initialRef.current.markdown
    if (initialRef.current.blocks.length > 0 || 戻す字.trim() === '') {
      return
    }
    const blocks = editor.tryParseMarkdownToBlocks(戻す字)
    if (blocks.length === 0) {
      return
    }
    // **ここは検証しない。** `blocks` は `tryParseMarkdownToBlocks` が作ったもので、
    // **エディタ自身の出力**である。記録から来た `unknown` を渡す93行とは出所が違う
    // ——あちらは `readMemoBody` が要素まで検証している（レビュー対応8）
    editor.replaceBlocks(editor.document, blocks as never)
  }, [editor])

  // 打つたびに書きかけを覚える。**確定していない字を失わない**（設計§8-1）。
  // 裏でも画像の運び終わりで中身が変わるので、購読は畳まない
  useKeptEffect(() => {
    if (changeRef.current === undefined) {
      return
    }
    return editor.onChange(() => {
      const 中身 = 読み取る()
      changeRef.current?.(中身.markdown, 中身)
    })
  }, [editor, 読み取る])

  return (
    <div
      data-testid={testId}
      // **打ったキーがここから外へ漏れないこと**が、この機能の安全性そのものである
      // （要件「気をつけること1」）。ターミナルへ飛ぶと勝手に作業が始まる
      onKeyDown={onKeyDown}
      role="group"
      aria-label={label}
    >
      <BlockNoteView editor={editor} />
    </div>
  )
}
