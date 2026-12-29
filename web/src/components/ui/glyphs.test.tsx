import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import {
  ArrowUpGlyph,
  BellGlyph,
  BranchGlyph,
  ChevronGlyph,
  CloseGlyph,
  CopyGlyph,
  EditorOutGlyph,
  ExternalLinkGlyph,
  FolderOutGlyph,
  GearGlyph,
  GroupGlyph,
  InfoGlyph,
  KeyboardGlyph,
  LanAddressGlyph,
  PencilGlyph,
  PlusGlyph,
  PowerGlyph,
  SendGlyph,
  TrashGlyph,
} from '@/components/ui/glyphs'

/**
 * 印の作法を数で固定する（細かい修正 設計§2-2）。
 *
 * **1つでも作法から外れると、同じ画面に2つの流儀が並ぶ。** 線の太さと `viewBox` を
 * 自分で握っているのは `DESIGN.md` の寸法と揃えるためなので、揃っていないものが
 * 混ざった時点でその理由が消える。
 */
const 印 = {
  PowerGlyph: <PowerGlyph />,
  TrashGlyph: <TrashGlyph />,
  PencilGlyph: <PencilGlyph />,
  ChevronGlyph: <ChevronGlyph direction="up" />,
  CloseGlyph: <CloseGlyph />,
  ExternalLinkGlyph: <ExternalLinkGlyph />,
  GearGlyph: <GearGlyph />,
  SendGlyph: <SendGlyph />,
  CopyGlyph: <CopyGlyph />,
  LanAddressGlyph: <LanAddressGlyph />,
  BellGlyph: <BellGlyph />,
  PlusGlyph: <PlusGlyph />,
  KeyboardGlyph: <KeyboardGlyph />,
  ArrowUpGlyph: <ArrowUpGlyph />,
  FolderOutGlyph: <FolderOutGlyph />,
  EditorOutGlyph: <EditorOutGlyph />,
  BranchGlyph: <BranchGlyph />,
  InfoGlyph: <InfoGlyph />,
  GroupGlyph: <GroupGlyph />,
}

/**
 * 太さが 2 でない印と、その理由。
 *
 * **`DESIGN.md` §18.2 の下限は型で分かれている。** 外形が意味を持つ「面型」は塗り面積、
 * **記号そのものが意味を持つ「記号型」は線の太さがグリッドの 1/8 以上**（24 なら 3px）。
 * 矢印は記号型なので、**3 は破りではなく下限を満たしている側**である。
 *
 * **この表に無いものが 2 から外れたら落ちる。** 例外を1つ許した瞬間に、なし崩しで
 * 太さがばらつくのを防ぐため、**外れてよいものを名指しで持つ**。
 */
const 太さの例外: Readonly<Record<string, string>> = {
  ArrowUpGlyph: '3',
}

describe('印の作法', () => {
  it('19 そろっている', () => {
    // 既存4つ＋フェーズ1の5つ＋`PlusGlyph`＋`KeyboardGlyph`＋`ArrowUpGlyph`
    // ＋`ExternalLinkGlyph`＋`LanAddressGlyph`。
    // **`KeyboardGlyph` はここへ足し忘れられていた**（コミットはされていたが、
    // 表に無いので作法の見張りから外れていた）。**`LanAddressGlyph` も同じ形で
    // 漏れていた**ので、`ExternalLinkGlyph` を足すついでに拾った。
    //
    // **`ArrowUpGlyph` は、フェーズ1の「上向き矢印は足さない」を覆したもの**——
    // 山形は「前へ／後ろへ」の意味に取ってあり、**階層を1つ上がる**には足りず、
    // 実物では細い `^` がパスの文字に紛れていた（2026-09-05 の指定）
    //
    // ＋`FolderOutGlyph`・`EditorOutGlyph`（エクスプローラ・VSCode で開く。
    // サイドバーにエクスプローラで開くボタンが欲しい 設計§7-3）＋`BranchGlyph`＋`InfoGlyph`
    expect(Object.keys(印)).toHaveLength(19)
  })

  it.each(Object.entries(印))('%s が作法どおりに描かれている', (_name, node) => {
    const { container } = render(node)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    // 24 のグリッド。ここが揃っていないと、同じ大きさで並べても線の太さが揃わない
    expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24')
    // 色は継承させる（塗らない）
    expect(svg?.getAttribute('fill')).toBe('none')
    expect(svg?.getAttribute('stroke')).toBe('currentColor')
    // `DESIGN.md` §18.2 の下限。小さく置いても消えない太さ。
    // **例外は名指しで持つ**（上の `太さの例外`）
    expect(svg?.getAttribute('stroke-width')).toBe(太さの例外[_name] ?? '2')
    expect(svg?.getAttribute('stroke-linecap')).toBe('round')
    expect(svg?.getAttribute('stroke-linejoin')).toBe('round')
    // 大きさは外から当てる。ここで固定すると器の中で泳ぐ
    expect(svg?.getAttribute('width')).toBeNull()
    expect(svg?.getAttribute('height')).toBeNull()
    // 言葉は呼ぶ側の `aria-label` と `data-tip` に残す
    expect(svg?.getAttribute('aria-hidden')).not.toBeNull()
  })

  it('VSCode の印の抜きは、並べても互いの mask を指さない', () => {
    // サイドバーではボタンと行末の印で同じ画面に何個も並ぶ。`id` が重なると、
    // 先に置かれた印の mask を後の印が借り、片方が消えても気づけない
    const { container } = render(
      <>
        <EditorOutGlyph />
        <EditorOutGlyph />
      </>,
    )
    const ids = [...container.querySelectorAll('mask')].map((mask) => mask.getAttribute('id'))
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    for (const svg of container.querySelectorAll('svg')) {
      const id = svg.querySelector('mask')?.getAttribute('id')
      expect(svg.querySelector('rect[mask]')?.getAttribute('mask')).toBe(`url(#${id})`)
    }
  })

  it('VSCode の印の窓は升目の 70% 以上で、下端がエクスプローラの印とそろう', () => {
    // `DESIGN.md` §18.2 の主役の下限（24 の 70%＝16.8）。15 だった版は再判定で落ちた
    const { container } = render(<EditorOutGlyph />)
    const 窓 = container.querySelector('rect[mask]')
    const 幅 = Number(窓?.getAttribute('width'))
    expect(幅, '窓の幅が升目の 70% 以上').toBeGreaterThanOrEqual(24 * 0.7)
    expect(Number(窓?.getAttribute('y')) + Number(窓?.getAttribute('height'))).toBe(22)
    const フォルダ = render(<FolderOutGlyph />).container.querySelector('path[fill]')
    // フォルダの形は「左の辺の上端 y から 12 下が下端」（始点 → 体の右の辺 v7 → 角 2 → 左の辺 → 始点）
    expect(フォルダ?.getAttribute('d')?.startsWith('M2 10'), 'フォルダの下端が 22（始点が y=10）').toBe(true)
  })

  it('大きさは className でしか変わらない', () => {
    const { container } = render(<CopyGlyph className="size-3.5" />)
    expect(container.querySelector('svg')?.getAttribute('class')).toBe('size-3.5')
  })

  it('山形は4方向とも、同じ絵を回して作る', () => {
    // 向きごとに別の `path` を書くと、片方だけ直されて形が割れる
    const d = new Set<string>()
    const rotate: string[] = []
    for (const direction of ['up', 'right', 'down', 'left'] as const) {
      const { container } = render(<ChevronGlyph direction={direction} />)
      const path = container.querySelector('path')
      d.add(path?.getAttribute('d') ?? '')
      rotate.push(path?.getAttribute('transform') ?? '')
    }
    expect(d.size, '4方向で d が1種類であること').toBe(1)
    expect(rotate).toEqual([
      'rotate(0 12 12)',
      'rotate(90 12 12)',
      'rotate(180 12 12)',
      'rotate(270 12 12)',
    ])
  })

  it('✕ の手描きは、この1箇所しか無い', async () => {
    // **`GroupView` と `SessionView` に1文字違わず写されていた。** 片方だけ直されて
    // 同じ意味の印が2つの形になる前に寄せた（設計§2-2）
    const { readFileSync, readdirSync } = await import('node:fs')
    const { join, resolve } = await import('node:path')
    const 見つけた: string[] = []
    const 歩く = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        if (e.isDirectory()) {
          歩く(p)
        } else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
          if (readFileSync(p, 'utf8').includes('M18 6 6 18')) {
            見つけた.push(p)
          }
        }
      }
    }
    歩く(resolve(process.cwd(), 'src'))
    expect(見つけた).toHaveLength(1)
    expect(見つけた[0]).toMatch(/ui[/\\]glyphs\.tsx$/)
  })
})
