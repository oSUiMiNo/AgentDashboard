/**
 * 追加した PJT 枠のストア（イシューグループ_2026_0805_0514 設計§11・§13）。
 *
 * # なぜカードと分けるのか
 *
 * 枠は**めったに変わらない**（足す・消すの2回だけ）のに対し、カードの状態は毎秒何度も
 * 動く。同じストアに置くと、状態の更新のたびに一覧の箱まで作り直しの判定に入る。
 * [`@/stores/sessions`] が構造とカードを分けているのと同じ理由で、ここも分ける。
 *
 * # 真実はサーバにある
 *
 * 画面は `GET /api/projects` で全体を取り、以後は WebSocket の増減だけを見る。
 * 押した瞬間に手元へ足す（楽観更新）ことはしない——**書けてから配られる**（設計§11）
 * ので、待てば必ず届く。先に足すと、断られたときに消す処理が要る。
 */

import { useSyncExternalStore } from 'react'
import { kindOf } from '@/lib/path'
import type { ProjectKind, ProjectView } from '@/lib/protocol'
import { applyProjectGroups, fetchPjtGroups, queueLayout } from '@/stores/projectGroups'

/** 利用者が並べた順（`position`）のまま持つ（並べ替え設計§2-3）。 */
let projects: ProjectView[] = []
let settled = false
/** 線で届いた枠とグループの知らせの回数。取り直しの間に増えたら、読んだ中身は古い */
let newsCount = 0
/** いちばん後から始めた `loadProjects` の番号 */
let latestLoad = 0
/** 知らせが届き続けるときに、続けて読み直す回数 */
const RELOAD_LIMIT = 5
/** 続けて読み直しても知らせが届く時に、数え直すまでの間 */
const RELOAD_PAUSE_MS = 1000
/** 枠かグループが読めなかった時の、読み直しまでの間 */
const RETRY_DELAYS_MS = [500, 1000, 2000]
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) {
    listener()
  }
}

/** `GET /api/projects` の結果を取り込む（接続時・再接続時の作り直し）。 */
export function applyProjectSnapshot(list: ProjectView[]) {
  // 並びの正は `position`。同着は `id` で崩す——崩さないとサーバと並びが食い違う
  projects = [...list].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
  settled = true
  notify()
}

/**
 * 枠の一覧の取得が決着した印（届いた・読めなかった、のどちらでも立つ）。
 *
 * **ある枠が一覧に無いとき、「枠が無い」のか「まだ届いていない」のかを分けるために使う。**
 * 読み込み直した直後は一覧が空で、枠の種類（PJT かハーネスか）が分からない。ここが立つまで
 * 種類を既定の PJT と決めつけると、ハーネスの枠の画面の ✕ が PJT の一覧へ落ちる。
 * **一度立てたら再接続でも戻さない**——戻すと、繋ぎ直しのたびに ✕ が待たされる。
 */
function settleProjects() {
  if (settled) {
    return
  }
  settled = true
  notify()
}

/**
 * `project_upsert` を取り込む。
 *
 * **並びは `position` に従う**（並べ替え設計§2-3）。以前は「足したときに末尾へ、
 * 直したときはその場で」と、届いた順をそのまま保っていた——押した拍子に一覧の箱が
 * 動かないようにするためである。
 *
 * **並べ替えを入れたので、そこは逆になった。** 並べ替えた結果はサーバから
 * `project_upsert` として戻ってくるので、**ここで並びを動かさないと画面が元へ戻る**
 * （実際に E2E がこれで落ちた）。
 *
 * **狙いは変わっていない。** 押した拍子に動かないことは `position` が保証する
 * ——新しい枠は `position = 最小値 − 1` で**先頭**へ入り（項目14）、状態が変わっても
 * 番号は動かない。**番号が負になることがある**が、並べ替えの口が 0 から振り直すので
 * 値は自然に詰まる。ここは値の大小しか見ないので、符号を気にしなくてよい。
 */
export function upsertProject(project: ProjectView) {
  upsertProjects([project])
}

/** 何枚かをまとめて取り込む（`project_groups` の便）。知らせは1回だけ。 */
export function upsertProjects(list: readonly ProjectView[]) {
  // `project_groups` の便は枠が空でもここを通るので、数えるのは早く返る前
  newsCount += 1
  if (list.length === 0) {
    return
  }
  const byId = new Map(projects.map((entry) => [entry.id, entry]))
  for (const project of list) {
    byId.set(project.id, project)
  }
  projects = [...byId.values()].sort(
    (a, b) => a.position - b.position || a.id.localeCompare(b.id),
  )
  notify()
}

/** `project_removed` を取り込む。 */
export function removeProject(projectId: string) {
  newsCount += 1
  const next = projects.filter((entry) => entry.id !== projectId)
  if (next.length === projects.length) {
    return
  }
  projects = next
  notify()
}

/** テストの後始末用。ストアがモジュール単位で生き残るので、明示的に畳む。 */
export function clearProjects() {
  // 読み直しを待っている読み込みも止める
  latestLoad += 1
  projects = []
  settled = false
  notify()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/**
 * 枠が増減したことを知りたい相手のための口。
 *
 * 一覧の箱は**枠とカードの両方**から組み立てるので（設計§13）、片方が変わったときに
 * もう片方の側で組み直す必要がある。取り込みは `sessions` → `projects` の一方通行に
 * してあるので、輪にはならない。
 */
export const subscribeProjects = subscribe

/** いまの枠（作成順）。 */
export function useProjects(): ProjectView[] {
  return useSyncExternalStore(
    subscribe,
    () => projects,
    () => projects,
  )
}

/** 購読しない読み取り。 */
export function getProjects(): ProjectView[] {
  return projects
}

/** 枠の一覧の取得が決着したか（[`settleProjects`]）。 */
export function useProjectsSettled(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => settled,
    () => settled,
  )
}

/**
 * その（PC, パス）に枠があるか。
 *
 * **追加の画面が「追加済み」を出すのに使う。** 二重に足しても記録は1行のままだが
 * （ユニーク索引）、押した手応えが無いのは不親切なので先に示す（設計§13）。
 */
export function hasProject(host: string, path: string, kind?: ProjectKind): boolean {
  return projects.some(
    (entry) =>
      entry.host === host &&
      entry.path === path &&
      (kind === undefined || kindOf(entry) === kind),
  )
}

/** `GET /api/projects` を読む。読めなければ `null`。 */
async function fetchProjects(): Promise<ProjectView[] | null> {
  try {
    const response = await fetch('/api/projects')
    if (!response.ok) {
      return null
    }
    const list = (await response.json()) as unknown
    return Array.isArray(list) ? (list as ProjectView[]) : null
  } catch {
    return null
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * サーバから枠とグループの一覧を取り直す。
 *
 * **両方そろってから、続けて取り込む。** 片方だけ先に入ると、空のグループと
 * グループなしの枠が一瞬描かれる。片方が読めない時も、間を置いて読み直してから、
 * 読めた物だけを取り込む。
 *
 * 読んでいる間に知らせが届いたら、古い中身で上書きしないように読み直す（サーバは書けてから
 * 配るので、読み直した返事には入っている）。呼び出しが重なったら、後から始めた方だけが取り込む。
 */
export async function loadProjects(): Promise<void> {
  const load = ++latestLoad
  let reloads = 0
  let failures = 0
  while (load === latestLoad) {
    const before = newsCount
    const [list, groups] = await Promise.all([fetchProjects(), fetchPjtGroups()])
    if (load !== latestLoad) {
      return
    }
    if ((list === null || groups === null) && failures < RETRY_DELAYS_MS.length) {
      // 画面は待たせない。枠が無い状態＝カードから逆算した箱だけが並ぶ
      settleProjects()
      await wait(RETRY_DELAYS_MS[failures])
      failures += 1
    } else if (newsCount !== before) {
      if (reloads < RELOAD_LIMIT) {
        reloads += 1
        continue
      }
      settleProjects()
      await wait(RELOAD_PAUSE_MS)
      reloads = 0
    } else {
      if (groups !== null) {
        applyProjectGroups(groups)
      }
      if (list === null) {
        settleProjects()
      } else {
        applyProjectSnapshot(list)
      }
      return
    }
  }
}

/**
 * 並べ替えた結果をサーバへ送る（並べ替え設計§9-1）。
 *
 * **丸ごと送る。** 差分ではなく確定した並び全部を送るので、送り手と受け手で番号の
 * 解釈が食い違ってもずれが溜まらない。
 *
 * **ストアは先に書き換えない。** 書けてから配られる `project_upsert` で戻ってくる
 * （設計§11）ので、ここで先回りすると**断られたときに画面だけが動いたまま残る**。
 * **見せ続けるのは掴んだ側**（`useReorder`。並べ替え設計§15-4）——離した後も手元の
 * 並びを返し、返事が一致したら捨て、断られたら滑って戻す。
 *
 * 戻り値は断られた理由。通れば `null`。
 */
export function saveProjectOrder(ids: readonly string[]): Promise<string | null> {
  return queueLayout('/api/projects/order', { ids })
}
