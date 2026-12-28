/**
 * 入力欄に付けた画像を、運ぶ前にふるいにかける（画像添付 設計§8・§9）。
 *
 * # なぜ画面側でも断るのか
 *
 * サーバも同じ線で断る（415／413）ので、**ここは二重の検査である**。それでも置くのは、
 * **断るまでに画像を1枚まるごと運ばせない**ため。上限いっぱいの画像を投げてから「大きすぎます」と
 * 言われるのでは、待たされたぶんが丸ごと無駄になる。
 *
 * **緩める側には倒さない。** ここが通してサーバが断る形は「押せたのに置けない」で、
 * 逆（ここが断ってサーバなら通る）よりも読み解きにくい。表はサーバ側の
 * `protocol::fs` の対応表と**同じ顔ぶれ**に揃える。
 */

import { いまの画像の上限, 上限を読み直す } from '@/lib/imageUploadLimit'
import { freeInlineMark } from '@/lib/inlineMarkPool'
import { 大きすぎる画像の文, type 送り先 } from '@/lib/uploadTrouble'

/**
 * 設定が読めるまでの既定の上限（10 MiB）。**いま効いている上限は `いまの画像の上限()`**
 * （サーバの設定から読む）。
 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

/**
 * 受け取る媒体型。**`image/svg+xml` は入れない**（設計§17）。
 *
 * claude 側の貼り付け処理が svg を拾わないので、置いても添付にならない。
 * 「置けたのに届かない」が最も読み解きにくい形なので、入口で断る。
 */
export const ACCEPTED_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const

/** `<input type="file">` の `accept` に渡す文字列。 */
export const ACCEPT_ATTRIBUTE = ACCEPTED_MEDIA_TYPES.join(',')

/**
 * 画面の中だけで使う鍵を採る。
 *
 * # なぜ `crypto.randomUUID()` を使わないのか
 *
 * **安全なオリジンでないと存在しない。** スマホから `http://<LAN の IP>:8787` で開くと
 * `window.isSecureContext` が `false` になり、`crypto.randomUUID` は `undefined` になる
 * （実測。`navigator.clipboard` が無いのと同じ理由で、README「既知の制約」が書いている
 * 形そのもの）。呼ぶと例外になり、**画像を1枚拾った瞬間に添付の道が丸ごと死ぬ**——
 * 押しても貼っても何も起きない、という形で表に出た。
 *
 * **通し番号で足りる。** ここで要るのは「この画面の中で重ならないこと」だけで、
 * 別の端末や再読み込みをまたいで一意である必要は無い（React の鍵と、外すときの
 * 目印にしか使わない）。`Math.random()` も使わない——テストが揺れる（`roam.ts` と同じ判断）。
 */
let 通し番号 = 0
export function 鍵を採る(): string {
  通し番号 += 1
  return `a${通し番号}`
}

/**
 * 入力欄に付いた1枚。**送信を押すまでブラウザの外へ出ない**（設計§2）。
 *
 * # なぜ `File` を持たないのか
 *
 * **`File` は、その場で読めることを保証しない。** 中身はディスク（スマホなら
 * `content://` の一時ファイル）に在り、`File` はそこへの参照でしかない。選んだあとに
 * 元が書き換わる・消える・クリップボードが入れ替わると、**送ろうとした瞬間に読めなくなる**。
 *
 * Chrome はこれを `net::ERR_UPLOAD_FILE_CHANGED` として弾き、`fetch` は
 * **`TypeError: Failed to fetch`** を投げる——HTTP の応答が無いので、こちらには
 * 状態コードも理由も届かない。実際に利用者のスマホで出た（2026-09-03）。
 * 手元でも同じ形で再現できる（選んでから中身を書き換えて送ると必ず落ちる）。
 *
 * **だから付けた時点で写しを取り、送るのは写しにする。** 元がどうなろうと送れる。
 * 小窓の絵も写しから作るので、**絵が壊れることも無くなる**。
 *
 * 代金はメモリで、上限は1枚（設定の上限。既定 10 MiB・最大 100 MiB）×枚数。**先に運んでしまう
 * 案は採らない**——外したときや画面を移ったときに、置いたものが向こうに残る（設計§2）。
 *
 * # ただし、これは保証ではない
 *
 * **写しを取ろうとした時点で既に読めないことがある。** Android のクラウド由来・
 * 写真選択由来の `content://` では `arrayBuffer()` 自身が投げる（crbug 40123366 #89・#105。
 * Canva の実測で「エラー率は下がるが決してゼロにはならない」）。だから**読めなかったときに
 * 選び直しへ倒す道**が要る——`pickImages` が付けた時点で断るのはこのためである。
 *
 * 参照の寿命そのものを消す道は「付けた瞬間に運んでしまう」だが、設計§2 がそれを採らないと
 * 決めている。**写しで足りなくなったら、そこを見直すことになる。**
 */
export interface Attachment {
  /** 画面での付け外しに使う鍵。中身とは無関係 */
  id: string
  /** 画面に出す名前。**ディスク上の名前はサーバが採番する**ので、表示にしか使わない */
  name: string
  /** 媒体型。運ぶときのヘッダに載せる */
  mediaType: string
  /** **付けた時点で取った写し。** 送るのはこれ */
  bytes: Blob
  /** 小窓に出す絵。`URL.createObjectURL` の値なので、外すときに捨てる */
  preview: string
  mark?: string | null
}

/** ふるいの結果。**断ったものも返す**——黙って消えると、付けたつもりのまま送られる。 */
export interface Picked {
  accepted: Attachment[]
  /** 断った理由。画面にそのまま出す */
  rejected: string[]
}

/**
 * 落ちてきた／貼られた／選ばれたファイルを、添付にできるものだけへ絞る。
 *
 * **3つの経路で同じ形の添付ができる**ことが要件なので、判定はこの1つを通す
 * （設計§9）。経路ごとに書き分けると、片方だけ svg が通るような食い違いが生まれる。
 *
 * **非同期なのは、ここで中身を読んで写しを取るからである**（`Attachment` の説明）。
 *
 * **`送り先` は大きすぎたときの案内を決める**。既定は `memo`（ターミナルへの案内を出さない）で、
 * ターミナルに貼る道がある入力欄（`Composer`）だけが `attachment` を渡す。
 */
export async function pickImages(
  files: readonly File[],
  options: { 送り先?: 送り先 } = {},
): Promise<Picked> {
  const accepted: Attachment[] = []
  const rejected: string[] = []
  let 読み直した = false
  for (const file of files) {
    if (!(ACCEPTED_MEDIA_TYPES as readonly string[]).includes(file.type)) {
      // **何が駄目だったかを言う。** 「使えません」だけでは、撮り直せばよいのか
      // 諦めるべきなのかが分からない
      const 種別 = file.type === '' ? '種別が分かりません' : file.type
      rejected.push(`${file.name}（${種別}）は添付できません`)
      continue
    }
    // **大きさを見る前に読む。** 順序が逆だと、読む前に元が読めなくなる。
    //
    // `file.size` ／ `file.lastModified` ／ `file.slice()` は、**その場の中身で
    // 「この File はこれ」という控えを Chrome の中に焼き付ける**。Android の画像選択が
    // 返す `content://` は問い合わせのたびに違う更新時刻を答えることがあるので、
    // 焼き付けた控えと後から読んだ実物が食い違い、**読み出しごと失敗する**
    // （crbug 40123366。Canva の実測いわく「`size` にも `slice()` にも触れなければ毎回通る」）。
    // 読む口（`arrayBuffer()` ／ `stream()` ／ `FileReader`）は控えを焼き付けない。
    //
    // **代金は、大きすぎるものも一度は読むこと。** 種別で先に絞ってあるので画像だけだが、
    // 「運ぶ前に断る」というこの関数の狙いのうち、**運ばない**は守られ、**読まない**は
    // 諦めている。読めた写しの大きさで断るので、断りの文言は変わらない。
    let bytes: Blob
    try {
      bytes = new Blob([await file.arrayBuffer()], { type: file.type })
    } catch {
      // **リトライしない。** 同じ失敗を繰り返すだけなので、選び直しへ倒す
      rejected.push(
        `${file.name} を読めませんでした。もう一度選び直してください`,
      )
      continue
    }
    if (bytes.size > いまの画像の上限() && !読み直した) {
      読み直した = true
      await 上限を読み直す()
    }
    if (bytes.size > いまの画像の上限()) {
      rejected.push(
        大きすぎる画像の文(file.name, bytes.size, options.送り先 ?? 'memo'),
      )
      continue
    }
    accepted.push({
      id: 鍵を採る(),
      name: file.name,
      mediaType: file.type,
      bytes,
      // **写しから作る。** 元から作ると、元が消えたときに絵も壊れる
      preview: URL.createObjectURL(bytes),
    })
  }
  return { accepted, rejected }
}

/**
 * 小窓の絵を捨てる。**外すときと送り終えたときに必ず呼ぶ**。
 *
 * 忘れると、付け外しを繰り返すたびにブラウザの中で溜まる（`FileView` が
 * `URL.revokeObjectURL` を `useEffect` の後始末で呼んでいるのと同じ約束）。
 */
export function releasePreview(attachment: Attachment): void {
  URL.revokeObjectURL(attachment.preview)
  if (attachment.mark) freeInlineMark(attachment.mark)
}
