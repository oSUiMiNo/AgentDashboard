/** 見出しを掴んで運ぶ配線（指は長押しから）。返る物は見出しの外側の要素へそのまま渡す。 */

import { useGrip } from '@/lib/useGrip'
import { useLongPress } from '@/lib/useLongPress'
import type { Bound } from '@/lib/useReorder'

export function useHeadingGrip(grab: Bound | undefined, enabled = true) {
  const grip = useGrip({
    enabled: grab !== undefined && enabled,
    when: (event) => (event.pointerType === 'mouse' ? 'move' : 'hold'),
    onGrab: (origin) => grab?.onGrab(origin),
    onMove: (point) => grab?.onMove(point),
    onDrop: () => grab?.onDrop(),
  })
  const press = useLongPress(grip.arm)

  return {
    style: { WebkitTouchCallout: 'none' as const },
    onPointerDown: (event: React.PointerEvent) => {
      grip.handlers.onPointerDown(event)
      press.start(event)
    },
    onPointerMove: press.move,
    onPointerUp: press.cancel,
    onPointerCancel: press.cancel,
    onLostPointerCapture: grip.handlers.onLostPointerCapture,
    onClickCapture: (event: React.MouseEvent) => {
      if (press.swallow()) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      grip.handlers.onClickCapture(event)
    },
    onContextMenu: (event: React.MouseEvent) => {
      if (press.touching()) event.preventDefault()
    },
  }
}
