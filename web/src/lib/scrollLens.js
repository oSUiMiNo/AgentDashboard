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
  const 糸の幅 = 7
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
  const レンズ = (x) => {
    const a = 横の端(x)
    return (1 - a * a) * (1 - a * a)
  }
  const 波 = (x, y) => {
    const t = (y / 周期) * 一周
    return (
      0.5 * Math.sin(3 * t + x * 0.16 + 0.9 * Math.sin(2 * t)) +
      0.33 * Math.sin(5 * t - x * 0.21 + 1.1 * Math.sin(t + 0.6)) +
      0.25 * Math.sin(2 * t + x * 0.3 + 2)
    )
  }
  const 傾き = (f, x, y) => [f(x + 0.5, y) - f(x - 0.5, y), f(x, y + 0.5) - f(x, y - 0.5)]

  /** 縦のつまみの絵を描く。横のつまみは、縦と横（と変位の向き）を入れ替えた同じ絵 */
  function 描く(横向き, w, h, 点) {
    const c = doc.createElement('canvas')
    c.width = (横向き ? h : w) * 細かさ
    c.height = (横向き ? w : h) * 細かさ
    const g = c.getContext('2d')
    if (!g) return ''
    const im = g.createImageData(c.width, c.height)
    for (let q = 0, j = 0; j < c.height; j += 1) {
      for (let i = 0; i < c.width; i += 1, q += 4) {
        const u = (i + 0.5) / 細かさ
        const v = (j + 0.5) / 細かさ
        const p = 横向き ? 点(v, u) : 点(u, v)
        im.data[q] = p[0]
        im.data[q + 1] = p[1]
        im.data[q + 2] = p[2]
        im.data[q + 3] = p[3]
      }
    }
    g.putImageData(im, 0, 0)
    return c.toDataURL()
  }

  function 絵を用意する(横向き) {
    const 鍵 = 横向き ? 'x' : 'y'
    if (絵[鍵]) return 絵[鍵]
    const 変位 = (dx, dy) => {
      const a = Math.round(127.5 + 127.5 * dx)
      const b = Math.round(127.5 + 127.5 * dy)
      return 横向き ? [b, a, 128, 255] : [a, b, 128, 255]
    }
    let 山 = 1e-4
    let 波の山 = 1e-4
    for (let x = 0; x < 幅; x += 1) {
      山 = Math.max(山, Math.abs(傾き(レンズ, x, 0)[0]))
      for (let y = 0; y < 周期; y += 1) 波の山 = Math.max(波の山, Math.hypot(...傾き(波, x, y)))
    }
    const 糸 = [
      [1, 0, 1, 0.9],
      [1, 2.3, 2, 0.8],
      [2, 4.1, 1, 0.6],
    ]
    const 光 = (x, y) => {
      const t = (y / 周期) * 一周
      const r = 糸の幅 * 0.72
      let v = 0
      for (const [k, 位相, k2, 強さ] of 糸) {
        const 中心 = 幅 - 芯 + r * Math.sin(k * t + 位相 + 0.5 * Math.sin(k2 * t + 位相 * 2))
        const 坂 = (r * Math.cos(k * t + 位相) * k * 一周) / 周期
        const d = (x - 中心) / Math.sqrt(1 + 坂 * 坂)
        const 明るさ = 0.55 + 0.45 * Math.sin(k2 * t + 位相 * 1.7)
        v += 強さ * 明るさ * (Math.exp((-d * d) / 0.605) + 0.16 * Math.exp((-d * d) / 18))
      }
      return v
    }
    const 分光 = 0.35
    絵[鍵] = {
      レンズ: 描く(横向き, 幅, 1, (x) => 変位(-傾き(レンズ, x, 0)[0] / 山, 0)),
      波: 描く(横向き, 幅, 周期, (x, y) => {
        const g = 傾き(波, x, y)
        const a = 横の端(x)
        const e = Math.pow(1 - a * a, 1.5) / 波の山
        return 変位(g[0] * e, g[1] * e)
      }),
      頭: 描く(横向き, 幅, 先, (_, y) => [128, 128, 128, Math.round(255 * (1 - 寄せ(y / 先)))]),
      尾: 描く(横向き, 幅, 先, (_, y) => [128, 128, 128, Math.round(255 * 寄せ(y / 先))]),
      光: 描く(横向き, 幅, 周期, (x, y) => {
        const v = [光(x - 分光, y), 光(x, y), 光(x + 分光, y)]
        const m = Math.max(v[0], v[1], v[2], 1e-4)
        return [(255 * v[0]) / m, (255 * v[1]) / m, (255 * v[2]) / m, 255 * Math.min(1, m * 0.38)]
      }),
      影: 描く(横向き, 幅, 周期, (x, y) => [0, 0, 0, 255 * Math.min(1, 光(x, y) * 0.14)]),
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
        'background-size': 横向き ? `${内(周期)}px ${内(太)}px` : `${内(太)}px ${内(周期)}px`,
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
        f.remove()
        場.remove()
      },
    }
  }

  return { attach }
}
