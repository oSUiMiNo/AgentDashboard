/**
 * 入力欄から送る画像の上限のカード（追加要件）。
 *
 * - 入力欄とメモに付ける画像1枚の上限を、サーバが返す選択肢から選ぶ
 * - **選んだら確認を挟まずにすぐ保存する**（上げても転送の費用が膨らむ構成ではないので、
 *   `FileViewLimitCard` のような警告の窓は要らない）
 * - **画面は定数の写しを持たない**。選択肢・既定・天井・画素数の上限は全部サーバから受け取る
 * - `editable` は出し分けにだけ使う。**弾くのはサーバ**（変えてよくない人の保存は 403）
 */

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { formatLimit, optionText } from '@/lib/fileView'
import { useSettingsStore, type ImageUploadSettings } from '@/stores/settings'

export function ImageUploadLimitCard() {
  const imageUpload = useSettingsStore((state) => state.settings.image_upload)
  const loading = useSettingsStore((state) => state.loading)
  const update = useSettingsStore((state) => state.update)
  const [保存中, set保存中] = useState<number | 'default' | null>(null)

  const 保存する = async (value: number | 'default') => {
    set保存中(value)
    // 失敗は `update` が `lastError` を立て、設定画面の上部に出る（既存の道）。
    // 選ぶ欄はサーバの値へ戻る
    await update({ image_upload_max_bytes: value })
    set保存中(null)
  }

  return (
    <div
      data-testid="image-upload-limit"
      className="border-border flex flex-col gap-3 rounded-xl border p-4"
    >
      <h3 className="text-sm font-medium">入力欄から送る画像の上限</h3>
      {loading ? (
        // 暫定値の空の選択肢で「変えられません」と嘘を言わない
        <p
          data-testid="image-upload-limit-loading"
          className="text-muted-foreground text-xs"
        >
          読み込み中です。
        </p>
      ) : imageUpload.choices.length === 0 ? (
        <p
          data-testid="image-upload-limit-unsupported"
          className="text-muted-foreground text-xs"
        >
          この版のサーバは、入力欄から送る画像の上限を変えられません（1枚{' '}
          {formatLimit(imageUpload.max_bytes)} まで）。
        </p>
      ) : (
        <本体
          imageUpload={imageUpload}
          保存中={保存中}
          選んだ={(value) => void 保存する(value)}
          戻す={() => void 保存する('default')}
        />
      )}
    </div>
  )
}

/** 選ぶ欄・説明・サーバを介す一言・既定へ戻す・読むだけの一言 */
function 本体({
  imageUpload,
  保存中,
  選んだ,
  戻す,
}: {
  imageUpload: ImageUploadSettings
  保存中: number | 'default' | null
  選んだ: (value: number) => void
  戻す: () => void
}) {
  const { max_bytes, default_bytes, choices, editable, via_server, configured } =
    imageUpload
  // いまの値が選択肢に無いことがある（別の版で入った値など）。
  // **黙って別の値を選んだ顔をしない**ので、無ければ先頭に足す（`FileViewLimitCard` と同じ作法）
  const options = choices.some((choice) => choice.bytes === max_bytes)
    ? choices
    : [{ bytes: max_bytes, label: formatLimit(max_bytes) }, ...choices]
  const value = typeof 保存中 === 'number' ? 保存中 : max_bytes

  return (
    <>
      <select
        data-testid="image-upload-limit-select"
        aria-label="入力欄から送る画像の上限"
        className="border-border w-fit rounded border px-1.5 py-0.5 text-xs"
        disabled={!editable || 保存中 !== null}
        value={value}
        onChange={(event) => {
          const picked = options.find(
            (choice) => String(choice.bytes) === event.target.value,
          )
          if (picked !== undefined) {
            選んだ(picked.bytes)
          }
        }}
      >
        {options.map((choice) => (
          <option key={choice.bytes} value={choice.bytes}>
            {optionText(choice, default_bytes)}
          </option>
        ))}
      </select>
      <p className="text-muted-foreground text-xs">
        入力欄とメモに付ける画像1枚の上限です。claude
        は大きい画像も縮めて（長辺 2000
        画素ほどに）読むので、上げても claude が見る細かさは変わりません。幅×高さが{' '}
        {Math.floor(Math.sqrt(imageUpload.max_pixels))}×
        {Math.floor(Math.sqrt(imageUpload.max_pixels))}{' '}
        画素を超える画像は、ファイルの大きさに関係なく送れません。
      </p>
      {via_server && (
        <p data-testid="image-upload-limit-via-server" className="text-xs">
          サーバを介して動いているので、{formatLimit(imageUpload.cap_bytes)}{' '}
          より上げられません（サーバと PC の間で運べる大きさの上限です）。
        </p>
      )}
      {configured && editable && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="image-upload-limit-reset"
          className="w-fit"
          disabled={保存中 !== null}
          onClick={戻す}
        >
          既定（{formatLimit(default_bytes)}）に戻す
        </Button>
      )}
      {!editable && (
        <p
          data-testid="image-upload-limit-readonly"
          className="text-muted-foreground text-xs"
        >
          {via_server
            ? 'サーバの管理者だけが変えられます。'
            : 'この PC のブラウザ（127.0.0.1）からだけ変えられます。'}
        </p>
      )}
    </>
  )
}
