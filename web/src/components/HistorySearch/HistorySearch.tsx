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
import { clearMarks, bringRangeIntoView, currentMarkOf, rowIdOfRange, setMarks } from '@/lib/historyMarks'
import {
  createEntryCache,
  findHits,
  isHistoryFindShortcut,
  nextJumpNonce,
  normalizeQuery,
  stepIndex,
} from '@/lib/historySearch'
import { findKeyAction } from '@/lib/keys'
import type { CardId, NodeId } from '@/lib/protocol'
import { revealNode } from '@/stores/historyReveal'
import { getNodes, useNodesVersion } from '@/stores/transcript'

const DEBOUNCE_MS = 150

let lastTouched: HTMLElement | null = null

function treeOf(wrapper: HTMLElement | null): HTMLElement | null {
  return wrapper?.querySelector<HTMLElement>('[data-testid="transcript-tree"]') ?? null
}

function visibleBand(tree: HTMLElement): { top: number; bottom: number } {
  const box = tree.getBoundingClientRect()
  const inset = parseFloat(getComputedStyle(tree).getPropertyValue('--overlay-scroll-bottom-inset')) || 0
  return { top: box.top + 8, bottom: box.bottom - inset - 8 }
}

interface Props {
  cardId: CardId
  wrapperRef: RefObject<HTMLDivElement | null>
  enabled: boolean
  hidden?: boolean
  open: boolean
  focusSignal: number
  onOpen: () => void
  onClose: () => void
  onJump: (jump: TranscriptJump) => void
}

export function HistorySearch({ cardId, wrapperRef, enabled, hidden = false, open, focusSignal, onOpen, onClose, onJump }: Props) {
  const latest = useRef({ enabled, onOpen })
  latest.current = { enabled, onOpen }

  useEffect(() => {
    const wrapper = wrapperRef.current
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
  }, [wrapperRef])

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
}: Pick<Props, 'cardId' | 'wrapperRef' | 'focusSignal' | 'onClose' | 'onJump'> & { hidden: boolean }) {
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
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const id = setTimeout(() => setTerm(query), DEBOUNCE_MS)
    return () => clearTimeout(id)
  }, [query])

  useEffect(() => {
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
      onJumpRef.current({
        nodeId: id,
        nonce: nextJumpNonce(),
        refine: (box) => {
          const range = currentMarkOf(owner)
          if (!range || !range.startContainer.isConnected || rowIdOfRange(range) !== id) {
            return false
          }
          return bringRangeIntoView(range, box, visibleBand(box))
        },
      })
      return true
    },
    [cardId, owner],
  )

  useEffect(() => {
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
  }, [wrapperRef, owner, term, hidden])

  useEffect(() => {
    scheduleRef.current?.()
  }, [currentId])

  const searched = normalizeQuery(term) !== ''
  const notFound = searched && hits.length === 0

  return (
    <div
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
        if (action === null) {
          return
        }
        event.preventDefault()
        event.stopPropagation()
        if (action === 'close') {
          onClose()
        } else {
          move(action === 'next' ? 1 : -1)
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
        className="text-foreground placeholder:text-muted-foreground h-6 w-40 min-w-0 shrink bg-transparent px-1 text-xs outline-none"
      />
      <span
        data-testid="history-search-count"
        data-state={notFound ? 'none' : searched ? 'found' : 'idle'}
        role="status"
        title="1件は、1つの発言か1回のツール呼び出し"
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
        title="前の当たりへ（Shift+Enter）"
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
        title="次の当たりへ（Enter）"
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
        title="探すのをやめる（Esc）"
        onClick={onClose}
      >
        <CloseGlyph />
      </Button>
    </div>
  )
}
