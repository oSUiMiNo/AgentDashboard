export const KEEP_AT_END_FRAMES = 30
/** 伸び続ける間も見届ける上限（約3秒）。作業を自動で畳むまでの4秒より短くし、畳みの演出とは重ねない。 */
export const KEEP_AT_END_LIMIT = 180

export type EndBox = { scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number }

/**
 * 開いた直後の履歴を、末尾に居続けさせる。背が変わらなくなって `frames` コマで手を引く。
 *
 * 位置が上がったら利用者が送ったとみなして手を引く。**ただし同じコマで背も変わっていたら、
 * 行の高さの実測で位置が詰められただけかもしれない**——続きの履歴が同時に届くと、末尾が遠くに
 * 離れて見える。手で動かした跡（ホイール・指・つまみ・キー）がある時だけ、利用者の物と読む。
 */
export function keepAtEnd(box: EndBox, toEnd: () => void, frames = KEEP_AT_END_FRAMES): () => void {
  let left = frames
  let total = KEEP_AT_END_LIMIT
  let last = box.scrollTop
  let height = box.scrollHeight
  let id = 0
  let touched = false
  const rest = () => box.scrollHeight - box.clientHeight - box.scrollTop

  const hands = new AbortController()
  const touch = (event: Event) => {
    // 入力欄で打っているだけなら、履歴を動かしたことにならない
    touched ||= event.type !== 'keydown' || (box instanceof Element && box.contains(event.target as Node))
  }
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
    document.addEventListener(type, touch, { capture: true, passive: true, signal: hands.signal })
  }
  const stop = () => {
    hands.abort()
    cancelAnimationFrame(id)
  }

  const step = () => {
    const grown = box.scrollHeight !== height
    if (box.scrollTop < last - 1 && rest() > 1 && (touched || !grown)) return stop()
    if (rest() > 1) toEnd()
    last = box.scrollTop
    height = box.scrollHeight
    left = grown ? frames : left - 1
    total -= 1
    if (left <= 0 || total <= 0) return stop()
    id = requestAnimationFrame(step)
  }
  id = requestAnimationFrame(step)
  return stop
}
