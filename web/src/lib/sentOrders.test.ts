import { describe, expect, it } from 'vitest'

import { sameOrder, SentOrders } from './sentOrders'

const start = ['a', 'b', 'c']

describe('送ったがまだ届いていない並び', () => {
  it('何も送っていなければ、届いている並びが土台', () => {
    expect(new SentOrders().from(start)).toEqual(start)
  })

  it('届く前に続けて送ると、最後に送った並びが土台', () => {
    const orders = new SentOrders()
    orders.from(start)
    orders.push(['b', 'a', 'c'])
    expect(orders.from(start)).toEqual(['b', 'a', 'c'])
    orders.push(['b', 'c', 'a'])
    expect(orders.from(start)).toEqual(['b', 'c', 'a'])
    orders.push(['c', 'b', 'a'])
    expect(orders.from(start)).toEqual(['c', 'b', 'a'])
  })

  it('途中の1回分だけ届いても、残りが土台', () => {
    const orders = new SentOrders()
    orders.from(start)
    orders.push(['b', 'a', 'c'])
    orders.push(['b', 'c', 'a'])
    expect(orders.from(['b', 'a', 'c'])).toEqual(['b', 'c', 'a'])
    expect(orders.from(['b', 'c', 'a'])).toEqual(['b', 'c', 'a'])
    // 全部届いた後は覚えが無いので、戻されればその並びが土台
    expect(orders.from(start)).toEqual(start)
  })

  it('ほかの変更が届いたら、覚えを全部捨てる', () => {
    const orders = new SentOrders()
    orders.from(start)
    orders.push(['b', 'a', 'c'])
    expect(orders.from(['a', 'c', 'b'])).toEqual(['a', 'c', 'b'])
    expect(orders.from(['a', 'c', 'b'])).toEqual(['a', 'c', 'b'])
  })

  it('断られたら、覚えを捨てる', () => {
    const orders = new SentOrders()
    orders.from(start)
    orders.push(['b', 'a', 'c'])
    orders.forget()
    expect(orders.from(start)).toEqual(start)
  })

  it('顔ぶれが変わったら、覚えを捨てる', () => {
    const orders = new SentOrders()
    orders.from(start)
    orders.push(['b', 'a', 'c'])
    expect(orders.from(['a', 'b', 'c', 'd'])).toEqual(['a', 'b', 'c', 'd'])
  })

  it('並びは中身と順で比べる', () => {
    expect(sameOrder(['a', 'b'], ['a', 'b'])).toBe(true)
    expect(sameOrder(['a', 'b'], ['b', 'a'])).toBe(false)
    expect(sameOrder(['a'], ['a', 'b'])).toBe(false)
  })
})
