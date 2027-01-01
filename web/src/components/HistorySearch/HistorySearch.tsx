/**
 * 履歴の検索（操作の強化 設計§4-7）。
 *
 * # 置き場所
 *
 * 履歴の右上へ**浮かせる**（ファイルビュアの検索 `FileFind` と同じ流儀。`DESIGN.md` §39.4「空の段を
 * 作らない」）。開く道は3つ：操作の行の虫めがねのボタン・履歴にフォーカスがあるときの
 * `Ctrl+F`／`⌘F`・（開いているとき）もう一度の `Ctrl+F` で入力を選び直す。
 *
 * # `Ctrl+F` をいつ奪うか
 *
 * **履歴の中にフォーカスがあるとき**と、**最後に触った（押した・フォーカスが入った）のがこの履歴のとき**
 * だけ。履歴を押しても入力欄がフォーカスを手放さないことがあるので、フォーカスの位置だけでは
 * 決めない（履歴を押すと、それを含む枠のほうへフォーカスが入ることもある）。入力欄・ファイルビュア・サブエージェントのシートなど、ほかの場所を最後に触ったときは
 * **ブラウザの検索をそのまま残す**（PJT 専用画面は複数の履歴が並ぶので、最後に触った区画で決める）。
 *
 * # 探す相手と、見せ方
 *
 * 探すのは画面に出ている行ではなく**ノードの本文**（`lib/historySearch.ts`）。当たったら
 * `revealNode` が畳み・まとめ行・入れ子・巻き戻し前の枝を開き、`TranscriptTree` が行まで運ぶ。
 * 印は DOM を書き換えずに塗る（`lib/historyMarks.ts`）。
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { Button } from '@/components/ui/button'
import { ChevronGlyph, CloseGlyph } from '@/components/ui/glyphs'
import type { TranscriptJump } from '@/components/TranscriptTree/TranscriptTree'
import { findMatches } from '@/lib/fileSearch'
import {
  bringRangeIntoView,
  clearMarks,
  currentMarkOf,
  rowIdOfRange,
  setMarks,
  visibleBandOf,
} from '@/lib/historyMarks'
import {
  createEntryCache,
  excerptAround,
  findHits,
  isHistoryFindShortcut,
  nextJumpNonce,
  normalizeQuery,
  searchableTextOf,
  stepIndex,
} from '@/lib/historySearch'
import { findKeyAction } from '@/lib/keys'
import type { CardId, NodeId } from '@/lib/protocol'
import { revealNode } from '@/stores/historyReveal'
import { getNode, getNodes, useNodesVersion } from '@/stores/transcript'
import { useKeptEffect } from '@/lib/pjtTabScope'

const DEBOUNCE_MS = 150

let lastTouched: HTMLElement | null = null

function treeOf(wrapper: HTMLElement | null): HTMLElement | null {
  return wrapper?.querySelector<HTMLElement>('[data-testid="transcript-tree"]') ?? null
}

function visibleBand(tree: HTMLElement, bar: HTMLElement | null): { top: number; bottom: number } {
  const box = tree.getBoundingClientRect()
  const inset = parseFloat(getComputedStyle(tree).getPropertyValue('--overlay-scroll-bottom-inset')) || 0
  const barBottom = bar === null || bar.hidden ? null : bar.getBoundingClientRect().bottom
  return visibleBandOf(box.top, box.bottom, inset, barBottom)
}

/** ノードの行を引く。1つのノードに行が2つある時は、言葉の在る方。 */
function rowElementOf(tree: HTMLElement, id: string, word = ''): HTMLElement | null {
  let first: HTMLElement | null = null
  for (const element of tree.querySelectorAll<HTMLElement>('[data-row-id]')) {
    if ((element.dataset.nodeId ?? element.dataset.rowId) !== id) {
      continue
    }
    if (word === '' || findMatches(element, word).length > 0) {
      return element
    }
    first ??= element
  }
  return first
}

interface HiddenHit {
  id: NodeId
  excerpt: string | null
}

interface Props {
  cardId: CardId
  wrapperRef: RefObject<HTMLDivElement | null>
  areaRef?: RefObject<HTMLDivElement | null>
  enabled: boolean
  hidden?: boolean
  open: boolean
  focusSignal: number
  onOpen: () => void
  onClose: () => void
  onJump: (jump: TranscriptJump) => void
  onBarHeight?: (px: number) => void
}

export function HistorySearch({ cardId, wrapperRef, areaRef, enabled, hidden = false, open, focusSignal, onOpen, onClose, onJump, onBarHeight }: Props) {
  const latest = useRef({ enabled, onOpen })
  latest.current = { enabled, onOpen }

  useEffect(() => {
    const wrapper = (areaRef ?? wrapperRef).current
    if (!wrapper) {
      return
    }
    const follow = (event: Event) => {
      const target = event.target
      if (!(target instanceof Node)) {
        return
      }
      if (wrapper.contains(target)) {
        lastTouched = wrapper
      } else if (event.type === 'focusin' && target.contains(wrapper)) {
        return
      } else if (lastTouched === wrapper) {
        lastTouched = null
      }
    }
    document.addEventListener('pointerdown', follow, true)
    document.addEventListener('focusin', follow, true)
    const onKey = (event: KeyboardEvent) => {
      if (!latest.current.enabled || event.defaultPrevented) {
        return
      }
      if (
        !isHistoryFindShortcut({
          key: event.key,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          isComposing: event.isComposing,
        })
      ) {
        return
      }
      const active = document.activeElement
      const focusInside = active !== null && wrapper.contains(active)
      if (!focusInside && lastTouched !== wrapper) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      latest.current.onOpen()
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', follow, true)
      document.removeEventListener('focusin', follow, true)
      if (lastTouched === wrapper) {
        lastTouched = null
      }
      document.removeEventListener('keydown', onKey, true)
    }
  }, [wrapperRef, areaRef])

  if (!open) {
    return null
  }
  return (
    <HistorySearchBar
      cardId={cardId}
      wrapperRef={wrapperRef}
      hidden={hidden}
      focusSignal={focusSignal}
      onClose={onClose}
      onJump={onJump}
      onBarHeight={onBarHeight}
    />
  )
}

function HistorySearchBar({
  cardId,
  wrapperRef,
  hidden,
  focusSignal,
  onClose,
  onJump,
  onBarHeight,
}: Pick<Props, 'cardId' | 'wrapperRef' | 'focusSignal' | 'onClose' | 'onJump' | 'onBarHeight'> & { hidden: boolean }) {
  const owner = useId()
  const version = useNodesVersion(cardId)
  const cacheRef = useRef<ReturnType<typeof createEntryCache> | null>(null)
  if (cacheRef.current === null) {
    cacheRef.current = createEntryCache()
  }
  const entries = useMemo(() => cacheRef.current!(getNodes(cardId)), [cardId, version])

  const [query, setQuery] = useState('')
  const [term, setTerm] = useState('')
  const [currentId, setCurrentId] = useState<NodeId | null>(null)
  const [hiddenHit, setHiddenHit] = useState<HiddenHit | null>(null)
  const [notePlace, setNotePlace] = useState<number | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const termRef = useRef(term)
  termRef.current = term
  const onBarHeightRef = useRef(onBarHeight)
  onBarHeightRef.current = onBarHeight

  useEffect(() => {
    const bar = barRef.current
    if (hidden || bar === null) {
      onBarHeightRef.current?.(0)
      return
    }
    const measure = () => onBarHeightRef.current?.(Math.ceil(bar.offsetTop + bar.offsetHeight + 4))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    return () => {
      observer.disconnect()
      onBarHeightRef.current?.(0)
    }
  }, [hidden])

  useEffect(() => {
    const id = setTimeout(() => setTerm(query), DEBOUNCE_MS)
    return () => clearTimeout(id)
  }, [query])

  useKeptEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [focusSignal])

  const hits = useMemo(() => findHits(entries, term), [entries, term])
  const hitsRef = useRef(hits)
  hitsRef.current = hits
  const currentIdRef = useRef(currentId)
  currentIdRef.current = currentId
  const onJumpRef = useRef(onJump)
  onJumpRef.current = onJump
  const scheduleRef = useRef<(() => void) | null>(null)

  const focusHit = useCallback(
    (id: NodeId): boolean => {
      if (!revealNode(cardId, id)) {
        return false
      }
      setCurrentId(id)
      currentIdRef.current = id
      setHiddenHit(null)
      onJumpRef.current({
        nodeId: id,
        nonce: nextJumpNonce(),
        refine: (box) => {
          const range = currentMarkOf(owner)
          if (range && range.startContainer.isConnected && rowIdOfRange(range) === id) {
            setHiddenHit(null)
            return bringRangeIntoView(range, box, visibleBand(box, barRef.current))
          }
          const word = termRef.current.trim()
          const row = rowElementOf(box, id, word)
          if (row !== null && word !== '' && findMatches(row, word).length === 0) {
            const node = getNode(cardId, id)
            setHiddenHit({ id, excerpt: node ? excerptAround(searchableTextOf(node.node), word) : null })
            return true
          }
          return false
        },
      })
      return true
    },
    [cardId, owner],
  )

  // 裏のタブから戻っただけでは、当たりへ跳び直さない
  useKeptEffect(() => {
    if (normalizeQuery(term) === '') {
      setCurrentId(null)
      return
    }
    const list = hitsRef.current
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (focusHit(list[i]!.id)) {
        return
      }
    }
    setCurrentId(null)
  }, [term, focusHit])

  const index = currentId === null ? -1 : hits.findIndex((hit) => hit.id === currentId)

  const move = (direction: 1 | -1) => {
    const list = hitsRef.current
    if (list.length === 0) {
      return
    }
    let at = index >= 0 ? index : direction === 1 ? list.length - 1 : 0
    for (let tries = 0; tries < list.length; tries += 1) {
      at = stepIndex(at, list.length, direction)
      if (focusHit(list[at]!.id)) {
        return
      }
    }
  }

  useEffect(() => {
    const tree = treeOf(wrapperRef.current)
    if (hidden || !tree || normalizeQuery(term) === '') {
      clearMarks(owner)
      return
    }
    let frame = 0
    const paint = () => {
      frame = 0
      const ranges = findMatches(tree, term.trim())
      const current = ranges.find((range) => rowIdOfRange(range) === currentIdRef.current) ?? null
      setMarks(owner, ranges, current)
      const id = currentIdRef.current
      const row = id !== null && current === null ? rowElementOf(tree, id) : null
      if (id !== null && row !== null) {
        const node = getNode(cardId, id)
        const excerpt = node ? excerptAround(searchableTextOf(node.node), term.trim()) : null
        setHiddenHit((before) =>
          before !== null && before.id === id && before.excerpt === excerpt ? before : { id, excerpt },
        )
      } else {
        setHiddenHit((before) => (before === null ? before : null))
      }
    }
    const schedule = () => {
      if (frame === 0) {
        frame = requestAnimationFrame(paint)
      }
    }
    scheduleRef.current = schedule
    const observer = new MutationObserver(schedule)
    observer.observe(tree, { childList: true, subtree: true, characterData: true })
    schedule()
    return () => {
      scheduleRef.current = null
      observer.disconnect()
      cancelAnimationFrame(frame)
      clearMarks(owner)
    }
  }, [wrapperRef, owner, term, hidden, cardId])

  useEffect(() => {
    scheduleRef.current?.()
  }, [currentId])

  const searched = normalizeQuery(term) !== ''
  const notFound = searched && hits.length === 0
  const note = searched && hiddenHit !== null && hiddenHit.id === currentId ? hiddenHit : null

  useEffect(() => {
    const tree = treeOf(wrapperRef.current)
    const wrapper = wrapperRef.current
    if (note === null || tree === null || wrapper === null) {
      setNotePlace(null)
      return
    }
    let frame = 0
    const place = () => {
      frame = 0
      const row = rowElementOf(tree, note.id)
      const wrapperBox = wrapper.getBoundingClientRect()
      const floor = (barRef.current?.getBoundingClientRect().bottom ?? wrapperBox.top) - wrapperBox.top + 6
      if (row === null) {
        setNotePlace(floor)
        return
      }
      const at = row.getBoundingClientRect().top - wrapperBox.top + 4
      setNotePlace(Math.max(floor, Math.min(at, wrapperBox.height - 96)))
    }
    const schedule = () => {
      if (frame === 0) {
        frame = requestAnimationFrame(place)
      }
    }
    place()
    tree.addEventListener('scroll', schedule, { passive: true })
    const observer = new MutationObserver(schedule)
    observer.observe(tree, { childList: true, subtree: true })
    return () => {
      tree.removeEventListener('scroll', schedule)
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [note, wrapperRef])

  const stepFromInput = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const state = {
      key: event.key,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
      isComposing: event.nativeEvent.isComposing,
    }
    let direction: 1 | -1 | null = null
    const action = findKeyAction(state)
    if (action === 'next') {
      direction = 1
    } else if (action === 'prev') {
      direction = -1
    } else if (
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !state.isComposing
    ) {
      direction = event.key === 'ArrowUp' ? -1 : 1
    }
    if (direction === null) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    move(direction)
  }

  return (
    <>
    <div
      ref={barRef}
      data-testid="history-search"
      hidden={hidden}
      className="bg-popover absolute top-2 right-3 z-10 flex max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-lg px-1.5 py-1 shadow-[var(--lift-1)] [&[hidden]]:hidden"
      onKeyDown={(event) => {
        const action = findKeyAction({
          key: event.key,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
          isComposing: event.nativeEvent.isComposing,
        })
        if (action === 'close') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <input
        ref={inputRef}
        data-testid="history-search-input"
        type="text"
        inputMode="search"
        enterKeyHint="search"
        autoComplete="off"
        spellCheck={false}
        aria-label="履歴を探す"
        placeholder="履歴を探す"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={stepFromInput}
        className="text-foreground placeholder:text-muted-foreground h-6 w-40 min-w-0 shrink bg-transparent px-1 text-xs outline-none"
      />
      <span
        data-testid="history-search-count"
        data-state={notFound ? 'none' : searched ? 'found' : 'idle'}
        role="status"
        className={`shrink-0 px-1 text-[11px] tabular-nums ${notFound ? 'text-amber-300' : 'text-muted-foreground'}`}
      >
        {notFound ? '見つかりません' : searched ? `${index >= 0 ? index + 1 : '–'} / ${hits.length}` : ''}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid="history-search-prev"
        aria-label="前の当たりへ（古いほう）"
        data-tip="前の当たりへ"
        data-tip-keys="Shift+Enter"
        disabled={hits.length === 0}
        onClick={() => move(-1)}
      >
        <ChevronGlyph direction="up" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid="history-search-next"
        aria-label="次の当たりへ（新しいほう）"
        data-tip="次の当たりへ"
        data-tip-keys="Enter"
        disabled={hits.length === 0}
        onClick={() => move(1)}
      >
        <ChevronGlyph direction="down" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid="history-search-close"
        aria-label="探すのをやめる"
        data-tip="探すのをやめる"
        data-tip-keys="Esc"
        onClick={onClose}
      >
        <CloseGlyph />
      </Button>
    </div>
    {note !== null && notePlace !== null && !hidden && (
      <div
        data-testid="history-search-hidden-hit"
        role="status"
        style={{ top: notePlace }}
        className="bg-popover text-muted-foreground absolute right-3 left-3 z-10 flex flex-col gap-0.5 rounded-lg px-2.5 py-1.5 text-xs shadow-[var(--lift-1)] sm:left-auto sm:max-w-[min(24rem,calc(100%-1.5rem))]"
      >
        <span className="text-foreground">この行の、表示していない部分（リンク先など）に当たりました</span>
        {note.excerpt !== null && (
          <span data-testid="history-search-hidden-hit-excerpt" className="wrap-anywhere">
            {note.excerpt}
          </span>
        )}
      </div>
    )}
    </>
  )
}
