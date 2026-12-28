const MIB = 1024 * 1024

const 貼り1回の待ち = 5_000

export function 控えを持つ長さ(基本ミリ秒: number, 合計バイト: number, 貼る回数 = 0): number {
  return 基本ミリ秒 + Math.min(60_000, Math.floor(合計バイト / MIB) * 100) + 貼る回数 * 貼り1回の待ち
}
