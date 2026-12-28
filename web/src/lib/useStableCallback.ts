import { useCallback, useLayoutEffect, useRef } from 'react'

/**
 * 呼び先は毎回の描画で新しくしてよく、渡す関数の同一性は変わらない口。
 *
 * context の値や `memo` した子の props に、描画のたびに作り直される関数を渡すと、
 * 受け取る側が全部描き直される。**呼ぶのは利用者の操作だけ**にすること
 * （描画の中や子の layout effect から呼ぶと、1つ前の描画の関数が走る）。
 */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn)
  useLayoutEffect(() => {
    latest.current = fn
  })
  return useCallback((...args: A) => latest.current(...args), [])
}
