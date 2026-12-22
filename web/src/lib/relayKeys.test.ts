import { describe, expect, it } from 'vitest'
import { arrowsBetween, relayKeyOf, textKeys } from './relayKeys'

const press = (key: string, mods: Partial<Record<'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey', boolean>> = {}) => ({
  key,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  ...mods,
})

describe('キーの送り分け', () => {
  it.each([
    ['ArrowUp', 'up'],
    ['ArrowDown', 'down'],
    ['ArrowLeft', 'left'],
    ['ArrowRight', 'right'],
    ['Enter', 'enter'],
    ['Escape', 'esc'],
    ['Tab', 'tab'],
    [' ', 'space'],
    ['Backspace', 'backspace'],
    ['Delete', 'delete'],
    ['Home', 'home'],
    ['End', 'end'],
    ['PageUp', 'pageup'],
    ['PageDown', 'pagedown'],
    ['s', 'text:s'],
    ['/', 'text:/'],
    ['あ', 'text:あ'],
    ['3', '3'],
    ['0', 'text:0'],
  ])('%s は %s を送る', (key, sent) => {
    expect(relayKeyOf(press(key), true)).toBe(sent)
  })

  it('Shift+Tab と Ctrl+英字', () => {
    expect(relayKeyOf(press('Tab', { shiftKey: true }), true)).toBe('shift+tab')
    expect(relayKeyOf(press('a', { ctrlKey: true }), true)).toBe('ctrl+a')
    expect(relayKeyOf(press('E', { ctrlKey: true }), true)).toBe('ctrl+e')
  })

  it.each(['c', 'd', 'z', 'r', 't', 'w', 'n', 'v'])('Ctrl+%s はブラウザに渡す', (key) => {
    expect(relayKeyOf(press(key, { ctrlKey: true }), true)).toBeNull()
  })

  it('修飾つきや機能キーはブラウザに渡す', () => {
    expect(relayKeyOf(press('a', { metaKey: true }), true)).toBeNull()
    expect(relayKeyOf(press('ArrowUp', { altKey: true }), true)).toBeNull()
    expect(relayKeyOf(press('C', { ctrlKey: true, shiftKey: true }), true)).toBeNull()
    expect(relayKeyOf(press('F5'), true)).toBeNull()
    expect(relayKeyOf(press('Shift'), true)).toBeNull()
    expect(relayKeyOf(press('-', { ctrlKey: true }), true)).toBeNull()
  })

  it('古いセッションホストには、前からあるキーだけを送る', () => {
    expect(relayKeyOf(press('ArrowUp'), false)).toBe('up')
    expect(relayKeyOf(press('2'), false)).toBe('2')
    expect(relayKeyOf(press('Tab'), false)).toBe('tab')
    for (const key of ['s', ' ', 'Home', 'Backspace']) expect(relayKeyOf(press(key), false)).toBeNull()
    expect(relayKeyOf(press('Tab', { shiftKey: true }), false)).toBeNull()
    expect(relayKeyOf(press('a', { ctrlKey: true }), false)).toBeNull()
  })

  it('確定した文字は、制御文字を落として64文字ずつ送る', () => {
    expect(textKeys('検索')).toEqual(['text:検索'])
    expect(textKeys('a\nb\u001b')).toEqual(['text:ab'])
    expect(textKeys('')).toEqual([])
    expect(textKeys('x'.repeat(70))).toEqual([`text:${'x'.repeat(64)}`, `text:${'x'.repeat(6)}`])
  })

  it('古い相手に行を選ばせるときは、差のぶんの矢印', () => {
    expect(arrowsBetween(4, 1)).toEqual(['up', 'up', 'up'])
    expect(arrowsBetween(1, 3)).toEqual(['down', 'down'])
    expect(arrowsBetween(2, 2)).toEqual([])
  })
})
