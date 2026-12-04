import { type ReactNode, type SyntheticEvent, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

interface Props {
  children: ReactNode
  問い: string
  添え書き: string
  押す字?: string
  testId: string
  onConfirm: () => void
}

export function RemoveConfirm({ children, 問い, 添え書き, 押す字 = '外す', testId, onConfirm }: Props) {
  const [開いている, set開いている] = useState(false)
  const 外へ漏らさない = (event: SyntheticEvent) => {
    event.stopPropagation()
  }
  return (
    <Popover open={開いている} onOpenChange={set開いている}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        data-testid={`${testId}-ask`}
        data-no-grab=""
        className="flex w-[min(20rem,90vw)] flex-col gap-1.5 p-3"
        onClick={外へ漏らさない}
        onDoubleClick={外へ漏らさない}
        onPointerDown={外へ漏らさない}
      >
        <p className="text-sm font-medium">{問い}</p>
        <p className="text-muted-foreground text-xs leading-relaxed">{添え書き}</p>
        <div className="flex justify-end gap-2 pt-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={`${testId}-cancel`}
            onClick={() => set開いている(false)}
          >
            やめる
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-testid={`${testId}-confirm`}
            onClick={() => {
              set開いている(false)
              onConfirm()
            }}
          >
            {押す字}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
