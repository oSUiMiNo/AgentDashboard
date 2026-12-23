const 受ける上限 = 8 * 1024 * 1024

export function osc52Text(data: string): string | null {
  const 区切り = data.indexOf(';')
  if (区切り < 0) {
    return null
  }
  const 中身 = data.slice(区切り + 1)
  if (中身 === '' || 中身 === '?' || 中身.length > 受ける上限) {
    return null
  }
  try {
    const 生 = atob(中身)
    const バイト = Uint8Array.from(生, (字) => 字.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true }).decode(バイト)
  } catch {
    return null
  }
}

export function 利用者が触った直後(): boolean {
  const 合図 = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation
  if (合図 !== undefined) {
    return 合図.isActive
  }
  return document.hasFocus()
}

const 離した直後とみなす時間 = 5_000
const 頼んだとみなす時間 = 15_000

let 最後に触ったカード: string | null = null
let 触った時刻 = -Infinity
let 離した時刻 = -Infinity
let 見張っている = false

function 触った所を覚える(event: Event) {
  const 的 = event.target instanceof Element ? event.target.closest('[data-card-id]') : null
  最後に触ったカード = 的?.getAttribute('data-card-id') ?? null
  触った時刻 = performance.now()
  離した時刻 = -Infinity
}

function 離した時を覚える() {
  触った時刻 = performance.now()
  離した時刻 = 触った時刻
}

export function 触った所を見張る() {
  if (見張っている) {
    return
  }
  見張っている = true
  document.addEventListener('keydown', 触った所を覚える, true)
  document.addEventListener('pointerdown', 触った所を覚える, true)
  document.addEventListener('pointerup', 離した時を覚える, true)
}

export type コピーの扱い = 'write' | 'ask' | 'ignore'

export function コピーの合図の扱い(cardId: string): コピーの扱い {
  if (最後に触ったカード !== cardId || !document.hasFocus()) {
    return 'ignore'
  }
  const いま = performance.now()
  if (利用者が触った直後() || いま - 離した時刻 <= 離した直後とみなす時間) {
    return 'write'
  }
  return いま - 触った時刻 <= 頼んだとみなす時間 ? 'ask' : 'ignore'
}
