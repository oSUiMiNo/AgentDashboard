import { type DirListing, isUnder } from '@/lib/hostfs'

export const MAX_LISTINGS = 300

const 控え = new Map<string, DirListing>()

function 鍵(host: string, path: string): string {
  return JSON.stringify([host, path])
}

export function putListing(host: string, path: string, listing: DirListing): void {
  const key = 鍵(host, path)
  控え.delete(key)
  控え.set(key, listing)
  while (控え.size > MAX_LISTINGS) {
    const 古い = 控え.keys().next().value
    if (古い === undefined) {
      break
    }
    控え.delete(古い)
  }
}

export function readListing(host: string, path: string): DirListing | null {
  const key = 鍵(host, path)
  const listing = 控え.get(key)
  if (listing === undefined) {
    return null
  }
  控え.delete(key)
  控え.set(key, listing)
  return listing
}

export function resetListings(): void {
  控え.clear()
}

/**
 * 1件の控えを捨てる（作成・改名の後で、その枝だけ引き直すため）。
 *
 * LRU の順は触らない（消すだけ）。次に読むときに改めて入る。
 */
export function dropListing(host: string, path: string): void {
  控え.delete(鍵(host, path))
}

/**
 * `prefix` そのものと、**その内側**の控えを全部捨てる（フォルダの改名の後）。
 *
 * 古い名前の枝を残すと、開き直したときに前の名前の一覧が出る。境界は
 * [`isUnder`] に任せる——素の前方一致だと `/a` を消したときに `/ab` まで消える
 * （設計§8-2）。
 */
export function dropUnder(host: string, prefix: string): void {
  for (const key of [...控え.keys()]) {
    const [相手のホスト, 相手のパス] = JSON.parse(key) as [string, string]
    if (相手のホスト === host && isUnder(prefix, 相手のパス)) {
      控え.delete(key)
    }
  }
}
