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

interface Keeper {
  held: Held | null
  /** effect がいま張られている。張られていれば、外れた時に React が後片付けを呼ぶ */
  connected: boolean
  /** 部品ごと外れた */
  removed: boolean
}

function same(a: DependencyList, b: DependencyList): boolean {
  return a.length === b.length && a.every((value, at) => Object.is(value, b[at]))
}

function release(keeper: Keeper): void {
  const now = keeper.held
  keeper.held = null
  now?.cleanup?.()
}

function run(keeper: Keeper, effect: EffectCallback, deps: DependencyList) {
  if (keeper.held !== null && same(keeper.held.deps, deps)) {
    return
  }
  // 裏に回っている間に依存が変わった場合は、ここで古いほうを畳む
  release(keeper)
  keeper.held = { deps, cleanup: effect() }
}

/**
 * 部品ごと外れたかを覚える。裏に回ったまま外れると effect の後片付けはもう走らないので、
 * ここで畳む。**裏かどうかでは決めない**——表に戻る描画と同じ確定で外れることがある。
 */
function useKeeper(): RefObject<Keeper> {
  const keeper = useRef<Keeper>({ held: null, connected: false, removed: false })
  useInsertionEffect(() => {
    const now = keeper.current
    now.removed = false
    return () => {
      now.removed = true
      if (!now.connected) {
        // insertion の中では state を書けないので、1拍置く
        queueMicrotask(() => release(now))
      }
    }
  }, [])
  return keeper
}

function connect(keeper: Keeper, scope: PjtTabScope | null, effect: EffectCallback, deps: DependencyList) {
  keeper.connected = true
  run(keeper, effect, deps)
  return () => {
    keeper.connected = false
    if (keeper.removed || !scope?.hidden) {
      release(keeper)
    }
  }
}

/**
 * **裏に回すだけでは後片付けせず、戻してもやり直さない `useEffect`。** 依存が変わったとき
 * と、本当に外れたときは、`useEffect` と同じように畳む。タブの外では `useEffect` と同じ。
 */
export function useKeptEffect(effect: EffectCallback, deps: DependencyList): void {
  const keeper = useKeeper()
  const scope = useContext(Scope)
  useEffect(
    () => connect(keeper.current, scope, effect, deps),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 依存は呼ぶ側が持つ
    deps,
  )
}

/**
 * 裏から表へ戻った時だけ `back` を呼ぶ（最初の組み立てと、外れる時は呼ばない）。
 * 裏に居る間に別の画面が書き換えた覚えを、戻った時に読み直すのに使う。
 */
export function useOnReveal(back: () => void): void {
  const latest = useRef(back)
  latest.current = back
  const scope = useContext(Scope)
  const wasHidden = useRef(false)
  useLayoutEffect(() => {
    if (wasHidden.current) {
      wasHidden.current = false
      latest.current()
    }
    return () => {
      // 開発時の二重の張り直し（StrictMode）を、裏に回ったと数えない
      wasHidden.current = scope?.hidden ?? false
    }
  }, [scope])
}

/** [`useKeptEffect`] の layout 版。 */
export function useKeptLayoutEffect(effect: EffectCallback, deps: DependencyList): void {
  const keeper = useKeeper()
  const scope = useContext(Scope)
  useLayoutEffect(
    () => connect(keeper.current, scope, effect, deps),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 依存は呼ぶ側が持つ
    deps,
  )
}
