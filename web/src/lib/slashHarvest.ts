import { listDir, readWholeFile } from './hostfs'
import { harvestCandidates, type CandidateHarvest } from './slashCandidates'

/**
 * 集めた候補を、同じ PC・同じ PJT の画面どうしで使い回す。
 *
 * 入力欄ごとに集めると、セッションを5つ横に並べた画面では同じ180件を5回読む。
 * **集めている最中なら相乗りし、集め終わったものは次に開いた画面が最初から使う。**
 */
const FRESH_MS = 10_000

const kept = new Map<string, { at: number; harvest: CandidateHarvest }>()
const running = new Map<string, Promise<CandidateHarvest>>()

const keyOf = (host: string, project?: string) => `${host}\n${project ?? ''}`

/** 前に集めたもの。古くても返す（すぐ出して、裏で集め直す）。 */
export function keptHarvest(host: string, project?: string): CandidateHarvest | null {
  return kept.get(keyOf(host, project))?.harvest ?? null
}

export function collectCandidates(host: string, project?: string): Promise<CandidateHarvest> {
  const key = keyOf(host, project)
  const have = kept.get(key)
  if (have && Date.now() - have.at < FRESH_MS) return Promise.resolve(have.harvest)
  const going = running.get(key)
  if (going) return going
  const job = harvestCandidates(
    {
      listDir: (path) => listDir(host, path),
      readFile: (path) => readWholeFile(host, path),
    },
    project,
  )
    .then((harvest) => {
      // 1件も読めなかった回は残さない。つながった後に開いた画面が、空の一覧を使い続ける
      const nothing = harvest.unreadable > 0 && harvest.candidates.every((one) => one.source === 'builtin')
      if (running.get(key) === job && !nothing) kept.set(key, { at: Date.now(), harvest })
      return harvest
    })
    .finally(() => {
      if (running.get(key) === job) running.delete(key)
    })
  running.set(key, job)
  return job
}

export function forgetHarvests() {
  kept.clear()
  running.clear()
}
