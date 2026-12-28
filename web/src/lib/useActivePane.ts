/**
 * 横に並んだ面（セッションとファイル）のうち、**最後に触った1つ**に印を付ける（`DESIGN.md` §66）。
 *
 * 触った＝押した・キーを打った・焦点が入った・そこへファイルを開いた。見た目は `activePane.css` が持つ。
 * 面の外（サイドバー・帯・メニュー）を触っても印は動かさない。
 *
 * **面が1つしか無い間は付けない。** 見分ける相手が居ないので、色だけが増える。
 */

import { useEffect, useRef, type RefObject } from 'react'
import '@/activePane.css'
import { PANE_ATTR } from '@/lib/railPanes'
import { useSettingsStore } from '@/stores/settings'

/** 値は、設定の動きの量が「静止」のときだけ `still`（灯る動きを出さない） */
export const ACTIVE_ATTR = 'data-pane-active'

const FILE_PANE = '[data-testid="file-column"]'

/** 指を離してからこの間は、閉じたメニューが元の面へ返す焦点を無視する */
const RETURN_FOCUS_MS = 500

/**
 * @param 選んだ回数 人がファイルを選んだ回数（`useFilesParts`）。増えたらファイルの面へ移す
 */
export function useActivePane(railRef: RefObject<HTMLElement | null>, 選んだ回数 = 0): void {
  const 付ける = useRef<((pane: HTMLElement | undefined) => void) | null>(null)
  const 前の回数 = useRef(選んだ回数)
  /* PJT のタブを裏へ回すと effect は畳まれるが DOM の印は残るので、effect の外で持つ */
  const last = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const rail = railRef.current
    if (!rail) {
      return
    }
    const doc = rail.ownerDocument
    const view = doc.defaultView
    /** 押している最中の面。押した直後に、閉じたメニューが元の面へ焦点を返しても奪わせない */
    let pressed: HTMLElement | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    let release: ReturnType<typeof setTimeout> | null = null

    const panes = () =>
      Array.from(rail.children).filter(
        (el): el is HTMLElement => el instanceof HTMLElement && el.hasAttribute(PANE_ATTR),
      )
    const paneOf = (target: EventTarget | null) =>
      target instanceof Node ? panes().find((pane) => pane.contains(target)) : undefined

    const paint = () => {
      const list = panes()
      if (last.current !== null && !list.includes(last.current)) {
        last.current = null
      }
      const lit = list.length > 1 ? last.current : null
      const value = useSettingsStore.getState().settings.motion_quiet === 'still' ? 'still' : ''
      for (const pane of list) {
        if (pane !== lit) {
          pane.removeAttribute(ACTIVE_ATTR)
        } else if (pane.getAttribute(ACTIVE_ATTR) !== value) {
          pane.setAttribute(ACTIVE_ATTR, value)
        }
      }
    }
    const mark = (pane: HTMLElement | undefined) => {
      if (pane !== undefined && pane !== last.current) {
        last.current = pane
        paint()
      }
    }
    付ける.current = mark
    last.current = paneOf(doc.activeElement) ?? last.current
    paint()

    const stopRelease = () => {
      if (release !== null) {
        clearTimeout(release)
        release = null
      }
    }

    const onPointerDown = (event: Event) => {
      stopRelease()
      const pane = paneOf(event.target)
      pressed = pane ?? null
      mark(pane)
    }
    const onPointerEnd = () => {
      stopRelease()
      release = setTimeout(() => {
        release = null
        pressed = null
      }, RETURN_FOCUS_MS)
    }
    const onKeyDown = (event: Event) => {
      pressed = null
      mark(paneOf(event.target))
    }
    const onFocusIn = (event: Event) => {
      const pane = paneOf(event.target)
      if (pressed === null || pane === pressed) {
        mark(pane)
      }
    }
    /*
      HTML のプレビュー（iframe）の中を押しても、押した合図はこちらへ届かない。
      窓が焦点を失い、焦点の持ち主が iframe になっていることで拾う
    */
    const onBlur = () => {
      if (timer !== null) {
        clearTimeout(timer)
      }
      timer = setTimeout(() => {
        timer = null
        if (doc.activeElement?.tagName === 'IFRAME') {
          mark(paneOf(doc.activeElement))
        }
      }, 0)
    }

    const observer = new MutationObserver(paint)
    observer.observe(rail, { childList: true })
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('pointerup', onPointerEnd, true)
    doc.addEventListener('pointercancel', onPointerEnd, true)
    doc.addEventListener('keydown', onKeyDown, true)
    rail.addEventListener('focusin', onFocusIn)
    view?.addEventListener('blur', onBlur)
    return () => {
      付ける.current = null
      observer.disconnect()
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('pointerup', onPointerEnd, true)
      doc.removeEventListener('pointercancel', onPointerEnd, true)
      stopRelease()
      doc.removeEventListener('keydown', onKeyDown, true)
      rail.removeEventListener('focusin', onFocusIn)
      view?.removeEventListener('blur', onBlur)
      if (timer !== null) {
        clearTimeout(timer)
      }
    }
  }, [railRef])

  useEffect(() => {
    if (前の回数.current === 選んだ回数) {
      return
    }
    前の回数.current = 選んだ回数
    付ける.current?.(railRef.current?.querySelector<HTMLElement>(`:scope > ${FILE_PANE}`) ?? undefined)
  }, [railRef, 選んだ回数])
}
