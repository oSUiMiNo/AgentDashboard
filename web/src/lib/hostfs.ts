/**
 * 利用者の PC のフォルダを引く（イシューグループ_2026_0805_0514 設計§8・§10）。
 *
 * # なぜ REST なのか
 *
 * WebSocket は「起きたことを配る線」で、これは「聞いて答える線」である。性質の違う
 * ものを1本に混ぜると、片方の遅れがもう片方を引きずる（設計§10）。
 *
 * # 断られた理由をそのまま持ち上げる
 *
 * サーバは状態コードを言い分けている（権限・不在・版が古い・応じない）。ここで
 * まとめて「読めません」にすると、**利用者が直せるものまで直せなくなる**（§17）。
 * 本文がそのまま画面に出る文になっているので、素通しする。
 */

import { formatBytes } from '@/lib/format'
import { 上限を読み直す } from '@/lib/imageUploadLimit'
import { type 送り先, 送れなかった文, 送れなかったことを残す } from '@/lib/uploadTrouble'

/** 一覧の1行。Rust 側の `protocol::fs::DirEntry` と同じ綴り。 */
export interface DirEntry {
  name: string
  kind: 'dir' | 'file' | 'symlink'
  /** `.git` を持つフォルダ。**深い階層で目的地を1階層ぶん先に教える**（設計§8） */
  is_project: boolean
  /**
   * この行の中にフォルダやファイルを**作れるか／名前を変えられるか**。
   *
   * **決めるのはサーバ**（`FileContent.writable` と同じ理由——判定が2か所にあると
   * 食い違う）。付いていないときは `false`（出さない）に倒れる。古い PC は付けずに
   * 送ってくるので、**省略は偽として扱う**。
   */
  writable?: boolean
}

/** フォルダ1つの中身。 */
export interface DirListing {
  /** 着いた先の絶対パス。**省略して問うたときはここでホームが分かる**（設計§26-2） */
  path: string
  entries: DirEntry[]
  /** 上限で打ち切ったか。**隠さない**（設計§8） */
  truncated: boolean
  /**
   * このフォルダの中に作れるか（パンくずの根のメニュー用）。
   *
   * 根そのものは行を持たないので、**行ではなく一覧の側に付ける**。付いていなければ
   * `false`。
   */
  writable?: boolean
}

/** 作った／名前を変えたあとの1件。Rust 側の `protocol::fs::EntryRef` と同じ綴り。 */
export interface EntryRef {
  path: string
  kind: 'dir' | 'file' | 'symlink'
}

/**
 * 2つの一覧が同じ中身か。
 *
 * **引き直しで、変わっていないものを差し替えないため**（`サイドバーの一覧を、
 * リロードせずに新しくする` 要件1）。行の同一性は `key={entry.name}` が保って
 * いるので DOM は作り直されないが、**10秒おきに全行を描き直す理由も無い。**
 *
 * **並び順まで見る。** 名前の集合が同じでも順が入れ替われば、**押そうとした的が
 * 逃げる**——それを見逃さないために、集合ではなく列として比べる。
 */
export function sameListing(
  a: DirListing | null,
  b: DirListing,
): boolean {
  if (a === null) {
    return false
  }
  if (a.path !== b.path || a.truncated !== b.truncated) {
    return false
  }
  // **「書けるか」も比べる。** 比べないと、根や能力が変わったときに
  // メニューが出ないまま10秒後の引き直しまで待つことになる（省略は偽として扱う）
  if ((a.writable ?? false) !== (b.writable ?? false)) {
    return false
  }
  if (a.entries.length !== b.entries.length) {
    return false
  }
  return a.entries.every((each, i) => {
    const 相手 = b.entries[i]
    return (
      each.name === 相手.name &&
      each.kind === 相手.kind &&
      each.is_project === 相手.is_project &&
      (each.writable ?? false) === (相手.writable ?? false)
    )
  })
}

/**
 * ファイル1つの中身。Rust 側の `protocol::fs::FileContent` と同じ綴り。
 *
 * 読めるのは**テキストだけ**で、**設定の上限**を超えたものは中身ごと断られる（413。
 * `ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§2-3）。
 *
 * `truncated` は、**一括で読む線**（サーバの `whole_text_bytes`。いまは 3 MiB）を超え、
 * 設定の上限以下だったことを意味する。そのとき `text` は**先頭の窓**（`window_bytes`
 * まで、文字の境目で切ったもの）で、続きは [`readFileRange`] で取る。
 *
 * **全文として解釈する呼び手は [`readWholeFile`] を使う。** 先頭の窓を全文と取り違えると、
 * 壊れた JSON を読めたと扱うか、途中までの中身で判定してしまう（設計§10-1）。
 */
export interface FileContent {
  path: string
  text: string
  /** 一括で読む線を超え、`text` が先頭の窓だけか。**隠さない**（設計§2-3・§10） */
  truncated: boolean
  /** 元のファイルの大きさ */
  bytes: number
  /**
   * 読んだ時点の印（`ファイルビュアにエディタ機能を追加` 設計§8-3）。
   *
   * **中身を解釈しない不透明な文字列である。** 作るのも比べるのも PC 側だけで、
   * こちらは受け取って、保存するときに**そのまま返すだけ**。読もうとしないこと——
   * 読むと、次に形を変えたときに画面側も直すことになる。
   *
   * 古い PC は付けずに送ってくるので、**空でありうる**。空のまま保存しようとすると
   * サーバが断る（省けば上書きできる道を残さないため）。
   */
  stamp?: string
  /**
   * このファイルを**書き戻せるか**（`ファイルビュアにエディタ機能を追加` 設計§8）。
   *
   * **決めるのはサーバである。** 効いている根は「設定の `writable_roots` ＋ その口座と
   * PC で引けるプロジェクト全部」で、**後者は記録を引かないと分からない**。だから画面が
   * 自分で判定することはできないし、してはいけない——**判定する場所が2つあると食い違う。**
   *
   * 付いていないときは **`false`（書けない）に倒れる。** 書けない相手に打てる姿を
   * 見せるより、書けるのに読むだけの姿を見せるほうが害が小さい。
   */
  writable?: boolean
}

/**
 * 窓1つ（位置を指定して読んだテキストの一部。設計§2-3・§10-1）。
 * Rust の `protocol::fs::FileChunk` と同じ綴り。
 */
export interface FileChunk {
  path: string
  /** 実際に読んだ先頭（UTF-8 の文字の境目。行頭へ寄せたならその位置） */
  start: number
  /** 実際に読んだ終わり（排他。文字の境目）。次の窓はここから頼めば、継ぎ目に欠けも重なりも無い */
  end: number
  /** ファイル全体の大きさ（読んだ時点） */
  bytes: number
  text: string
  /** 読んだ時点の印（`FileContent.stamp` と同じ作り。不透明。比べるだけ） */
  stamp: string
  /** 行頭へ寄せられたか */
  at_line_start: boolean
}

/** 引けなかったときに投げるもの。`message` はそのまま画面へ出す。 */
export class HostFsError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'HostFsError'
    this.status = status
  }
}

/**
 * フォルダの中身を引く。
 *
 * `path` を省略すると**その PC のホーム**へ着く（設計§26-2）。ホームを知っているのは
 * PC 側だけなので、画面が `~` を組み立てて送ることはできない。
 */
export async function listDir(
  host: string,
  path?: string,
  signal?: AbortSignal,
): Promise<DirListing> {
  const query = path === undefined ? '' : `?path=${encodeURIComponent(path)}`
  const response = await fetch(
    `/api/hosts/${encodeURIComponent(host)}/dir${query}`,
    { signal },
  )
  if (!response.ok) {
    throw new HostFsError(response.status, await reason(response))
  }
  return (await response.json()) as DirListing
}

/** 名前で探したフォルダの1件。Rust 側の `protocol::fs::FolderHit` と同じ綴り。 */
export interface FolderHit {
  path: string
  /** `.git` を持つフォルダ */
  is_project: boolean
}

/** フォルダを名前で探した答え。Rust 側の `protocol::fs::FolderSearchResult` と同じ綴り。 */
export interface FolderSearchResult {
  hits: FolderHit[]
  /** 見る数か時間の上限で探索を打ち切ったか */
  truncated: boolean
}

/**
 * その PC のホームの下のフォルダを、名前で探す。
 *
 * 一覧（[`listDir`]）と違い、**開いている場所に関係なく PC 全体**を探す。古い PC は
 * サーバが 409 で断る。呼ぶ側は、断られても落とさず手元の材料だけで続けること。
 */
export async function findFolders(
  host: string,
  query: string,
  signal?: AbortSignal,
): Promise<FolderSearchResult> {
  const response = await fetch(
    `/api/hosts/${encodeURIComponent(host)}/dir/search?q=${encodeURIComponent(query)}`,
    { signal },
  )
  if (!response.ok) {
    throw new HostFsError(response.status, await reason(response))
  }
  const body = (await response.json()) as Partial<FolderSearchResult> | null
  if (body === null || !Array.isArray(body.hits)) {
    throw new HostFsError(0, 'フォルダ探しの答えを読めませんでした')
  }
  return { hits: body.hits, truncated: body.truncated === true }
}

/**
 * ファイルの中身を引く（設計§9・§10）。
 *
 * 一覧と違い `path` は省略できない。**どこから読むかは呼ぶ側にしか分からない**ので、
 * 省いた形にサーバ側の既定を持たせると「押した相手と読まれた相手がずれる」余地ができる。
 */
export async function readFile(
  host: string,
  path: string,
): Promise<FileContent> {
  const response = await fetch(
    `/api/hosts/${encodeURIComponent(host)}/file?path=${encodeURIComponent(path)}`,
  )
  if (!response.ok) {
    throw new HostFsError(response.status, await reason(response))
  }
  return (await response.json()) as FileContent
}

/**
 * 全文が要る呼び手のための口（設計§10-1）。JSON・設定・コマンドの定義のように、
 * **中身を全文として解釈する**ものはこれを使う。
 *
 * 先頭の窓しか返らなかった（`truncated`）ら、読めなかったものとして 413 で投げる。
 * 先頭の窓を全文と取り違えると、壊れた JSON を読めたと扱うか、途中までの中身で
 * 判定してしまう。**途中までを見せたい呼び手（`slashCommandFile.ts`）は
 * [`readFile`] のまま使う。**
 */
export async function readWholeFile(
  host: string,
  path: string,
): Promise<FileContent> {
  const content = await readFile(host, path)
  if (content.truncated) {
    throw new HostFsError(
      413,
      `大きすぎて全体を読めません（${formatBytes(content.bytes)}）`,
    )
  }
  return content
}

/**
 * 位置を指定して、窓1つを読む（設計§5・§10-1）。
 *
 * **長さはサーバが切り詰める**（1回最大 1 MiB）。`length` を省くとサーバの窓の
 * 大きさになる。`offset` がファイルの末尾以上なら**空の窓**が返る（断られない）。
 * `alignLine` を立てると、先頭を次の行頭へ寄せて返す（位置へ飛んだとき、行の途中から
 * 見せないため）。途中の窓が NUL や壊れた UTF-8 なら 415、設定の上限を超えていれば
 * 413 で断られる。
 */
export async function readFileRange(
  host: string,
  path: string,
  {
    offset,
    length,
    alignLine = false,
  }: { offset: number; length?: number; alignLine?: boolean },
): Promise<FileChunk> {
  let url = `/api/hosts/${encodeURIComponent(host)}/file?path=${encodeURIComponent(path)}&as=range&offset=${offset}`
  if (length !== undefined) {
    url += `&length=${length}`
  }
  if (alignLine) {
    url += '&align=line'
  }
  const response = await fetch(url)
  if (!response.ok) {
    throw new HostFsError(response.status, await reason(response))
  }
  return (await response.json()) as FileChunk
}

/**
 * 生で返す口の URL（`ファイル閲覧で画像とHTMLも表示する` 設計§5-1）。
 *
 * **`<img>` と `<iframe>` の宛先はこれ1本。** 画面で文字列を継ぎ足すと、符号化の
 * 仕方が2通りになる（`childOf` を1箇所に置いてあるのと同じ理由）。
 *
 * HTML と SVG は**この URL のまま `<iframe src>` に渡す**——手元に本文があっても
 * `srcdoc` へは渡さない。応答に付く CSP がこの箱の唯一の鍵で、`srcdoc` には付かない
 * （設計§14 の1）。
 */
export function rawUrl(host: string, path: string): string {
  return `/api/hosts/${encodeURIComponent(host)}/file?path=${encodeURIComponent(path)}&as=raw`
}

/**
 * プレビュー（隔離した箱）の宛先。**`as=raw` と同じ中身に、探す係が足してある。**
 *
 * # なぜ「ブラウザで開く」と分けるのか
 *
 * 箱は `allow-same-origin` を持たないので、**親の画面からは中の文書に1バイトも
 * 触れない**——探すには**中に係を置いて指示だけを渡す**しかない（サーバ側の
 * `FINDER_JS`）。その係は、**プレビューのときだけ**足す。
 *
 * **「ブラウザで開く」（[`rawUrl`]）には1バイトも足さない。** あちらは利用者が
 * ファイルそのものを見に行く道なので、こちらの都合で中身を変えない。
 *
 * # 版の印（`stamp`）を宛先に混ぜる
 *
 * `<iframe>` は `src` が同じ文字列のままだと読み込み直さない。外で書き換わって
 * 読み直しても、**宛先が変わらなければ箱は古い文書のまま**（利用者の報告・2026-12-19）。
 * 印が変わったら宛先も変わるようにして、箱ごと取り直させる。
 */
export function previewUrl(host: string, path: string, stamp?: string): string {
  const base = `/api/hosts/${encodeURIComponent(host)}/file?path=${encodeURIComponent(path)}&as=preview`
  return stamp ? `${base}&v=${encodeURIComponent(stamp)}` : base
}

/**
 * 画像を取ってくる（設計§7-2）。
 *
 * **`<img src>` に直に URL を渡さない。** `<img>` の失敗は理由を運べないので、
 * 断られたのか壊れているのかを画面が言えなくなる。ここで状態を見て、
 * **断り文はそのまま持ち上げる**。
 *
 * 返すのは `blob:` の URL と取得した `Blob`。**使い終わった URL は呼ぶ側が捨てる**
 * （`URL.revokeObjectURL`）——忘れると、開くたびにブラウザの中で溜まる。
 */
export async function readBlob(
  host: string,
  path: string,
): Promise<{ url: string; bytes: number; mediaType: string; blob?: Blob }> {
  const response = await fetch(rawUrl(host, path))
  if (!response.ok) {
    // **フォルダの話にしない。** ここを既定のままにすると、履歴の画像が本文なしで
    // 失敗したときに「フォルダを読めませんでした」と出る（画像の行の上で）
    throw new HostFsError(
      response.status,
      await reason(response, '画像を読めませんでした'),
    )
  }
  const blob = await response.blob()
  return {
    url: URL.createObjectURL(blob),
    bytes: blob.size,
    mediaType: response.headers.get('content-type') ?? blob.type,
    blob,
  }
}

/**
 * 置いた添付。Rust 側の `protocol::fs::WrittenBlob` と同じ綴り。
 *
 * **中身は返らない。** 要るのは置いた場所だけで、画像そのものは履歴のときに
 * 生ファイルの口で取り返す（画像添付 設計§10-3）。
 */
export interface WrittenBlob {
  /** 置いた絶対パス。**本文へ混ぜて claude へ渡す**のはこれ */
  path: string
  media_type: string
  bytes: number
}

/**
 * ファイル1つを**書き戻す**（`ファイルビュアにエディタ機能を追加` 設計§2-2）。
 *
 * # 印はそのまま返すだけ
 *
 * `readFile` で受け取った `stamp` を、中身を読まずにそのまま渡す。読んでから保存する
 * までに他所で書き換えられていれば、**サーバが 409 で断る**（設計§8-3）。
 *
 * # 断り文はそのまま持ち上げる
 *
 * 403（許可された場所の外・権限が無い）・409（他所で変わっていた）・413（大きすぎ）を
 * サーバが言い分けている。ここでまとめて「保存できません」にすると、**利用者が直せる
 * もの（設定へ場所を足す・読み直す）まで直せなくなる。**
 */
export async function writeFile(
  host: string,
  path: string,
  text: string,
  stamp: string,
): Promise<WrittenFile> {
  let response: Response
  try {
    response = await fetch(
      `/api/hosts/${encodeURIComponent(host)}/file?path=${encodeURIComponent(path)}&stamp=${encodeURIComponent(stamp)}`,
      {
        method: 'PUT',
        // **本文はファイルの中身そのもの**（設計§2-1）。だから印は問い合わせ引数で渡す
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: text,
      },
    )
  } catch (err) {
    // **応答が1つも返らなかった。** `uploadAttachment` と同じ形で、状態コード 0 として扱う。
    // 英語の原文（`Failed to fetch`）は画面に出さずブラウザのログへ残す。保存できたかどうかは
    // 分からないので、そのことを言い、読み直して確かめるよう案内する
    送れなかったことを残す({
      where: 'file_write',
      status: 0,
      bytes: new Blob([text]).size,
      mediaType: 'text/plain',
      raw: err instanceof Error ? err.message : String(err),
    })
    throw new HostFsError(
      0,
      'サーバとの通信が途中で切れたため、保存できたかどうか分かりません。ファイルを読み直して確かめてから、もう一度保存してください',
    )
  }
  if (!response.ok) {
    const 断り = await response.text().catch(() => '')
    throw new HostFsError(
      response.status,
      断り.trim() !== '' ? 断り : `保存できませんでした（サーバの答えの番号：${response.status}）。もう一度保存してください`,
    )
  }
  return (await response.json()) as WrittenFile
}

/** 書き戻した答え（`ファイルビュアにエディタ機能を追加` 設計§2）。 */
export interface WrittenFile {
  path: string
  bytes: number
  /** **書いたあとの**印。次の保存はこれを持っていく */
  stamp: string
}

/**
 * フォルダかファイルを1つ作る（`フォルダとファイルを追加できるようにしてほしい` 設計§8-1）。
 *
 * # 断り文はそのまま持ち上げる
 *
 * 400（名前の規則）・403（許可された場所の外）・404（親が無い）・409（既にある）・
 * 504（古い PC は作れない）をサーバが言い分けている。ここでまとめて「作れません」に
 * すると、**利用者が直せるもの（名前を変える・場所を足す）まで直せなくなる。**
 *
 * # 名前は1階層だけ
 *
 * `/` を入れた名前はサーバが断る（画面の検証に頼らない）。ここでは送るだけで、
 * 規則は `protocol::name` の1箇所が持つ。
 */
export async function createEntry(
  host: string,
  parent: string,
  name: string,
  kind: 'dir' | 'file',
): Promise<EntryRef> {
  let response: Response
  try {
    response = await fetch(
      `/api/hosts/${encodeURIComponent(host)}/entry?path=${encodeURIComponent(parent)}&name=${encodeURIComponent(name)}&kind=${kind}`,
      { method: 'POST' },
    )
  } catch {
    throw new HostFsError(
      0,
      'サーバとの通信が途中で切れたため、作れたかどうか分かりません。一覧を読み直して確かめてください',
    )
  }
  if (!response.ok) {
    throw new HostFsError(response.status, await reason(response, '作れませんでした'))
  }
  return (await response.json()) as EntryRef
}

/**
 * フォルダかファイルを消す（追記 2026-12-01）。
 *
 * **中身ごとは消さない。** フォルダは空のときだけ（サーバが 409 で断る）。
 */
export async function deleteEntry(host: string, path: string): Promise<EntryRef> {
  let response: Response
  try {
    response = await fetch(
      `/api/hosts/${encodeURIComponent(host)}/entry?path=${encodeURIComponent(path)}`,
      { method: 'DELETE' },
    )
  } catch {
    throw new HostFsError(
      0,
      'サーバとの通信が途中で切れたため、消せたかどうか分かりません。一覧を読み直して確かめてください',
    )
  }
  if (!response.ok) {
    throw new HostFsError(response.status, await reason(response, '消せませんでした'))
  }
  return (await response.json()) as EntryRef
}

/**
 * フォルダかファイルの名前を変える（設計§8-1）。
 *
 * 断りは [`createEntry`] と同じくサーバの文をそのまま出す。**既にある名前へは
 * 上書きせず断る**（409）。フォルダの名前を変えたときに開いているタブのパスを
 * 付け替えるのは、呼ぶ側（画面）の仕事。
 */
export async function renameEntry(
  host: string,
  path: string,
  name: string,
): Promise<EntryRef> {
  let response: Response
  try {
    response = await fetch(
      `/api/hosts/${encodeURIComponent(host)}/entry/rename?path=${encodeURIComponent(path)}&name=${encodeURIComponent(name)}`,
      { method: 'POST' },
    )
  } catch {
    throw new HostFsError(
      0,
      'サーバとの通信が途中で切れたため、変えられたかどうか分かりません。一覧を読み直して確かめてください',
    )
  }
  if (!response.ok) {
    throw new HostFsError(response.status, await reason(response, '名前を変えられませんでした'))
  }
  return (await response.json()) as EntryRef
}

/**
 * フォルダかファイルを**別のフォルダへ移す**
 * （`フォルダやファイルをドラッグで移動できるようにする` 設計§2）。
 *
 * **名前は変えない。** 同じ名前が移す先にあるときは、サーバが上書きせず 409 で断る。
 * 断りは [`renameEntry`] と同じく、サーバの文をそのまま出す。
 */
export async function moveEntry(host: string, path: string, to: string): Promise<EntryRef> {
  let response: Response
  try {
    response = await fetch(
      `/api/hosts/${encodeURIComponent(host)}/entry/move?path=${encodeURIComponent(path)}&to=${encodeURIComponent(to)}`,
      { method: 'POST' },
    )
  } catch {
    throw new HostFsError(
      0,
      'サーバとの通信が途中で切れたため、移せたかどうか分かりません。一覧を読み直して確かめてください',
    )
  }
  if (!response.ok) {
    throw new HostFsError(response.status, await reason(response, '移せませんでした'))
  }
  return (await response.json()) as EntryRef
}

/**
 * 画像を PC のディスクへ置く（画像添付 設計§3）。
 *
 * # なぜ送信を押してから運ぶのか
 *
 * 先に運んでおくと、外したときに**置いたものが残る**。要件は「送る前に見えて
 * 取り消せる」ことを求めているので、**押すまではブラウザの中にしか無い**形にする
 * （設計§2）。運ぶのは押したあと、本文を組み立てるより前。
 *
 * # 断り方
 *
 * 413 は本文の上限で断られた場合も含むので、画面の側で「大きすぎ・どこまで送れるか・次に
 * できること」の文にする。ほかの断りは、サーバが日本語で言い分けたもの（種別が違う・権限
 * など）ならそのまま出す。**英語（axum の部品の文・`Failed to fetch`）は画面に出さず**、
 * ブラウザのログ（`upload_failed`）へ残す。
 */
export async function uploadAttachment(
  host: string,
  cardId: string,
  /**
   * 送る中身。**`File` ではなく写しを受け取る**（`lib/attachments.ts` の `Attachment`）。
   *
   * `File` をそのまま渡すと、選んだあとに元が書き換わっていた場合に Chrome が
   * `net::ERR_UPLOAD_FILE_CHANGED` で弾き、**HTTP の応答が無いまま
   * `TypeError: Failed to fetch` になる**。
   */
  bytes: Blob,
  /** 送り先。入力欄の添付は既定の `'attachment'`、セッションメモの画像は `'memo'`（断り文の案内が変わる） */
  where: 送り先 = 'attachment',
): Promise<WrittenBlob> {
  let response: Response
  try {
    response = await fetch(
      `/api/hosts/${encodeURIComponent(host)}/attachments?card=${encodeURIComponent(cardId)}`,
      {
        method: 'POST',
        // **媒体型はヘッダで言う。** サーバは中身から推測しない（設計§3）
        headers: { 'Content-Type': bytes.type },
        body: bytes,
      },
    )
  } catch (err) {
    // **応答が1つも返らなかった。** `fetch` は理由を持たない `TypeError` しか投げず、
    // その `message` は `Failed to fetch` という英語の1行である。素通しすると、
    // 日本語の画面に読めない字が出るだけで、押した人には何もできない
    // （実際にスマホの画面へそのまま出た。2026-09-03）。原文はログへ残し、画面には
    // 通信が切れたことと次にできることを出す
    const raw = err instanceof Error ? err.message : String(err)
    送れなかったことを残す({
      where,
      status: 0,
      bytes: bytes.size,
      mediaType: bytes.type,
      raw,
      cardId,
    })
    throw new HostFsError(0, 送れなかった文(0, bytes.size, '', where))
  }
  if (!response.ok) {
    const raw = (await response.text().catch(() => '')).trim()
    送れなかったことを残す({
      where,
      status: response.status,
      bytes: bytes.size,
      mediaType: bytes.type,
      raw,
      cardId,
    })
    if (response.status === 413) {
      await 上限を読み直す()
    }
    throw new HostFsError(
      response.status,
      送れなかった文(response.status, bytes.size, raw, where),
    )
  }
  return (await response.json()) as WrittenBlob
}

/**
 * `root` から見た相対パス。**基準を組み立てる場所をここ1つに閉じる**（設計§15）。
 *
 * 基準が分からない相対パスは、貼られた側で解釈できない。だから画面には必ず
 * 「何からの相対パスか」を添えるが、**組み立て自体を各所で書くと区切りの扱いが割れる**
 * （`childOf` を1箇所に置いてあるのと同じ理由）。
 *
 * `root` の外を渡された場合は**絶対パスのまま返す**。相対にできないものを無理に
 * `../` で表すと、貼られた側が別の場所を指す。
 */
export function relativeOf(root: string, path: string): string {
  if (!isUnder(root, path)) {
    return path
  }
  return path === trimEnd(root) ? '.' : path.slice(prefixOf(root).length)
}

/**
 * `path` が `root` そのものか、その内側にあるか（設計§15）。
 *
 * **区切りまで見る。** 素の前方一致で書くと、`/dev/app` の内側の判定に
 * `/dev/app-old` や `/dev/app2` が通ってしまう。名前の頭が同じ兄弟フォルダは
 * 珍しくないので、**起点の外へ抜ける道**がそこに残る。
 *
 * 同じ規則が2通りあると、片方を直したときにもう片方が取り残される。
 * 内側かどうかを見るのは全部ここを通す。
 */
export function isUnder(root: string, path: string): boolean {
  return path === trimEnd(root) || path.startsWith(prefixOf(root))
}

/** 末尾の区切りを落とす。ルート（`/`）だけは落とさない。 */
function trimEnd(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

/** 内側を表す前置き。**ルートは `//` にしない**（そこだけ区切りが元から在る）。 */
function prefixOf(root: string): string {
  const base = trimEnd(root)
  return base.endsWith('/') ? base : `${base}/`
}

/**
 * 断りの本文。空なら状態コードから当たり障りのない文を作る。
 *
 * **既定の文を呼ぶ側から渡す。** 引く口と置く口では、本文が無いときに言うべきことが
 * 違う（「読めませんでした」と「置けませんでした」）。1つに決め打つと、
 * **押した操作と関係のない文**が画面に出る。
 */
async function reason(
  response: Response,
  fallback = 'フォルダを読めませんでした',
): Promise<string> {
  const text = (await response.text()).trim()
  if (text !== '') {
    return text
  }
  return response.status === 404 ? 'その場所は見つかりません' : fallback
}

/** 子のパス。**画面で文字列を継ぎ足さない**（区切りの重なりがここに閉じる）。 */
export function childOf(path: string, name: string): string {
  return path.endsWith('/') ? `${path}${name}` : `${path}/${name}`
}

/**
 * パンくずの各段（**根から順**）。
 *
 * 段ごとに「押したらそこへ移る」ためのパスを持たせる。ブラウザの「戻る」を階層の
 * 移動に使わないのは、意味が衝突するため（設計§13）。
 */
export function crumbsOf(path: string): { label: string; path: string }[] {
  const crumbs = [{ label: '/', path: '/' }]
  let walked = ''
  for (const part of path.split('/')) {
    if (part === '') {
      continue
    }
    walked = `${walked}/${part}`
    crumbs.push({ label: part, path: walked })
  }
  return crumbs
}
