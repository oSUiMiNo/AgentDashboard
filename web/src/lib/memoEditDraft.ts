import type { MemoBody } from '@/lib/memoBody'
import type { MemoView } from '@/lib/protocol'

const 直しかけ = new Map<string, { memo: MemoView; body: MemoBody }>()

export function 直しかけを読む(key: string): { memo: MemoView; body: MemoBody } | undefined {
  return 直しかけ.get(key)
}

export function 直しかけを覚える(key: string, memo: MemoView, body: MemoBody): void {
  直しかけ.set(key, { memo, body })
}

export function 直しかけを忘れる(key: string, memoId: string): void {
  if (直しかけ.get(key)?.memo.id === memoId) {
    直しかけ.delete(key)
  }
}

export function 直しかけを全部忘れる(): void {
  直しかけ.clear()
}
