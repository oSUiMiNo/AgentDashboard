import { GapCursor } from '@milkdown/kit/prose/gapcursor'
import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { $prose } from '@milkdown/kit/utils'

/**
 * 節と節のすき間に居る間だけ、根元に印を付ける。ブラウザのカーソルを隠すため。
 *
 * ProseMirror の `ProseMirror-hideselection` は節を丸ごと選んだ時にも付く。`caret-color` は
 * 中の全部へ引き継がれるので、あの印に掛けると、表のマスを押すたびに文書の全部の要素の
 * 見た目を計算し直す（長い文書で0.3秒）。
 */
export const gapCaretPlugin = $prose(() => new Plugin({
  key: new PluginKey('markdown-gap-caret'),
  props: {
    attributes: (state): Record<string, string> => state.selection instanceof GapCursor ? { 'data-gap-caret': '' } : {},
  },
}))
