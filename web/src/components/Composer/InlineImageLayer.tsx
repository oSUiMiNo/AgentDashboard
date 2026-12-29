import {
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type RefObject,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { Attachment } from '@/lib/attachments'
import { INLINE_THUMB, isInlineMark } from '@/lib/inlineImages'

export interface MarkHit {
  index: number
  x: number
  top: number
  height: number
}

export interface MarkLayerHandle {
  hit: (x: number, y: number, slack: number) => MarkHit | null
}

interface Props {
  ref: Ref<MarkLayerHandle>
  inputRef: RefObject<HTMLTextAreaElement | null>
  boxRef: RefObject<HTMLDivElement | null>
  text: string
  images: readonly Attachment[]
  selection: { start: number; end: number } | null
  liftedMark: string | null
  onGrab: (event: ReactPointerEvent<HTMLElement>, one: Attachment) => void
  onOpen: (one: Attachment) => void
  onContextMenu: (event: { preventDefault: () => void }) => void
}

interface Placed {
  index: number
  mark: string
  left: number
  top: number
}

interface Boundary {
  index: number
  x: number
  line: number
}

interface Measured {
  text: string
  width: number
  版: number
  line: number
  top: number
  rows: Map<number, Boundary[]>
}

const COPIED = [
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'font-stretch',
  'font-kerning',
  'font-feature-settings',
  'font-variation-settings',
  'letter-spacing',
  'word-spacing',
  'line-height',
  'text-indent',
  'text-spacing-trim',
  'text-transform',
  'text-align',
  'text-rendering',
  'white-space',
  'word-break',
  'overflow-wrap',
  'line-break',
  '-webkit-nbsp-mode',
  'tab-size',
  'direction',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
]

const 末尾の番兵 = '\u200b'

function px(value: string): number {
  return Number.parseFloat(value) || 0
}

function 寸法(input: HTMLTextAreaElement) {
  const style = getComputedStyle(input)
  const font = px(style.fontSize)
  return {
    style,
    font,
    line: px(style.lineHeight) || font * 1.2,
    top: px(style.borderTopWidth) + px(style.paddingTop),
  }
}

function 字の四角(mirror: HTMLElement, from: number, to: number) {
  const node = mirror.firstChild
  if (node === null) return null
  const range = document.createRange()
  range.setStart(node, from)
  range.setEnd(node, to)
  const rects = [...(range.getClientRects?.() ?? [])]
  const rect = rects.find((one) => one.width > 0) ?? rects[0]
  if (rect === undefined) return null
  const base = mirror.getBoundingClientRect()
  const scale = mirror.offsetWidth > 0 ? base.width / mirror.offsetWidth || 1 : 1
  return {
    left: (rect.left - base.left) / scale,
    right: (rect.right - base.left) / scale,
    middle: (rect.top + rect.height / 2 - base.top) / scale,
  }
}

function 境目の一覧(mirror: HTMLElement, text: string, line: number, top: number): Boundary[] {
  const found: Boundary[] = []
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  for (const { segment, index } of segmenter.segment(text + 末尾の番兵)) {
    const rect = 字の四角(mirror, index, index + segment.length)
    if (rect === null) continue
    const row = Math.max(0, Math.floor((rect.middle - top) / line))
    found.push({ index, x: rect.left, line: row })
    if (segment !== '\n' && index < text.length) {
      found.push({ index: index + segment.length, x: rect.right, line: row })
    }
  }
  return found
}

export function InlineImageLayer({
  ref,
  inputRef,
  boxRef,
  text,
  images,
  selection,
  liftedMark,
  onGrab,
  onOpen,
  onContextMenu,
}: Props) {
  const layerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const [placed, setPlaced] = useState<Placed[]>([])
  const [版, set版] = useState(0)
  const 覚え = useRef<Measured | null>(null)

  const 合わせる = () => {
    const input = inputRef.current
    const layer = layerRef.current
    const content = contentRef.current
    const mirror = mirrorRef.current
    if (input === null || layer === null || content === null || mirror === null) return false
    if (input.clientWidth === 0) return false
    const { style } = 寸法(input)
    for (const name of COPIED) {
      mirror.style.setProperty(name, style.getPropertyValue(name))
    }
    layer.style.fontSize = style.fontSize
    mirror.style.width = `${input.clientWidth + px(style.borderLeftWidth) + px(style.borderRightWidth)}px`
    layer.style.left = `${input.offsetLeft}px`
    layer.style.top = `${input.offsetTop}px`
    layer.style.width = `${input.offsetWidth}px`
    layer.style.height = `${input.offsetHeight}px`
    content.style.transform = `translateY(${-input.scrollTop}px)`
    return true
  }

  useLayoutEffect(() => {
    const input = inputRef.current
    const mirror = mirrorRef.current
    if (input === null || mirror === null || !合わせる()) return
    const { font, line, top } = 寸法(input)
    const next: Placed[] = []
    for (let index = 0; index < text.length; index += 1) {
      const mark = text[index]!
      if (!isInlineMark(mark)) continue
      const rect = 字の四角(mirror, index, index + 1)
      if (rect === null) continue
      const row = Math.max(0, Math.floor((rect.middle - top) / line))
      next.push({ index, mark, left: rect.left, top: top + row * line + (line - font) / 2 })
    }
    setPlaced((now) => (JSON.stringify(now) === JSON.stringify(next) ? now : next))
  }, [text, 版, inputRef])

  useLayoutEffect(() => {
    const input = inputRef.current
    if (input === null) return
    let 生きている = true
    const やり直す = () => {
      if (生きている) set版((now) => now + 1)
    }
    const 送りに付いていく = () => {
      const content = contentRef.current
      if (content !== null) content.style.transform = `translateY(${-input.scrollTop}px)`
    }
    input.addEventListener('scroll', 送りに付いていく, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(やり直す)
    observer?.observe(input)
    if (boxRef.current !== null) observer?.observe(boxRef.current)
    document.fonts?.load('16px "AD Inline Mark"', '\ue900').then(やり直す, () => {})
    document.fonts?.addEventListener?.('loadingdone', やり直す)
    return () => {
      生きている = false
      input.removeEventListener('scroll', 送りに付いていく)
      observer?.disconnect()
      document.fonts?.removeEventListener?.('loadingdone', やり直す)
    }
  }, [inputRef, boxRef])

  const 測る = (width: number): Measured | null => {
    const input = inputRef.current
    const mirror = mirrorRef.current
    if (input === null || mirror === null) return null
    const known = 覚え.current
    if (known !== null && known.text === text && known.width === width && known.版 === 版) return known
    if (!合わせる()) return null
    const { line, top } = 寸法(input)
    const rows = new Map<number, Boundary[]>()
    for (const one of 境目の一覧(mirror, text, line, top)) {
      const row = rows.get(one.line)
      if (row === undefined) rows.set(one.line, [one])
      else row.push(one)
    }
    覚え.current = { text, width, 版, line, top, rows }
    return 覚え.current
  }

  useImperativeHandle(ref, () => ({
    hit: (x, y, slack) => {
      const input = inputRef.current
      if (input === null) return null
      const box = input.getBoundingClientRect()
      if (x < box.left - slack || x > box.right + slack || y < box.top - slack || y > box.bottom + slack) {
        return null
      }
      const width = input.clientWidth
      if (width === 0) return null
      const known = 測る(width)
      if (known === null || known.rows.size === 0) return null
      const { line, top, rows } = known
      const inside = Math.min(Math.max(y, box.top + 1), box.bottom - 1)
      const row = Math.floor((inside - box.top + input.scrollTop - top) / line)
      let near = row
      if (!rows.has(near)) {
        near = [...rows.keys()].reduce((best, one) => (Math.abs(one - row) < Math.abs(best - row) ? one : best))
      }
      const column = x - box.left
      const best = rows.get(near)!.reduce((a, b) => (Math.abs(b.x - column) < Math.abs(a.x - column) ? b : a))
      return {
        index: best.index,
        x: box.left + best.x,
        top: box.top + top + best.line * line - input.scrollTop,
        height: line,
      }
    },
  }))

  return (
    <div ref={layerRef} className="composer-inline-layer" data-testid="composer-inline-layer">
      <div ref={contentRef} className="relative">
        <div ref={mirrorRef} aria-hidden className="composer-inline-mirror">
          {text + 末尾の番兵}
        </div>
        {placed.map((at) => {
          const one = images.find((image) => image.mark === at.mark)
          if (one === undefined) return null
          return (
            <span
              key={at.mark}
              data-testid="composer-inline-image"
              data-lifted={liftedMark === at.mark || undefined}
              data-selected={
                (selection !== null && selection.start <= at.index && at.index < selection.end) || undefined
              }
              data-tip-cut={one.name}
              className="composer-inline-thumb"
              style={{ left: at.left, top: at.top }}
              onPointerDown={(event) => {
                event.preventDefault()
                onGrab(event, one)
              }}
              onClick={() => onOpen(one)}
              onContextMenu={onContextMenu}
            >
              <span className={`${INLINE_THUMB} relative`}>
                <img src={one.preview} alt="" draggable={false} />
              </span>
            </span>
          )
        })}
      </div>
    </div>
  )
}
