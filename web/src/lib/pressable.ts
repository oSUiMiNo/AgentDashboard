import type { MouseEvent } from 'react'

export function pressable(run: () => void) {
  return {
    onMouseDown: (event: MouseEvent) => {
      event.preventDefault()
      if (event.button === 0) run()
    },
    onClick: (event: MouseEvent) => {
      if (event.detail === 0) run()
    },
  }
}
