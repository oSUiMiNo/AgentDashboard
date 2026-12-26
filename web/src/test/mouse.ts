import { fireEvent } from '@testing-library/react'

export function moveMouse(target: Element, by: number) {
  const event = new MouseEvent('mousemove', { bubbles: true, cancelable: true })
  Object.defineProperties(event, { movementX: { value: by }, movementY: { value: 0 } })
  fireEvent(target, event)
}
