import {
  DRAG_THRESHOLD_PX,
  PANEL_RANGE,
  normalizeWidth,
  panelBounds,
  passedThreshold,
  resolveWidth,
  SESSION_MIN_PX,
  sidebarTaken,
  widthFromDrag,
} from './panelWidth'

/**
 * ファイルのパネルの幅を決める規則（テスト計画フェーズ2「幅を決める規則」）。
 *
 * **期待値は数を字で書く。** 実装と同じ定数から組み立てると、表を直したときに
 * テストも一緒に動いて通ってしまい、番人にならない。
 *
 * ここで確かめられないもの：**実際に幅が当たること**。jsdom は要素の幅を常に 800、
 * 左端を常に 0 で返すので（`test/setup.ts`）、配置から幅を出す経路は縮退した同じ数字
 * しか通らない。当たることは E2E でしか言えない。
 */

/** 広い画面。画面比の上限が絶対値に届かない側 */
const WIDE = 1920
/** ふつうのノート。画面比の上限が絶対値より狭くなる側 */
const LAPTOP = 1280
/** `md` の下端。**下限と上限がいちばん近づく** */
const MD = 768

describe('幅の既定', () => {
  it('移設前の実装の値をそのまま採っている', () => {
    // フォルダは `md:w-80`、中身は横並び1区画ぶんの `w-[42rem]`
    expect(PANEL_RANGE.folder.default).toBe(320)
    expect(PANEL_RANGE.file.default).toBe(672)
  })

  it('下限と上限は、既定の半分と倍になっている', () => {
    expect(PANEL_RANGE.folder.min).toBe(160)
    expect(PANEL_RANGE.folder.max).toBe(640)
    expect(PANEL_RANGE.file.min).toBe(336)
    expect(PANEL_RANGE.file.max).toBe(1344)
  })
})

describe('幅の範囲', () => {
  it('下限より狭い値を渡すと、下限で止まる', () => {
    expect(resolveWidth('folder', 10, WIDE)).toBe(160)
    expect(resolveWidth('file', 10, WIDE)).toBe(336)
  })

  it('上限より広い値を渡すと、上限で止まる', () => {
    expect(resolveWidth('folder', 9999, WIDE)).toBe(640)
    // 中身の列は 1920 では画面比（50%）のほうが狭いので、そちらで止まる
    expect(resolveWidth('file', 9999, WIDE)).toBe(960)
  })

  it('絶対値と画面比の、狭いほうが上限になる（フォルダ）', () => {
    // 1920 × 0.4 = 768 なので、絶対値の 640 が勝つ
    expect(panelBounds('folder', WIDE).max).toBe(640)
    // 1280 × 0.4 = 512 なので、画面比が勝つ
    expect(panelBounds('folder', LAPTOP).max).toBe(512)
  })

  it('絶対値と画面比の、狭いほうが上限になる（中身の列）', () => {
    // 1920 × 0.5 = 960 なので、画面比が勝つ
    expect(panelBounds('file', WIDE).max).toBe(960)
    // 4096 × 0.5 = 2048 なので、絶対値の 1344 が勝つ
    expect(panelBounds('file', 4096).max).toBe(1344)
  })

  it('md の下端では、まだ下限のほうが狭い', () => {
    // 768 × 0.4 = 307.2 → 切り捨てて 307。**割合を1pxでも超えない側へ倒す**
    expect(panelBounds('folder', MD)).toEqual({ min: 160, max: 307 })
  })

  it('極端に狭い窓でも範囲が破綻せず、上限が勝つ', () => {
    // 100 × 0.4 = 40。ここで下限（160）をそのまま置くと、下限が上限を追い越して
    // 範囲が消える。**「起きないはず」を式の外に置かない**（設計§4）
    expect(panelBounds('folder', 100)).toEqual({ min: 40, max: 40 })
    expect(resolveWidth('folder', 320, 100)).toBe(40)
  })

  it('画面幅が読めなくても、絶対値の範囲だけで答えを出す', () => {
    // 0 や NaN を掛けると幅が消える。**画面幅が読めないことと、画面が狭いことは別**
    expect(panelBounds('folder', 0)).toEqual({ min: 160, max: 640 })
    expect(panelBounds('folder', Number.NaN)).toEqual({ min: 160, max: 640 })
  })
})

describe('引っぱったときの幅', () => {
  it('移動量が 0 なら、1px も動かない', () => {
    // 掴んだだけで幅が変わると、押し間違いで幅が動く
    expect(widthFromDrag('folder', 320, 0, WIDE)).toBe(320)
    expect(widthFromDrag('file', 672, 0, WIDE)).toBe(672)
  })

  it('右へ引けば広がり、左へ引けば縮む', () => {
    expect(widthFromDrag('folder', 320, 40, WIDE)).toBe(360)
    expect(widthFromDrag('folder', 320, -40, WIDE)).toBe(280)
  })

  it('向きは、フォルダも中身の列も同じ', () => {
    // どちらも左端にあり、縁はその右側にある
    expect(widthFromDrag('file', 672, 40, WIDE)).toBe(712)
    expect(widthFromDrag('file', 672, -40, WIDE)).toBe(632)
  })

  it('引っぱっても、範囲の外へは出ない', () => {
    expect(widthFromDrag('folder', 320, -9999, WIDE)).toBe(160)
    expect(widthFromDrag('folder', 320, 9999, WIDE)).toBe(640)
  })
})

describe('覚えるときの正規化', () => {
  it('画面幅を見ない', () => {
    // **窓を狭めた状態で画面比まで当てた値を覚えると、窓を戻したときに元の幅へ
    // 戻れない**（設計§4）。だからここは絶対値の範囲だけで丸める
    expect(normalizeWidth('folder', 600)).toBe(600)
  })

  it('数値でない・NaN・Infinity は既定へ落ちる', () => {
    expect(normalizeWidth('folder', 'あ')).toBe(320)
    expect(normalizeWidth('folder', null)).toBe(320)
    expect(normalizeWidth('folder', Number.NaN)).toBe(320)
    expect(normalizeWidth('folder', Number.POSITIVE_INFINITY)).toBe(320)
    expect(normalizeWidth('file', undefined)).toBe(672)
  })

  it('負・範囲外は、絶対値の下限と上限へ寄せる', () => {
    expect(normalizeWidth('folder', -100)).toBe(160)
    expect(normalizeWidth('folder', 9999)).toBe(640)
    expect(normalizeWidth('file', 1)).toBe(336)
  })

  it('覚えている幅そのものは、画面幅が変わっても書き換わらない', () => {
    // 狭い画面では clamp した値が当たるが、**覚えている 600 は生き残る**ので、
    // 窓を戻せば 600 に戻る
    const 覚えている = 600
    expect(resolveWidth('folder', 覚えている, LAPTOP)).toBe(512)
    expect(resolveWidth('folder', 覚えている, WIDE)).toBe(600)
  })
})

describe('幅を動かし始めるしきい値', () => {
  it('しきい値に届くまでは動かさない', () => {
    expect(DRAG_THRESHOLD_PX).toBe(3)
    expect(passedThreshold(2)).toBe(false)
    expect(passedThreshold(-2)).toBe(false)
  })

  it('しきい値ちょうどで動き出す', () => {
    expect(passedThreshold(3)).toBe(true)
    expect(passedThreshold(-3)).toBe(true)
  })
})

describe('サイドバーが押しのけたぶんを引いた、中身の列の上限', () => {
  /** 窓 780px で、サイドバーが 40%（312px）まで開いている。実測で潰れた窓 */
  const 開いている = sidebarTaken(true, 312)

  it('サイドバーが取る幅は、開いていれば幅、閉じていれば 0', () => {
    expect(sidebarTaken(true, 320)).toBe(320)
    expect(sidebarTaken(false, 320)).toBe(0)
  })

  it('窓 780px でサイドバーが広く開いていると、中身の列は床（160px）まで抑えられる', () => {
    // 780 − 余白12 − サイドバー420 − 隙間16 − セッション240 = 92 で、床の 160 を割る。
    // **窓の割合（50% = 390）のままなら、セッションは 0 まで潰れる**（実測）。床で止めると
    // セッションの面は 780 − 12 − 420 − 160 − 16 = 172px 残る
    expect(panelBounds('file', 780, sidebarTaken(true, 420)).max).toBe(160)
    expect(SESSION_MIN_PX).toBe(240)
  })

  it('窓 780px・サイドバー 312px なら、床には届かず 200px まで広げられる', () => {
    // 780 − 余白18（左12・右6）− 312 − 隙間16 − セッション240 = 194
    expect(panelBounds('file', 780, 開いている).max).toBe(194)
  })

  it('窓に余裕があれば、セッションの面に 240px を残すところまで広げられる', () => {
    // 1100 − 余白18（左12・右6）− サイドバー320 − 隙間16 − セッション240 = 506。
    // 割合（50% = 550）のままなら、セッションは 1100−18−320−550−16 = 196 まで削られる
    expect(panelBounds('file', 1100, sidebarTaken(true, 320)).max).toBe(506)
  })

  it('同じ窓でも、サイドバーが閉じていれば窓の割合のまま', () => {
    expect(panelBounds('file', 780, sidebarTaken(false, 312)).max).toBe(390)
  })

  it('広い窓の振る舞いは変えない', () => {
    // 1280 でサイドバーが 320 のとき、割合の 640 と残せる幅（640）が一致する
    expect(panelBounds('file', LAPTOP, sidebarTaken(true, 320)).max).toBe(640)
    expect(resolveWidth('file', 672, LAPTOP, sidebarTaken(true, 320))).toBe(640)
    expect(resolveWidth('file', 672, WIDE, sidebarTaken(true, 320))).toBe(672)
  })

  it('セッションが並ばない画面（null）では、窓の割合だけで決める', () => {
    expect(panelBounds('file', 780, null).max).toBe(390)
    expect(panelBounds('file', 780).max).toBe(390)
  })

  it('md の下端でも、セッションの面の 240px は残る', () => {
    // 768 − 18（左12・右6）− 307 − 16 − 240 = 187（床の 160 より広い）。
    // セッションの面は 768−18−307−187−16 = 240px 残る
    expect(panelBounds('file', MD, sidebarTaken(true, 307)).max).toBe(187)
  })

  it('それより狭くなっても、床で止まって範囲が破綻しない', () => {
    // 残せる幅が負になる。**中身の列を読めなくしてまで守らない**
    expect(panelBounds('file', MD, sidebarTaken(true, 600))).toEqual({ min: 160, max: 160 })
  })

  it('フォルダ（サイドバー自身）には効かない', () => {
    expect(panelBounds('folder', 780, 開いている)).toEqual(panelBounds('folder', 780))
  })

  it('覚えている幅を、窓の都合で抑えても書き換えない', () => {
    expect(resolveWidth('file', 672, 780, 開いている)).toBe(194)
    expect(resolveWidth('file', 672, WIDE, 開いている)).toBe(672)
  })

  it('引っぱっても、上限より先へは行かない', () => {
    // 窓 1000px・サイドバー 320：1000 − 18（左12・右6）− 320 − 16 − 240 = 406 が上限、下限は 336
    const 取る = sidebarTaken(true, 320)
    expect(panelBounds('file', 1000, 取る)).toEqual({ min: 336, max: 406 })
    expect(widthFromDrag('file', 340, 9999, 1000, 取る)).toBe(406)
    expect(widthFromDrag('file', 340, -9999, 1000, 取る)).toBe(336)
  })

  it('上限が下限を割る窓では、範囲が1点に縮み、引っぱっても動かない', () => {
    const 広い = sidebarTaken(true, 600)
    expect(panelBounds('file', 780, 広い)).toEqual({ min: 160, max: 160 })
    expect(widthFromDrag('file', 160, 9999, 780, 広い)).toBe(160)
    expect(widthFromDrag('file', 160, -9999, 780, 広い)).toBe(160)
  })
})
