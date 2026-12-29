/**
 * セッションのモデルを表示し、切り替える部品（設計§5・§7・§12）。
 *
 * # 中身は自分で購読する
 *
 * カードIDだけを受け取り、モデルはストアから直接読む。要件が名指しで心配している
 * 「1つ変えたら他も変わる」は、**値をカードの外に置いた瞬間に起きる**。
 * `useWsStore`（zustand）はグローバル単一値しか持たないので、そこへモデルを置いてはいけない。
 *
 * # 表示と選択肢で出どころが違う
 *
 * | 何 | 出どころ | 例 |
 * |---|---|---|
 * | いま動いているモデル | CLI が `statusLine` で名乗った表示名 | `Opus 5.6` |
 * | 切り替え先 | こちらが持つ別名の表と、その PC の設定 `modelPicker` | `Opus` / `Sol` |
 * | 選択肢の名前 | その別名で切り替えたときの実測、または CLI へ聞いた答え | `Opus` |
 * | 組み込みの行の説明の版 | CLI へ聞いた答え（実測は使わない） | `Opus 5.6 · …` |
 *
 * 選ぶ一覧の項目名は利用者の依頼（2026-12-18）で版番号を出さない。版は開いた一覧の説明で
 * 読む。別名を CLI へ送るため、最新版への追随は変わらない。**閉じた表示は、いま動いている
 * モデルを版まで出す**（2026-12-28 の指摘「どのモデルが動いているか…構造化ビューだと見れない」）。
 *
 * # 表は PC ごと
 *
 * CLI の版は PC ごとに違うので、選択肢の材料は**そのセッションが属する PC の表**から
 * 取る（セルフホスト化設計§13-4）。1台ぶんで全部を作ると、その PC に無いモデルが並ぶ。
 *
 * **版番号はどれもこちらの表からは来ない**（設計§3）。別名の解決先はプロバイダで変わるので、
 * 表に正しい版番号は書けない。だから CLI が名乗った値だけを使う。CLI は起動中にも更新される
 * ので、**一覧を開くたびに表を取り直す**。
 *
 * # 現在値は選択肢に無い——**が、もう小細工は要らない**
 *
 * CLI が名乗るのはフルID（`claude-opus-5`）で、選択肢は別名（`opus`）。文字列が一致しない。
 * 標準の `<select>` はこれを合わせるために**現在値の選択肢を先頭へ足す**必要があったが、
 * 自前の部品では**閉じたときに出す文字を自分で決められる**ので、その行ごと要らなくなった
 * （帯の設計§4・案B）。言い当てられない現在値は、単に**どの選択肢にも印が付かない**。
 */

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@/components/ui/select'
import {
  aliasForCurrent,
  modelChoices,
  pickerDisplayName,
  runningModelName,
  withoutFamilyVersion,
} from '@/lib/models'
import { NEUTRAL_FACE, type CardId } from '@/lib/protocol'
import { useSessionCard } from '@/stores/sessions'
import { modelTableFor, useSettingsStore } from '@/stores/settings'
import { tipFormal } from '@/lib/tips'
import { useWsStore } from '@/stores/ws'

interface Props {
  cardId: CardId
}

/**
 * 「いま動いているモデルを、表の別名では言い当てられない」ときに置く値。
 *
 * **どの選択肢にも当たらない綴りにしてある**ので、印が付かない状態になる。空文字を
 * 使わないのは、`radix-ui` の Select が空文字を「未選択」の意味で予約しているため。
 */
const 言い当てられない = '__current__'

export function ModelPicker({ cardId }: Props) {
  const session = useSessionCard(cardId)
  const setModel = useWsStore((state) => state.setModel)
  const tables = useSettingsStore((state) => state.settings.model_tables)

  if (!session) {
    return null
  }

  // **そのセッションが属する PC の表を見る**（設計§13-4）。CLI の版は PC ごとに
  // 違うので、どれか1台の表で全部の選択肢を作ると、その PC に無いモデルが並ぶ。
  // ローカルモードには PC という単位が無いので `"local"` の1本を引く
  const table = modelTableFor(tables, session.agent_id)
  const seen = table.aliases ?? []
  const catalog = table.catalog ?? []
  // **CLI の `/model` と同じ材料で並べる。** 組み込みの別名に、その PC の利用者の
  // 設定 `modelPicker` の行が続く（`replaceBuiltInOptions` なら置き換え）。
  // 選択肢をここで組み立てるので、行の増減はこの呼び出しだけで追随する
  const choices = modelChoices(seen, catalog, table.picker)

  const { model, model_label: label, model_requested: requested } = session
  // 切替中は要求した別名を出す。**確定した値と同じ顔をさせない**（設計§5）。
  // CLI に拒否されると確定は届かないので、これを確定と混ぜると画面が嘘をつき続ける
  const switching = requested !== null
  const alias = aliasForCurrent(model, seen, choices)
  const 表示名 = switching
    ? `${pickerDisplayName(requested, null, seen, choices)} へ切替中…`
    : runningModelName(model, label, table)

  return (
    <Select
      value={alias ?? 言い当てられない}
      onValueChange={(next) => setModel(cardId, next)}
      // CLI の更新で版が変わっていても、開いたときに新しい表を出す
      onOpenChange={(open) => {
        if (open) {
          void useSettingsStore.getState().load()
        }
      }}
      // 切替が終わるまで受け付けない。サーバも同じ理由で断るので（連打がロック待ちの
      // 行列になり、他のカードの切替まで後ろへずれる）、ここはその写しにあたる
      disabled={switching}
    >
      <SelectTrigger
        data-testid="model-picker"
        data-model={model ?? ''}
        data-requested={requested ?? ''}
        aria-label="モデル"
        data-tip={(model && tipFormal(model, 表示名)) || 'モデル'}
        // **幅は名前に合わせる**（狭くする依頼は 2026-12-18）。長い表示は省略し、矢印は残す。
        // **「モデル」の文字は出さない**——値そのものが名前として読めるので判別はでき、読み上げには `aria-label` が効く
        className={`w-fit max-w-36 min-w-24 ${
          switching
            ? 'border-amber-500/15 bg-amber-500/20 text-amber-300'
            : NEUTRAL_FACE
        }`}
      >
        {表示名}
      </SelectTrigger>
      <SelectContent>
        {choices.map((entry) => (
          <SelectItem
            key={entry.value}
            value={entry.value}
            data-testid="model-option"
            data-value={entry.value}
            // **説明は開いたときに読ませる。** 標準の `<select>` では `title` に
            // 逃がすしかなく、**スマホではマウスを乗せられないので誰にも読めなかった**
            note={entry.description}
          >
            {withoutFamilyVersion(entry.label)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
