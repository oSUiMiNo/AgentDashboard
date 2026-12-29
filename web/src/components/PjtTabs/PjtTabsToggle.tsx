import { Button } from '@/components/ui/button'
import { PjtTabsGlyph } from '@/components/ui/glyphs'
import { usePjtTabs } from '@/stores/pjtTabs'

import { useDocked } from './useDocked'

/** 帯の左端の出し入れ。広い窓では列を隠す／出す、狭い窓では被せる／閉じる。 */
export function PjtTabsToggle() {
  const docked = useDocked()
  const hidden = usePjtTabs((state) => state.hidden)
  const drawer = usePjtTabs((state) => state.drawer)
  const shown = docked ? !hidden : drawer
  const label = shown ? 'PJT タブの列を隠す' : 'PJT タブの列を出す'

  return (
    <Button
      variant="ghost"
      size="icon-xs"
      // 指の的は 44px。帯の高さは増やさない（サイドバーの上端が帯の高さに依る）ので、
      // 帯からはみ出す面は塗らない
      className="text-muted-foreground aria-pressed:text-foreground -ml-[3px] pointer-coarse:-my-2.5 pointer-coarse:size-11 pointer-coarse:bg-transparent!"
      data-testid="pjt-tabs-toggle"
      aria-label="PJT タブの列"
      aria-pressed={shown}
      data-tip={label}
      onClick={() => {
        const tabs = usePjtTabs.getState()
        if (docked) tabs.setHidden(shown)
        else tabs.setDrawer(!shown)
      }}
    >
      <PjtTabsGlyph className="size-4 pointer-coarse:size-5" />
    </Button>
  )
}
