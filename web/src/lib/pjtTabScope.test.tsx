import { render } from '@testing-library/react'
import { Activity, StrictMode, useEffect, useInsertionEffect, useRef } from 'react'
import { describe, expect, it, vi } from 'vitest'

import {
  PjtTabScopeProvider,
  useKeptEffect,
  useKeptLayoutEffect,
  useOnReveal,
  type PjtTabScope,
} from './pjtTabScope'

const 記録: string[] = []

function Probe({ dep = 'a' }: { dep?: string }) {
  useEffect(() => {
    記録.push('effect')
    return () => void 記録.push('effect-cleanup')
  }, [])
  useInsertionEffect(() => {
    記録.push('insertion')
    return () => void 記録.push('insertion-cleanup')
  }, [])
  useKeptEffect(() => {
    記録.push(`kept:${dep}`)
    return () => void 記録.push(`kept-cleanup:${dep}`)
  }, [dep])
  return <div>probe</div>
}

function Host({ visible, dep, alive = true }: { visible: boolean; dep?: string; alive?: boolean }) {
  const scope = useRef<PjtTabScope>({ hidden: false, portal: null })
  scope.current.hidden = !visible
  return (
    <PjtTabScopeProvider value={scope.current}>
      <Activity mode={visible ? 'visible' : 'hidden'}>
        {alive ? <Probe dep={dep} /> : null}
      </Activity>
    </PjtTabScopeProvider>
  )
}

function Fuda({ dep }: { dep: string }) {
  useInsertionEffect(() => {
    記録.push(`札:${dep}`)
    return () => void 記録.push(`札-cleanup:${dep}`)
  }, [dep])
  return null
}

function FudaHost({ visible, dep }: { visible: boolean; dep: string }) {
  return (
    <Activity mode={visible ? 'visible' : 'hidden'}>
      <Fuda dep={dep} />
    </Activity>
  )
}

function KeptProbe({ use }: { use: typeof useKeptEffect }) {
  use(() => {
    記録.push('kept')
    return () => void 記録.push('kept-cleanup')
  }, [])
  return null
}

function KeptHost({ use, visible, alive }: { use: typeof useKeptEffect; visible: boolean; alive: boolean }) {
  const scope = useRef<PjtTabScope>({ hidden: false, portal: null })
  scope.current.hidden = !visible
  return (
    <PjtTabScopeProvider value={scope.current}>
      <Activity mode={visible ? 'visible' : 'hidden'}>
        {alive ? <KeptProbe use={use} /> : null}
      </Activity>
    </PjtTabScopeProvider>
  )
}

const 後片付け = () => 記録.filter((one) => one.includes('cleanup'))
const 流す = () => new Promise<void>((resolve) => queueMicrotask(resolve))

describe('裏のタブでの effect', () => {
  it('素の effect は裏で畳まれ、insertion と kept は畳まれない', async () => {
    記録.length = 0
    const { rerender } = render(<Host visible />)
    rerender(<Host visible={false} />)
    await 流す()
    expect(後片付け()).toEqual(['effect-cleanup'])

    記録.length = 0
    rerender(<Host visible />)
    expect(記録).toEqual(['effect'])
  })

  it('insertion は裏でも依存の変化を追う（添付の札はこれで持つ）', () => {
    const { rerender } = render(<FudaHost visible dep="a" />)
    rerender(<FudaHost visible={false} dep="a" />)
    記録.length = 0
    rerender(<FudaHost visible={false} dep="b" />)
    expect(記録).toEqual(['札-cleanup:a', '札:b'])
  })

  it('裏で依存が変わったら、戻ったときに畳んで張り直す', () => {
    記録.length = 0
    const { rerender } = render(<Host visible dep="a" />)
    rerender(<Host visible={false} dep="a" />)
    rerender(<Host visible={false} dep="b" />)
    記録.length = 0
    rerender(<Host visible dep="b" />)
    expect(記録).toEqual(['effect', 'kept-cleanup:a', 'kept:b'])
  })

  it('裏に回ったまま外れたら畳む', async () => {
    記録.length = 0
    const { rerender } = render(<Host visible />)
    rerender(<Host visible={false} />)
    記録.length = 0
    rerender(<Host visible={false} alive={false} />)
    await 流す()
    expect(記録.sort()).toEqual(['insertion-cleanup', 'kept-cleanup:a'])
  })

  it('見えているまま外れたら、ふだんどおり畳む', async () => {
    記録.length = 0
    const { unmount } = render(<Host visible />)
    記録.length = 0
    unmount()
    await 流す()
    expect(記録.sort()).toEqual(['effect-cleanup', 'insertion-cleanup', 'kept-cleanup:a'])
  })
})

describe.each([
  ['useKeptEffect', useKeptEffect],
  ['useKeptLayoutEffect', useKeptLayoutEffect],
])('%s：外れるのが表裏の切り替えと同じ確定のとき', (_name, use) => {
  it('裏から戻るのと同時に外れても、ちょうど1回片付く', async () => {
    const { rerender, unmount } = render(<KeptHost use={use} visible alive />)
    rerender(<KeptHost use={use} visible={false} alive />)
    記録.length = 0
    rerender(<KeptHost use={use} visible alive={false} />)
    await 流す()
    unmount()
    await 流す()
    expect(記録).toEqual(['kept-cleanup'])
  })

  it('表から裏へ回るのと同時に外れても、ちょうど1回片付く', async () => {
    const { rerender, unmount } = render(<KeptHost use={use} visible alive />)
    記録.length = 0
    rerender(<KeptHost use={use} visible={false} alive={false} />)
    await 流す()
    unmount()
    await 流す()
    expect(記録).toEqual(['kept-cleanup'])
  })
})

describe('useOnReveal', () => {
  function Reveal({ back }: { back: () => void }) {
    useOnReveal(back)
    return null
  }

  function Host({ visible, back, alive = true }: { visible: boolean; back: () => void; alive?: boolean }) {
    const scope = useRef<PjtTabScope>({ hidden: false, portal: null })
    scope.current.hidden = !visible
    return (
      <PjtTabScopeProvider value={scope.current}>
        <Activity mode={visible ? 'visible' : 'hidden'}>{alive ? <Reveal back={back} /> : null}</Activity>
      </PjtTabScopeProvider>
    )
  }

  it('最初の組み立てでは呼ばず、裏から戻るたびに1回、最新の手を呼ぶ', () => {
    const 古い = vi.fn()
    const 新しい = vi.fn()
    const view = render(<Host visible back={古い} />, { wrapper: StrictMode })
    expect(古い).not.toHaveBeenCalled()

    view.rerender(<Host visible={false} back={古い} />)
    view.rerender(<Host visible={false} back={新しい} />)
    view.rerender(<Host visible back={新しい} />)
    expect(新しい).toHaveBeenCalledTimes(1)
    expect(古い).not.toHaveBeenCalled()

    view.rerender(<Host visible={false} back={新しい} />)
    view.rerender(<Host visible back={新しい} />)
    expect(新しい).toHaveBeenCalledTimes(2)
  })

  it('外れる時は呼ばない', () => {
    const back = vi.fn()
    const view = render(<Host visible back={back} />)
    view.rerender(<Host visible={false} back={back} />)
    view.rerender(<Host visible={false} back={back} alive={false} />)
    view.unmount()
    expect(back).not.toHaveBeenCalled()
  })
})
