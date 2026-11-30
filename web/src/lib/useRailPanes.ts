/**
 * レール（`group-rail`・`session-rail`）の中の面を、キーボードと読み上げで行き来できるようにする。
 *
 * **面＝レールの直接の子のうち `data-rail-pane` を持つもの。** レール自身は焦点を持たず、
 * 面が「いまの面」のときだけ `tabindex="0"` を持つ（roving tabindex）。全部の面に付けると、
 * 背景の何も無い所を押しただけで面へ焦点が移り、今までの焦点の動きが変わるため。
 *
 * 指で払う・ホイール・中ドラッグ（`useRailPan`）、スナップ（`useSnapToFile`）、並べ替え
 * （`useReorder`）には何も足さない。ここはレールの属性と、面に付くキーの購読だけを持つ。
 * 設計は利用者未承認の仮置き。
 */

import { useEffect, type RefObject } from 'react'
import '@/rail.css'
import {
  PANE_ATTR,
  PANE_TITLE_ATTR,
  keyTarget,
  nearestPaneIndex,
  paneLabel,
  scrollLeftFor,
} from '@/lib/railPanes'
import { useSettingsStore } from '@/stores/settings'

/** スクロールが止まったとみなすまでの静けさ（ms）。毎フレームレイアウトを読まないための間引き。 */
const SETTLE_MS = 150

function scrollBehavior(): ScrollBehavior {
  const reduced =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  return reduced || useSettingsStore.getState().settings.motion_quiet === 'still'
    ? 'auto'
    : 'smooth'
}

export function useRailPanes(railRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const rail = railRef.current
    if (!rail) {
      return
    }

    let current: HTMLElement | null = null
    let currentIndex = 0
    let lastInput: 'pointer' | 'key' = 'key'
    let focusByPointer = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const isPane = (el: unknown): el is HTMLElement =>
      el instanceof HTMLElement && el.parentElement === rail && el.hasAttribute(PANE_ATTR)

    const panes = (): HTMLElement[] => Array.from(rail.children).filter(isPane)

    /*
      外す面が焦点を持っているときは `-1` に落とす。属性ごと外すと実ブラウザは焦点を
      body へ落とし、キーで移った直後・払った直後に焦点を失う。`-1` は Tab の列には
      入らず、焦点が離れた時（`focusout`）に外す
    */
    const release = (pane: HTMLElement) => {
      if (pane === pane.ownerDocument.activeElement) {
        pane.setAttribute('tabindex', '-1')
      } else {
        pane.removeAttribute('tabindex')
      }
    }

    const setCurrent = (pane: HTMLElement) => {
      if (current === pane) {
        return
      }
      const previous = current
      current = pane
      pane.setAttribute('tabindex', '0')
      if (previous !== null) {
        release(previous)
      }
      currentIndex = Math.max(0, panes().indexOf(pane))
    }

    const refresh = () => {
      const list = panes()
      if (current === null || !list.includes(current)) {
        current = list[Math.min(currentIndex, list.length - 1)] ?? null
      }
      list.forEach((pane, index) => {
        pane.setAttribute('role', 'group')
        pane.setAttribute('aria-roledescription', '面')
        pane.setAttribute(
          'aria-label',
          paneLabel(index, list.length, pane.getAttribute(PANE_TITLE_ATTR) ?? undefined),
        )
        if (pane === current) {
          pane.setAttribute('tabindex', '0')
        } else {
          release(pane)
        }
      })
      currentIndex = current === null ? 0 : Math.max(0, list.indexOf(current))
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) {
        return
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return
      }
      /*
        **面そのものに焦点があるときだけ。** 面の中の入力欄・端末・文字を選ぶ場所の
        ← → を奪わない。起点は覚えている「いまの面」ではなく焦点のある面（ずれても
        2つ飛ばない）
      */
      const target = event.target
      if (!isPane(target)) {
        return
      }
      /*
        **マウスで押して面へ焦点が入っただけのときは、キーを奪わない。** 履歴の文字など
        焦点を取れない所を押すと、焦点は祖先の面へ入る。そのまま End・Home・← → を
        面の移動に化けさせると、履歴をキーで先頭・末尾へ送る使い方が潰れる。Tab で入った・
        ← → で移った焦点のときだけ面の移動として扱う（`:focus-visible` は使えない：
        押したキーの処理の時点で、マウスで入った焦点も「見える」側へ変わる）
      */
      if (focusByPointer) {
        return
      }
      const list = panes()
      const from = list.findIndex((pane) => pane.contains(target))
      const to = keyTarget(event.key, from, list.length)
      const next = to === null ? undefined : list[to]
      if (next === undefined) {
        return
      }
      event.preventDefault()
      setCurrent(next)
      next.focus({ preventScroll: true })
      rail.scrollTo?.({
        left: scrollLeftFor(
          next.getBoundingClientRect().left,
          rail.getBoundingClientRect().left,
          rail.scrollLeft,
        ),
        behavior: scrollBehavior(),
      })
    }

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof Node)) {
        return
      }
      const pane = panes().find((candidate) => candidate.contains(target))
      if (pane !== undefined) {
        setCurrent(pane)
      }
      if (isPane(target)) {
        focusByPointer = lastInput === 'pointer'
      }
    }

    const onAnyKey = () => {
      lastInput = 'key'
    }

    const onPointerDown = () => {
      lastInput = 'pointer'
      if (isPane(rail.ownerDocument.activeElement)) {
        focusByPointer = true
      }
    }

    const onFocusOut = (event: FocusEvent) => {
      const target = event.target
      if (isPane(target) && target !== current) {
        target.removeAttribute('tabindex')
      }
    }

    const settle = () => {
      const list = panes()
      if (list.length === 0) {
        return
      }
      /*
        焦点のある面が見えている範囲に左端を持つなら、その面のまま。広い窓では
        送れる量が足りず、→ で移った面の左端がレールの左端まで届かない
        （位置だけで決めると、焦点のある面と違う面がタブ停止になる）
      */
      const railRect = rail.getBoundingClientRect()
      const focused = list.find((pane) => pane.contains(pane.ownerDocument.activeElement))
      if (focused !== undefined) {
        const left = focused.getBoundingClientRect().left
        if (left >= railRect.left - 1 && left < railRect.right) {
          setCurrent(focused)
          return
        }
      }
      /*
        端まで払ったとき、最後の面の左端はレールの左端まで届かない（面が狭いと
        1つ手前のほうが近い）。端なら最後の面を見ていることにする
      */
      const atEnd =
        rail.scrollWidth > rail.clientWidth &&
        rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 1
      const index = atEnd
        ? list.length - 1
        : nearestPaneIndex(
            list.map((pane) => pane.getBoundingClientRect().left),
            railRect.left,
          )
      const pane = list[index]
      if (pane !== undefined) {
        setCurrent(pane)
      }
    }

    const onScroll = () => {
      if (timer !== null) {
        clearTimeout(timer)
      }
      timer = setTimeout(() => {
        timer = null
        settle()
      }, SETTLE_MS)
    }

    refresh()

    /*
      面が差し込まれ・外れて見えている面が変わっても、スクロールの合図は出ない
      （先頭へファイルの面が入ると、位置はそのままで中身だけが右へ押される）。
      並べ直しのあとも、位置で決め直す
    */
    const observer = new MutationObserver(() => {
      refresh()
      onScroll()
    })
    observer.observe(rail, { childList: true })
    rail.ownerDocument.addEventListener('keydown', onAnyKey, true)
    rail.ownerDocument.addEventListener('pointerdown', onPointerDown, true)
    rail.addEventListener('keydown', onKeyDown)
    rail.addEventListener('focusin', onFocusIn)
    rail.addEventListener('focusout', onFocusOut)
    rail.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      observer.disconnect()
      rail.ownerDocument.removeEventListener('keydown', onAnyKey, true)
      rail.ownerDocument.removeEventListener('pointerdown', onPointerDown, true)
      rail.removeEventListener('keydown', onKeyDown)
      rail.removeEventListener('focusin', onFocusIn)
      rail.removeEventListener('focusout', onFocusOut)
      rail.removeEventListener('scroll', onScroll)
      if (timer !== null) {
        clearTimeout(timer)
      }
    }
  }, [railRef])
}
