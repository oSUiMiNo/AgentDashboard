/**
 * PJT タブの中身が「裏に回っている」ことを、下の部品へ伝える（`DESIGN.md` §63）。
 *
 * 裏のタブは `<Activity mode="hidden">` で残す。**裏に回すと layout／passive の effect の
 * 後片付けが走り、戻すと effect がやり直される**。添付の下見を捨てる・端末を畳む・履歴の
 * 購読をやめる、といった後片付けは、そのままだと「見えなくしただけ」で利用者の状態を
 * 失う。そこだけを [`useKeptEffect`] に替える。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  type DependencyList,
  type EffectCallback,
  type RefObject,
} from 'react'

export interface PjtTabScope {
  /** 裏に回っているか。**描画中に書き換える**——後片付けは commit の中で走るため */
  hidden: boolean
  /** `document.body` へ出す物の置き場所。裏に回すとこれごと隠れる */
  portal: HTMLElement | null
  /** どの画面か（`components/PjtTabs/mountedTabs` の `screenKey`） */
  screenKey?: string
}

const Scope = createContext<PjtTabScope | null>(null)

export const PjtTabScopeProvider = Scope.Provider

/** いま居る画面。タブの外では `undefined`。 */
export function usePjtScreenKey(): string | undefined {
  return useContext(Scope)?.screenKey
}

/** この画面がいま裏に回っているかを、呼んだ時点で答える手。 */
export function usePjtHiddenCheck(): () => boolean {
  const scope = useContext(Scope)
  return useCallback(() => scope?.hidden ?? false, [scope])
}

/** ポータルの出し先。タブの外では `undefined`（＝`body`）。 */
export function usePortalContainer(): HTMLElement | undefined {
  return useContext(Scope)?.portal ?? undefined
}

/**
 * 裏のタブの中にある要素か。**画面全体を `document.querySelector` で数える所が使う**
 * ——裏のタブの DOM は残っているので、数え方を変えないと「見えていないもの」が混ざる。
 */
export function inHiddenTab(element: Element): boolean {
  return element.closest<HTMLElement>('[data-pjt-tab]')?.style.display === 'none'
}

/** 見えているものだけを引く。 */
export function visibleElements(selector: string): Element[] {
  return Array.from(document.querySelectorAll(selector)).filter((one) => !inHiddenTab(one))
}

interface Held {
  deps: DependencyList
  cleanup: ReturnType<EffectCallback>
}

function same(a: DependencyList, b: DependencyList): boolean {
  return a.length === b.length && a.every((value, at) => Object.is(value, b[at]))
}

function release(held: RefObject<Held | null>): void {
  const now = held.current
  held.current = null
  now?.cleanup?.()
}

function run(held: RefObject<Held | null>, effect: EffectCallback, deps: DependencyList) {
  if (held.current !== null && same(held.current.deps, deps)) {
    return
  }
  // 裏に回っている間に依存が変わった場合は、ここで古いほうを畳む
  release(held)
  held.current = { deps, cleanup: effect() }
}

/** 裏に回ったまま本当に外れたぶんは、passive の後片付けがもう走らないのでここで畳む。 */
function useReleaseWhenRemovedWhileHidden(held: RefObject<Held | null>) {
  const scope = useContext(Scope)
  useInsertionEffect(
    () => () => {
      if (scope?.hidden) {
        // insertion の中では state を書けないので、1拍置く
        queueMicrotask(() => release(held))
      }
    },
    [held, scope],
  )
  return scope
}

/**
 * **裏に回すだけでは後片付けせず、戻してもやり直さない `useEffect`。** 依存が変わったとき
 * と、本当に外れたときは、`useEffect` と同じように畳む。タブの外では `useEffect` と同じ。
 */
export function useKeptEffect(effect: EffectCallback, deps: DependencyList): void {
  const held = useRef<Held | null>(null)
  const scope = useReleaseWhenRemovedWhileHidden(held)
  useEffect(() => {
    run(held, effect, deps)
    return () => {
      if (!scope?.hidden) {
        release(held)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 依存は呼ぶ側が持つ
  }, deps)
}

/** [`useKeptEffect`] の layout 版。 */
export function useKeptLayoutEffect(effect: EffectCallback, deps: DependencyList): void {
  const held = useRef<Held | null>(null)
  const scope = useReleaseWhenRemovedWhileHidden(held)
  useLayoutEffect(() => {
    run(held, effect, deps)
    return () => {
      if (!scope?.hidden) {
        release(held)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 依存は呼ぶ側が持つ
  }, deps)
}
