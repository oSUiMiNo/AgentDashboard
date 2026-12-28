/**
 * 送ったがまだ届いていない並びの覚え。`window`・React・ストアは読まない。
 *
 * 1歩動かす操作は「いまの並び」から次を作るので、知らせが届く前にもう一度押すと、
 * 届いた並びを土台にしたのでは同じ1歩をもう一度送ることになる。
 */

export const sameOrder = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, at) => value === b[at])

export class SentOrders {
  private sent: (readonly string[])[] = []
  private base: readonly string[] = []

  /** 次の1歩の土台。`current` は届いている並び */
  from(current: readonly string[]): readonly string[] {
    const arrived = this.sent.findIndex((order) => sameOrder(order, current))
    if (arrived >= 0) this.sent.splice(0, arrived + 1)
    else if (!sameOrder(this.base, current)) this.sent = []
    this.base = current
    return this.sent.at(-1) ?? current
  }

  /** 送った並びを覚える */
  push(next: readonly string[]): void {
    this.sent.push(next)
  }

  /** 断られた。覚えを捨てる */
  forget(): void {
    this.sent = []
  }
}
