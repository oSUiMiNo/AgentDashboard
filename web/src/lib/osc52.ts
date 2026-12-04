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
