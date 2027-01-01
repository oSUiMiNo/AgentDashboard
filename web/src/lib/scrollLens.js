/**
 * スクロールのつまみの見た目：後ろの映像を曲げる、透明な「場」。
 *
 * 面も枠も持たない。`backdrop-filter: url(#…)` の変位（feDisplacementMap）で後ろの画素を
 * 数 px 動かし、その上に細い光の糸を重ねる。糸は何も無い地の上でつまみの在りかを示す。
 *
 * 画面（`overlayScroll.ts`）と、ファイルのプレビューへ継ぐ係（`preview_scroll.js`）が
 * **同じこの1ファイル**を使う。プレビューの側は `export ` を外してそのまま埋め込むので、
 * 他のファイルを import しない・書き出しはこの関数1つだけにする。
 */
export function createScrollLens(doc) {
  const SVG = 'http://www.w3.org/2000/svg'
  const 幅 = 60
  const 芯 = 12
  const 外 = 8
  const 先 = 18
  const 周期 = 128
  // 糸は、つかめる所（端から1〜11px）の中で揺れる。外へ出すと、見えている糸をつかんでも動かない
  const 糸の芯 = 6
  const 糸の揺れ = 4.4
  const 曲げ = 4.6
  const レンズの割合 = 0.6
  const 一周 = Math.PI * 2
  const 細かさ = 2
  let 番 = 0
  let 定義 = null
  const 絵 = {}

  const 寄せ = (t) => {
    const u = Math.min(1, Math.max(0, t))
    return u * u * u * (u * (u * 6 - 15) + 10)
  }
  const 横の端 = (x) => {
    const c = 幅 - 芯
    return Math.min(1, x < c ? (c - x) / c : (x - c) / 芯)
  }
  /** レンズの傾き。(1 - a²)² の、横の向きの傾き */
  const レンズの傾き = (x) => {
    const a = 横の端(x)
    return (4 * a * (1 - a * a)) / (x < 幅 - 芯 ? 幅 - 芯 : -芯)
  }

  /** 縦のつまみの絵を描く。横のつまみは、縦と横を入れ替えた同じ絵。点 は、その画素の色を 色[q] から書く */
  function 描く(横向き, w, h, 点) {
    const c = doc.createElement('canvas')
    c.width = 横向き ? h : w
    c.height = 横向き ? w : h
    const g = c.getContext('2d', { willReadFrequently: true })
    if (!g) return ''
    const im = g.createImageData(c.width, c.height)
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) 点(x, y, im.data, (横向き ? x * h + y : y * w + x) * 4)
    }
    g.putImageData(im, 0, 0)
    return c.toDataURL()
  }

  /** 波の傾き（1px ごと）と、その最大。行ごとに決まる分を先に出し、画素では余弦3つだけにする */
  function 波の傾き() {
    const 値 = new Float32Array(幅 * 周期 * 2)
    const k = 一周 / 周期
    let 山 = 1e-4
    for (let y = 0, q = 0; y < 周期; y += 1) {
      const t = (y + 0.5) * k
      const 甲 = 3 * t + 0.9 * Math.sin(2 * t)
      const 乙 = 5 * t + 1.1 * Math.sin(t + 0.6)
      const 甲の坂 = 0.5 * k * (3 + 1.8 * Math.cos(2 * t))
      const 乙の坂 = 0.33 * k * (5 + 1.1 * Math.cos(t + 0.6))
      for (let i = 0; i < 幅; i += 1, q += 2) {
        const x = i + 0.5
        const a = Math.cos(甲 + x * 0.16)
        const b = Math.cos(乙 - x * 0.21)
        const c = Math.cos(2 * t + 2 + x * 0.3)
        値[q] = 0.08 * a - 0.0693 * b + 0.075 * c
        値[q + 1] = 甲の坂 * a + 乙の坂 * b + 0.5 * k * c
        山 = Math.max(山, Math.hypot(値[q], 値[q + 1]))
      }
    }
    return { 値, 山 }
  }

  /** 3本の糸の明るさ。赤・緑・青を少しずつずらして、縁だけを虹色にする */
  function 糸の明るさ() {
    const w = 幅 * 細かさ
    const h = 周期 * 細かさ
    const 値 = new Float32Array(w * h * 3)
    const 届く = 14
    const 形 = Float32Array.from({ length: 届く * 32 + 1 }, (_, i) => {
      const d = i / 32
      return Math.exp((-d * d) / 0.605) + 0.16 * Math.exp((-d * d) / 18)
    })
    for (const [k, 位相, k2, 強さ] of [
      [1, 0, 1, 0.9],
      [1, 2.3, 2, 0.8],
      [2, 4.1, 1, 0.6],
    ]) {
      for (let j = 0; j < h; j += 1) {
        const t = ((j + 0.5) / h) * 一周
        const 中心 = 幅 - 糸の芯 + 糸の揺れ * Math.sin(k * t + 位相 + 0.5 * Math.sin(k2 * t + 位相 * 2))
        const 坂 = (糸の揺れ * Math.cos(k * t + 位相) * k * 一周) / 周期
        const 細り = 1 / Math.sqrt(1 + 坂 * 坂)
        const 明るさ = 強さ * (0.55 + 0.45 * Math.sin(k2 * t + 位相 * 1.7))
        for (let i = Math.max(0, Math.floor((中心 - 届く) * 細かさ)); i < w; i += 1) {
          for (let c = 0; c < 3; c += 1) {
            const d = Math.abs((i + 0.5) / 細かさ + (c - 1) * 0.35 - 中心) * 細り
            if (d < 届く) 値[(j * w + i) * 3 + c] += 明るさ * 形[Math.round(d * 32)]
          }
        }
      }
    }
    return 値
  }

  function 絵を用意する(横向き) {
    const 鍵 = 横向き ? 'x' : 'y'
    if (絵[鍵]) return 絵[鍵]
    const 変位 = (色, q, dx, dy) => {
      色[q + (横向き ? 1 : 0)] = Math.round(127.5 + 127.5 * dx)
      色[q + (横向き ? 0 : 1)] = Math.round(127.5 + 127.5 * dy)
      色[q + 2] = 128
      色[q + 3] = 255
    }
    const 端 = (向き) => (_, y, 色, q) => {
      色[q] = 色[q + 1] = 色[q + 2] = 128
      色[q + 3] = Math.round(255 * 向き(寄せ((y + 0.5) / 細かさ / 先)))
    }
    const w = 幅 * 細かさ
    let レンズの山 = 1e-4
    for (let x = 0.5; x < 幅; x += 1) レンズの山 = Math.max(レンズの山, Math.abs(レンズの傾き(x)))
    const 波 = 波の傾き()
    const 糸 = 糸の明るさ()
    絵[鍵] = {
      レンズ: 描く(横向き, w, 1, (x, _, 色, q) => 変位(色, q, -レンズの傾き((x + 0.5) / 細かさ) / レンズの山, 0)),
      波: 描く(横向き, 幅, 周期, (x, y, 色, q) => {
        const a = 横の端(x + 0.5)
        const e = Math.pow(1 - a * a, 1.5) / 波.山
        const i = (y * 幅 + x) * 2
        変位(色, q, 波.値[i] * e, 波.値[i + 1] * e)
      }),
      頭: 描く(横向き, 1, 先 * 細かさ, 端((t) => 1 - t)),
      尾: 描く(横向き, 1, 先 * 細かさ, 端((t) => t)),
      光: 描く(横向き, w, 周期 * 細かさ, (x, y, 色, q) => {
        const i = (y * w + x) * 3
        const m = Math.max(糸[i], 糸[i + 1], 糸[i + 2], 1e-4)
        for (let c = 0; c < 3; c += 1) 色[q + c] = (255 * 糸[i + c]) / m
        色[q + 3] = 255 * Math.min(1, m * 0.38)
      }),
      影: 描く(横向き, w, 周期 * 細かさ, (x, y, 色, q) => {
        色[q + 3] = 255 * Math.min(1, 糸[(y * w + x) * 3 + 1] * 0.14)
      }),
    }
    return 絵[鍵]
  }

  function 定義の場所() {
    if (定義 && 定義.isConnected) return 定義
    const svg = doc.createElementNS(SVG, 'svg')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('width', '0')
    svg.setAttribute('height', '0')
    svg.setAttribute(
      'style',
      'position:absolute!important;width:0!important;height:0!important;overflow:hidden!important;pointer-events:none!important',
    )
    ;(doc.body || doc.documentElement).appendChild(svg)
    定義 = svg
    return svg
  }

  const 様 = (el, 組) => {
    for (const k in 組) el.style.setProperty(k, 組[k], 'important')
  }

  /**
   * つまみ（つかむ所。見た目は無い）の中へ、曲げる場と光を1組入れる。
   *
   * 画面の上の倍率（画面の細かさ × 枠の縮小）が1を下回ると、ブラウザは後ろの絵を足りない
   * 大きさで渡し、場の端に離れた所の字が混ざる。中を 1/倍 の寸法で作って拡大し、1を下回らせない。
   * 枠の縮小は中から分からないので、縮めて見せる所（ファイルのプレビュー）は 決めた倍 を渡す。
   * いつも拡大しないのは、拡大した場が途中で切り取られると、ブラウザが後ろの絵の位置を間違えるため
   */
  function attach(つまみ, 軸, 決めた倍) {
    const 横向き = 軸 === 'x'
    const p = 絵を用意する(横向き)
    const id = `ad-scroll-lens-${(番 += 1)}`
    const f = doc.createElementNS(SVG, 'filter')
    f.id = id
    const 太さ = 横向き ? 'height' : 'width'
    const 長さ = 横向き ? 'width' : 'height'
    const 進む = 横向き ? 'x' : 'y'
    const 部品 = (名, 属性) => {
      const el = doc.createElementNS(SVG, 名)
      for (const k in 属性) el.setAttribute(k, 属性[k])
      return el
    }
    for (const [k, v] of [
      ['x', '0'],
      ['y', '0'],
      ['width', '100%'],
      ['height', '100%'],
      ['primitiveUnits', 'userSpaceOnUse'],
      ['color-interpolation-filters', 'sRGB'],
    ]) {
      f.setAttribute(k, v)
    }
    const 絵の部品 = (href, result) => 部品('feImage', { href, x: 0, y: 0, preserveAspectRatio: 'none', result })
    const レンズ図 = 絵の部品(p.レンズ, 'l')
    const 波図 = 絵の部品(p.波, 'w')
    const 敷く = 部品('feTile', { in: 'w', x: 0, y: 0, result: 'ww' })
    const 混ぜる = 部品('feComposite', {
      in: 'l',
      in2: 'ww',
      operator: 'arithmetic',
      k1: 0,
      k2: レンズの割合,
      k3: 1 - レンズの割合,
      k4: 0,
      result: 'm',
    })
    const 頭図 = 絵の部品(p.頭, 'h')
    const 尾図 = 絵の部品(p.尾, 't')
    const 重ねる = 部品('feMerge', { result: 'map' })
    for (const n of ['m', 'h', 't']) 重ねる.appendChild(部品('feMergeNode', { in: n }))
    // 変位は画素を補間しない。少し違う強さで2回曲げて平均し、字の縁のぎざつきをならす
    const 曲げる = [0, 1].map((i) =>
      部品('feDisplacementMap', {
        in: 'SourceGraphic',
        in2: 'map',
        scale: 0,
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result: `d${i}`,
      }),
    )
    const ならす = 部品('feComposite', { in: 'd0', in2: 'd1', operator: 'arithmetic', k1: 0, k2: 0.5, k3: 0.5, k4: 0 })
    for (const el of [レンズ図, 波図, 敷く, 混ぜる, 頭図, 尾図, 重ねる, ...曲げる, ならす]) f.appendChild(el)
    定義の場所().appendChild(f)

    const 場 = doc.createElement('ad-scroll-lens')
    const 糸 = doc.createElement('ad-scroll-light')
    様(場, {
      all: 'initial',
      display: 'block',
      position: 'absolute',
      [横向き ? 'bottom' : 'right']: '-1px',
      'transform-origin': 横向き ? '0 100%' : '100% 0',
      'pointer-events': 'none',
      '-webkit-backdrop-filter': `url(#${id})`,
      'backdrop-filter': `url(#${id})`,
      opacity: '0',
    })
    様(糸, {
      all: 'initial',
      display: 'block',
      position: 'absolute',
      inset: '0',
      'pointer-events': 'none',
      'background-image': `url(${p.光}),url(${p.影})`,
    })
    場.appendChild(糸)
    つまみ.appendChild(場)

    // 場が枠や窓の端で切られると、ブラウザは離れた所の絵を写す。切られている間は曲げず、糸だけにする。
    // プレビューの中からは外の枠が見えないので、位置の計算ではなくブラウザに聞く
    let 切れている = false
    const 見張り =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(
            (便り) => {
              const { boundingClientRect: 全, intersectionRect: 出 } = 便り[便り.length - 1]
              if (全.width < 1 || 全.height < 1) return
              const 今 = 全.width - 出.width > 0.75 || 全.height - 出.height > 0.75
              if (今 === 切れている) return
              切れている = 今
              const 値 = 今 ? 'none' : `url(#${id})`
              様(場, { '-webkit-backdrop-filter': 値, 'backdrop-filter': 値 })
            },
            { threshold: Array.from({ length: 51 }, (_, i) => 0.5 + i / 100) },
          )
        : null
    見張り?.observe(場)

    let 倍 = 0
    let 太 = 0
    let 前 = {}
    const 内 = (px) => px / 倍
    const 変わった = (k, v) => {
      if (前[k] === v) return false
      前[k] = v
      return true
    }
    const 寸法を決める = (広さ) => {
      const 要る = 決めた倍 || Math.max(1, 1 / (doc.defaultView?.devicePixelRatio || 1))
      const 入る = Math.min(幅, Math.max(芯 * 2, 広さ))
      if (要る === 倍 && 入る === 太) return
      倍 = 要る
      太 = 入る
      前 = {}
      for (const el of [レンズ図, 波図, 敷く, 頭図, 尾図]) el.setAttribute(太さ, 内(太))
      波図.setAttribute(長さ, 内(周期))
      for (const el of [頭図, 尾図]) el.setAttribute(長さ, 内(先))
      const 端 = `linear-gradient(${横向き ? 'to right' : 'to bottom'},transparent,#000 ${内(先)}px,#000 calc(100% - ${内(先)}px),transparent)`
      様(場, { [太さ]: `${内(太)}px`, transform: 倍 === 1 ? 'none' : `scale(${倍})` })
      様(糸, {
        // 薄い箱でも糸は縮めない（縮めると、つかめる幅から外れる）。箱の端にそろえて、余りを切る
        'background-size': 横向き ? `${内(周期)}px ${内(幅)}px` : `${内(幅)}px ${内(周期)}px`,
        [横向き ? 'background-position-y' : 'background-position-x']: '100%',
        '-webkit-mask-image': 端,
        'mask-image': 端,
      })
    }
    return {
      el: 場,
      /**
       * 長さ：つまみの長さ / 手前・奥：つまみの両端から外へ延ばしてよい量（px） /
       * 広さ：つまみのある端から、箱の向かいの端まで（px） /
       * 流れ：波と糸を送る量（px） / 強さ：曲げの倍率 / 光：糸の明るさ / 濃さ：全体の出具合
       */
      update({ 長さ: 長, 手前 = 外, 奥 = 外, 広さ = 幅, 流れ, 強さ, 光: 明, 濃さ }) {
        寸法を決める(広さ)
        const 始め = -Math.min(外, 手前)
        const 全 = Math.max(0, 長 + Math.min(外, 奥) - 始め)
        if (変わった('始め', 始め)) 様(場, { [横向き ? 'left' : 'top']: `${始め}px` })
        if (変わった('全', 全)) {
          様(場, { [長さ]: `${内(全)}px` })
          レンズ図.setAttribute(長さ, 内(全))
          敷く.setAttribute(長さ, 内(全))
          尾図.setAttribute(進む, 内(全 - 先))
        }
        const ずれ = Math.round((((流れ % 周期) + 周期) % 周期) * 4) / 4
        if (変わった('ずれ', ずれ)) {
          波図.setAttribute(進む, 内(ずれ))
          様(糸, { [横向き ? 'background-position-x' : 'background-position-y']: `${内(ずれ)}px` })
        }
        const s = Math.round(曲げ * 2 * 強さ * 20) / 20
        if (変わった('s', s)) {
          曲げる[0].setAttribute('scale', 内(s * 0.9))
          曲げる[1].setAttribute('scale', 内(s * 1.1))
        }
        if (変わった('明', Math.round(明 * 50) / 50)) 様(糸, { opacity: String(前.明) })
        if (変わった('濃', Math.round(濃さ * 50) / 50)) 様(場, { opacity: String(前.濃) })
      },
      remove() {
        見張り?.disconnect()
        f.remove()
        場.remove()
      },
    }
  }

  return {
    attach,
    /** 絵を先に用意する。最初に送った瞬間に作ると、そのコマが遅れる */
    prepare(軸) {
      絵を用意する(軸 === 'x')
    },
  }
}
