export const KEEP_AT_END_FRAMES = 30

export type EndBox = { scrollTop: number; readonly scrollHeight: number; readonly clientHeight: number }

export function keepAtEnd(box: EndBox, toEnd: () => void, frames = KEEP_AT_END_FRAMES): () => void {
  let left = frames
  let last = box.scrollTop
  let id = 0
  const rest = () => box.scrollHeight - box.clientHeight - box.scrollTop
  const step = () => {
    if (box.scrollTop < last - 1 && rest() > 1) return
    if (rest() > 1) toEnd()
    last = box.scrollTop
    left -= 1
    if (left > 0) id = requestAnimationFrame(step)
  }
  id = requestAnimationFrame(step)
  return () => cancelAnimationFrame(id)
}
