import {
  EFFORT_LEVELS,
  isEnded,
  isHookSilent,
  isMovingSession,
  PERMISSION_MODES,
  permissionModeInfo,
  permissionModeLabel,
  connectionDot,
  permissionModeFace,
  permissionModeTone,
  reviveReason,
  reviveState,
  selfhealLabel,
  statusAccent,
  statusGlyph,
  statusDetail,
  statusLabel,
  statusMotion,
  statusTextTone,
  statusTone,
} from './protocol'
import type {
  AnnotationTarget,
  ClientMessage,
  MemoView,
  Node,
  ServerMessage,
  SessionMeta,
  SessionStatus,
  TreeNode,
} from './protocol'
import { ALL_STATUSES, disconnectedMetas } from '@/test/sessionMeta'

const CARD_ID = '11111111-2222-3333-4444-555555555555'
const SESSION_ID = '66666666-7777-8888-9999-aaaaaaaaaaaa'
const MEMO_ID = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'

/**
 * Rust 側（`crates/protocol/src/ws.rs` の
 * `種別名はスネークケースのtフィールドで表現される`）が生成する JSON と
 * 1文字も違わないことを確かめる。
 *
 * 型はどちらも手書きなので、どちらかを直してもう片方を直し忘れると
 * 「繋がるのに動かない」状態になる。そこをこのテストで止める。
 */
describe('サーバと同じ JSON になること', () => {
  it('sub_pty', () => {
    const message: ClientMessage = {
      t: 'sub_pty',
      card_id: CARD_ID,
      cols: 80,
      rows: 24,
    }
    expect(JSON.stringify(message)).toBe(
      `{"t":"sub_pty","card_id":"${CARD_ID}","cols":80,"rows":24}`,
    )
  })

  it('pty_flow', () => {
    const message: ClientMessage = {
      t: 'pty_flow',
      card_id: CARD_ID,
      state: 'pause',
    }
    expect(JSON.stringify(message)).toBe(
      `{"t":"pty_flow","card_id":"${CARD_ID}","state":"pause"}`,
    )
  })

  it('selfheal の段階が Rust と同じ綴りで届く', () => {
    // Rust 側は rolled_back のようにスネークケースで書き出す。ここが食い違うと
    // 進行が画面に出ないだけで、繋がっているように見えてしまう
    const raw = '{"t":"selfheal","phase":"rolled_back","detail":null}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('selfheal')
    if (message.t === 'selfheal') {
      expect(message.phase).toBe('rolled_back')
      expect(selfhealLabel(message.phase)).toBe(
        '悪化したため前のパーサへ戻しました',
      )
    }
  })

  it('コンテキスト残量の便が Rust と同じ綴りで届く', () => {
    // Rust 側 `コンテキスト残量の便は決まった綴りで線に乗る` と対になる。
    //
    // **台帳（cli_surface）はここを見ていない。** あちらが突き合わせているのは
    // ClientMessage だけなので、ServerMessage に種別を足しても1つも落ちない。
    // 綴りが食い違っても気づけないので、この対で止める
    const raw =
      '{"t":"context_usage","card_id":"' +
      CARD_ID +
      '","usage":{"used_percentage":24,"total_input_tokens":241479,' +
      '"context_window_size":1000000}}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('context_usage')
    if (message.t === 'context_usage') {
      expect(message.usage?.used_percentage).toBe(24)
      expect(message.usage?.total_input_tokens).toBe(241479)
      expect(message.usage?.context_window_size).toBe(1000000)
    }
  })

  it('「まだ分からない」は usage が null で届く', () => {
    // **キーごと消えるのではなく null。** 起こした直後と /compact の直後がこれで、
    // 0% とは別物である。消える形にすると「欄が無い」と「値が無い」が混ざり、
    // 畳んだあともゲージが古い値のまま残る
    const raw =
      '{"t":"context_usage","card_id":"' + CARD_ID + '","usage":null}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('context_usage')
    if (message.t === 'context_usage') {
      expect(message.usage).toBeNull()
    }
  })

  it('SessionMeta はコンテキスト残量を運ぶ', () => {
    // Rust 側 `残量は割合と実数の両方を運ぶ` と対になる。
    //
    // **正本はこちら**で、上の便は一部だけ更新する近道である。便だけに持たせると、
    // 無関係な session_upsert が飛んだ瞬間に値が消える
    const raw =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"status":{"kind":"working"},"subagent_active":0,' +
      '"last_activity_at":1,"last_assistant_message":null,"created_at":1,"hooks_seen":false,' +
      '"agent_id":null,"agent_connected":true,"account":null,"toml_account":null,' +
      '"context_usage":{"used_percentage":24,"total_input_tokens":241479,' +
      '"context_window_size":1000000}}'
    const meta = JSON.parse(raw) as SessionMeta
    expect(meta.context_usage?.used_percentage).toBe(24)
    // **実数も運ぶ。** 割合だけにすると画面が自前で割り直すことになり、
    // 丸めが二重になって /context の表示と1ずれる
    expect(meta.context_usage?.total_input_tokens).toBe(241479)
    expect(meta.context_usage?.context_window_size).toBe(1000000)
  })

  it('使用上限の便が Rust と同じ綴りで届く', () => {
    // Rust 側 `使用上限の便は決まった綴りで線に乗る` と対になる。
    //
    // **台帳（cli_surface）はここを見ていない**（ClientMessage だけ）。綴りが食い違っても
    // 気づけないので、この対で止める
    const raw =
      '{"t":"rate_limits","agent_id":"' +
      SESSION_ID +
      '","limits":{"windows":[' +
      '{"name":"five_hour","used_percentage":41,"resets_at":1757000000},' +
      '{"name":"seven_day","used_percentage":63,"resets_at":1757400000}]}}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('rate_limits')
    if (message.t === 'rate_limits') {
      expect(message.agent_id).toBe(SESSION_ID)
      // **本数で決め打ちしない。** 公式は `spend_limit` も挙げており、届くかどうかは
      // 版ではなく構成で決まるとみられる。2本前提で書くとその構成で落ちる
      expect(message.limits.windows).toHaveLength(2)
      expect(message.limits.windows[0]?.name).toBe('five_hour')
      expect(message.limits.windows[0]?.used_percentage).toBe(41)
      // **秒である**（他の時刻欄はミリ秒）。Date へ直に渡すと1970年になる
      expect(message.limits.windows[0]?.resets_at).toBe(1757000000)
      expect(message.limits.windows[1]?.name).toBe('seven_day')
    }
  })

  it('PC の在席の便が Rust と同じ綴りで届く', () => {
    // Rust 側 `接続の在否の便は決まった綴りで線に乗る` と対になる。台帳（cli_surface）は
    // `ClientMessage` しか見ていないので、綴りが食い違っても気づけない
    const raw = '{"t":"agent_presence","agent_id":"' + SESSION_ID + '","connected":true}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('agent_presence')
    if (message.t === 'agent_presence') {
      expect(message.agent_id).toBe(SESSION_ID)
      expect(message.connected).toBe(true)
    }
    const 切れた = JSON.parse(raw.replace('true', 'false')) as ServerMessage
    if (切れた.t === 'agent_presence') {
      expect(切れた.connected).toBe(false)
    }
  })

  it('局所モードの使用上限は agent_id が null で届く', () => {
    // **「どの PC か分からない」ではなく「この機械自身のもの」。** 欄ごと消える形に
    // すると、受け取る側でこの2つが混ざる
    const raw = '{"t":"rate_limits","agent_id":null,"limits":{"windows":[]}}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('rate_limits')
    if (message.t === 'rate_limits') {
      expect(message.agent_id).toBeNull()
      expect(message.limits.windows).toHaveLength(0)
    }
  })

  it('費用の便が Rust と同じ綴りで届く', () => {
    // Rust 側 `費用の便は決まった綴りで線に乗る` と対になる。
    //
    // **使用上限とは別の便である。** 同じ payload から届くが属する相手が違うので、
    // こちらは `card_id` を持ち、あちらは持たない
    const raw =
      '{"t":"session_cost","card_id":"' +
      CARD_ID +
      '","cost":{"total_cost_cents":6477,"total_api_duration_ms":812345,' +
      '"total_duration_ms":3600000,"total_lines_added":1240,"total_lines_removed":318}}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('session_cost')
    if (message.t === 'session_cost') {
      // **セント単位の整数。** ドルだと思って出すと100倍になる
      expect(message.cost.total_cost_cents).toBe(6477)
      expect(message.cost.total_api_duration_ms).toBe(812345)
      expect(message.cost.total_lines_added).toBe(1240)
      expect(message.cost.total_lines_removed).toBe(318)
    }
  })

  it('SessionMeta は使用上限と費用を運ぶ', () => {
    // **正本はこちら**で、上の2つの便は一部だけ更新する近道である。
    //
    // **欄を2つに分けてあるのは、属する相手が違うから**——`rate_limits` はその PC、
    // `cost` はそのセッションのものである。1つにまとめると出し先が溶ける
    const raw =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"status":{"kind":"working"},"subagent_active":0,' +
      '"last_activity_at":1,"last_assistant_message":null,"created_at":1,"hooks_seen":false,' +
      '"agent_id":null,"agent_connected":true,"account":null,"toml_account":null,' +
      '"context_usage":null,' +
      '"rate_limits":{"windows":[{"name":"five_hour","used_percentage":41,' +
      '"resets_at":1757000000}]},' +
      '"cost":{"total_cost_cents":6477,"total_api_duration_ms":812345,' +
      '"total_duration_ms":3600000,"total_lines_added":1240,"total_lines_removed":318}}'
    const meta = JSON.parse(raw) as SessionMeta
    expect(meta.rate_limits?.windows[0]?.used_percentage).toBe(41)
    expect(meta.cost?.total_cost_cents).toBe(6477)
    // **どちらも「まだ届いていない」を表せる。** ただし意味が違う——`rate_limits` の
    // null は「その PC でセッションが1本も走っていない」であって、時間帯ではない
    const 空 = JSON.parse(
      raw.replace(/"rate_limits":\{[^}]*\}\]\}/, '"rate_limits":null'),
    ) as SessionMeta
    expect(空.rate_limits).toBeNull()
  })

  it('連絡係の縮退が Rust と同じ綴りで届く', () => {
    // 綴りが食い違うと、**バナーが出ないだけで繋がっているように見える**——
    // 「片方のブラウザにだけ更新が来ない」という一番読み解きにくい状態が、
    // 理由の分からないまま残る
    const raw =
      '{"t":"bus_status","state":"degraded","detail":"連絡係に繋がりません"}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('bus_status')
    if (message.t === 'bus_status') {
      expect(message.state).toBe('degraded')
      expect(message.detail).toBe('連絡係に繋がりません')
    }
  })

  it('断りの性質が Rust と同じ綴りで往復する', () => {
    // Rust 側は `ws.rs` の `断りの性質は3値とも運ばれ_欠けは判別できないと読む`。
    // 欠けは「判別できない」で、`false`（終わった断り）と読んではいけない
    const raw =
      '{"t":"error","card_id":null,"message":"復旧中です","kind":"revive","busy":true}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('error')
    if (message.t === 'error') {
      expect(message.busy).toBe(true)
    }
    const sent: ServerMessage = {
      t: 'error',
      card_id: null,
      message: '復旧中です',
      kind: 'revive',
      busy: true,
    }
    expect(JSON.stringify(sent)).toBe(raw)

    const old = JSON.parse(
      '{"t":"error","card_id":null,"message":"復旧中です","kind":"revive"}',
    ) as ServerMessage
    if (old.t === 'error') {
      expect(old.busy).toBeUndefined()
    }
  })

  it('取り下げの理由が Rust と同じ綴りで往復する', () => {
    // Rust 側は `ws.rs` の `取り下げの理由は綴りのまま運ばれ_欠けと知らない綴りは取り下げではないと読む`
    const raw =
      '{"t":"error","card_id":null,"message":"起こし直しをやめました","kind":"revive","busy":false,"withdrawn":"kill"}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('error')
    if (message.t === 'error') {
      expect(message.withdrawn).toBe('kill')
    }
    const sent: ServerMessage = {
      t: 'error',
      card_id: null,
      message: '起こし直しをやめました',
      kind: 'revive',
      busy: false,
      withdrawn: 'kill',
    }
    expect(JSON.stringify(sent)).toBe(raw)
  })

  it('取り下げの理由の欠けは undefined と読み、取り下げとは読まない', () => {
    // サーバは `None` を書き出さない。欠けを「終了で取り下げた」と読んではいけない
    const old = JSON.parse(
      '{"t":"error","card_id":null,"message":"x","kind":"revive","busy":false}',
    ) as ServerMessage
    expect(old.t).toBe('error')
    if (old.t === 'error') {
      expect(old.withdrawn).toBeUndefined()
    }
  })

  it('サーバが知らない綴りを受けて中継した unknown を読め、終了の取り下げとは読まない', () => {
    // Rust は知らない綴りを `Unknown` で受け、`"unknown"` と書き出して中継する
    const relayed = JSON.parse(
      '{"t":"error","card_id":null,"message":"x","kind":"revive","busy":false,"withdrawn":"unknown"}',
    ) as ServerMessage
    expect(relayed.t).toBe('error')
    if (relayed.t === 'error') {
      expect(relayed.withdrawn).toBe('unknown')
      expect(relayed.withdrawn).not.toBe('kill')
    }
  })

  it('頼みの番号が Rust と同じ綴りで往復する（終了の頼み・断り・成功の答え）', () => {
    // Rust 側は `ws.rs` の `頼みの番号は欠けても読め_無ければ書き出さず_あれば綴りのまま往復する`
    const op = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const kill: ClientMessage = { t: 'kill', card_id: 'c', op }
    expect(JSON.stringify(kill)).toBe(`{"t":"kill","card_id":"c","op":"${op}"}`)

    const error = JSON.parse(
      `{"t":"error","card_id":"c","message":"x","kind":"kill","ops":["${op}"]}`,
    ) as ServerMessage
    expect(error.t).toBe('error')
    if (error.t === 'error') {
      expect(error.ops).toEqual([op])
    }

    const answer = JSON.parse(
      `{"t":"status","card_id":"c","status":{"kind":"ended","ok":true},"subagent_active":0,"last_activity_at":1,"op":"${op}"}`,
    ) as ServerMessage
    expect(answer.t).toBe('status')
    if (answer.t === 'status') {
      expect(answer.op).toBe(op)
      expect(answer.status).toEqual({ kind: 'ended', ok: true })
    }
  })

  it('頼みの番号の欠けは undefined と読む（どの頼みへの答えでもない）', () => {
    // サーバは空の番号を書き出さない。画面の送る終了の頼みにも付けない
    const kill: ClientMessage = { t: 'kill', card_id: 'c' }
    expect(JSON.stringify(kill)).toBe('{"t":"kill","card_id":"c"}')
    const error = JSON.parse(
      '{"t":"error","card_id":"c","message":"x","kind":"kill"}',
    ) as ServerMessage
    if (error.t === 'error') {
      expect(error.ops).toBeUndefined()
    }
    const status = JSON.parse(
      '{"t":"status","card_id":"c","status":{"kind":"working"},"subagent_active":0,"last_activity_at":1}',
    ) as ServerMessage
    if (status.t === 'status') {
      expect(status.op).toBeUndefined()
    }
  })

  it('hello を解釈できる', () => {
    const raw = '{"t":"hello","flow_high":262144,"flow_low":32768}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('hello')
    if (message.t === 'hello') {
      expect(message.flow_high).toBe(262144)
      expect(message.flow_low).toBe(32768)
    }
  })

  it('session_upsert の status は kind 付きの形で届く', () => {
    // Rust は #[serde(tag = "kind")] で書き出す
    const raw = '{"t":"session_removed","card_id":"' + CARD_ID + '"}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('session_removed')

    const status = JSON.parse('{"kind":"ended","ok":false}') as SessionStatus
    expect(statusLabel(status)).toBe('スリープ')
  })

  it('終わったカードは「スリープ」と出る（ok の別によらず）', () => {
    // **画面に `ended` として残るのは、頼んでいない終わり方をしたカードだけ**
    // （終了ボタンで終わらせたものは一覧から外れる。設計§5・§6）
    expect(statusLabel({ kind: 'ended', ok: true })).toBe('スリープ')
    expect(statusLabel({ kind: 'ended', ok: false })).toBe('スリープ')
  })

  it('「不明」は「スリープ」に巻き込まれていない', () => {
    // 2つは別物。`unknown` は「状態を判断できない（生きているかもしれない）」で、
    // `ended` は「もう終わっている」。**片方を変えたときにもう片方まで動いていないこと**
    expect(statusLabel({ kind: 'unknown' })).toBe('不明')
    expect(statusLabel({ kind: 'unknown' })).not.toBe('スリープ')
  })

  it('ok の別は捨てず、title へ回してある', () => {
    expect(statusDetail({ status: { kind: 'ended', ok: true } })).toBe(
      '終了コード 0 で終わりました',
    )
    expect(statusDetail({ status: { kind: 'ended', ok: false } })).toBe('異常終了しました')
    // 終わっていない状態には出すものが無い
    expect(statusDetail({ status: { kind: 'working' } })).toBeUndefined()
    expect(statusDetail({ status: { kind: 'unknown' } })).toBeUndefined()
  })

  it('ダッシュボードごと止まったカードは、何の途中だったかを言う', () => {
    const 止まった = (stopped_from: SessionStatus) =>
      statusDetail({ status: { kind: 'ended', ok: true }, stopped_from })
    expect(止まった({ kind: 'working' })).toBe('作業中のまま止まりました')
    for (const status of ALL_STATUSES) {
      expect(止まった(status)).toBe(`${statusLabel(status)}のまま止まりました`)
    }
  })

  it('枠の増減は Rust と同じ綴りで往復する', () => {
    // 手書きで二重に定義しているので、ここが唯一のズレ検出手段になる。
    // 綴りは `protocol/src/ws.rs` の「枠の増減は決まった綴りで線に乗る」と対
    const id = '00000000-0000-0000-0000-000000000000'
    const upsert: ServerMessage = {
      t: 'project_upsert',
      project: {
        id,
        host: 'local',
        path: '/home/example/dev/app',
        created_at: 1700000000000,
        position: 0,
        kind: 'project',
      },
    }
    expect(JSON.stringify(upsert)).toBe(
      `{"t":"project_upsert","project":{"id":"${id}","host":"local","path":"/home/example/dev/app","created_at":1700000000000,"position":0,"kind":"project"}}`,
    )

    const removed: ServerMessage = { t: 'project_removed', project_id: id }
    expect(JSON.stringify(removed)).toBe(
      `{"t":"project_removed","project_id":"${id}"}`,
    )
  })

  it('グループの便は Rust と同じ綴りで往復する', () => {
    // 綴りは `protocol/src/ws.rs` の「グループの便は決まった綴りで線に乗る」と対
    const id = '00000000-0000-0000-0000-000000000000'
    const group = { id, name: '仕事', position: 1 }
    const only: ServerMessage = { t: 'project_groups', groups: [group] }
    expect(JSON.stringify(only)).toBe(
      `{"t":"project_groups","groups":[{"id":"${id}","name":"仕事","position":1}]}`,
    )

    const withProjects: ServerMessage = {
      t: 'project_groups',
      groups: [group],
      projects: [
        {
          id,
          host: 'local',
          path: '/home/example/dev/app',
          created_at: 1,
          position: 0,
          kind: 'project',
          group_id: id,
        },
      ],
    }
    expect(JSON.stringify(withProjects)).toBe(
      `{"t":"project_groups","groups":[{"id":"${id}","name":"仕事","position":1}],"projects":[{"id":"${id}","host":"local","path":"/home/example/dev/app","created_at":1,"position":0,"kind":"project","group_id":"${id}"}]}`,
    )
  })

  it('send_input', () => {
    const message: ClientMessage = {
      t: 'send_input',
      card_id: CARD_ID,
      text: '/rewind',
    }
    expect(JSON.stringify(message)).toBe(
      `{"t":"send_input","card_id":"${CARD_ID}","text":"/rewind"}`,
    )
  })

  it('spawn は権限モードを一緒に運ぶ', () => {
    // 指定なしは null。空文字や "manual" を送るのとは意味が違い、
    // 「CLI に何も渡さない＝利用者の既定を尊重する」という意思表示になる
    const none: ClientMessage = {
      t: 'spawn',
      cwd: '/home/example/dev/app',
      permission_mode: null,
    }
    expect(JSON.stringify(none)).toBe(
      '{"t":"spawn","cwd":"/home/example/dev/app","permission_mode":null}',
    )

    const bypass: ClientMessage = {
      t: 'spawn',
      cwd: '/home/example/dev/app',
      permission_mode: 'bypassPermissions',
    }
    expect(JSON.stringify(bypass)).toBe(
      '{"t":"spawn","cwd":"/home/example/dev/app","permission_mode":"bypassPermissions"}',
    )
  })

  it('spawn は起動先の PC を運べる', () => {
    // 複数台が繋がっているときだけ要る。Rust 側は `#[serde(default)]` なので、
    // **キーごと送らない形も受け付ける**（1台構成とローカルモードがそれ）
    const targeted: ClientMessage = {
      t: 'spawn',
      cwd: '/home/example/dev/app',
      permission_mode: null,
      agent_id: '11111111-1111-1111-1111-111111111111',
    }
    expect(JSON.stringify(targeted)).toBe(
      '{"t":"spawn","cwd":"/home/example/dev/app","permission_mode":null,' +
        '"agent_id":"11111111-1111-1111-1111-111111111111"}',
    )
  })

  it('set_permission_mode', () => {
    const message: ClientMessage = {
      t: 'set_permission_mode',
      card_id: CARD_ID,
      // 運ぶのは正規値。CLI の別名 manual に寄せるのはサーバ側の仕事
      mode: 'default',
    }
    expect(JSON.stringify(message)).toBe(
      `{"t":"set_permission_mode","card_id":"${CARD_ID}","mode":"default"}`,
    )
  })

  it('set_model', () => {
    const message: ClientMessage = {
      t: 'set_model',
      card_id: CARD_ID,
      // 運ぶのは切り替え先の別名。CLI はフルID（claude-opus-5）を名乗り返すので、
      // 送った値と返る値は一致しない
      model: 'opus',
    }
    expect(JSON.stringify(message)).toBe(
      `{"t":"set_model","card_id":"${CARD_ID}","model":"opus"}`,
    )
  })

  it('set_effort', () => {
    // Rust 側 `SetEffort` の線の形と1文字も違わないこと。運ぶのは段階の文字列だけ
    const message: ClientMessage = {
      t: 'set_effort',
      card_id: CARD_ID,
      level: 'xhigh',
    }
    expect(JSON.stringify(message)).toBe(
      `{"t":"set_effort","card_id":"${CARD_ID}","level":"xhigh"}`,
    )
  })

  it('エフォートの段階は Rust と同じ5つが同じ順で決まっている', () => {
    // Rust 側 `protocol::EFFORT_LEVELS` の双子。ultracode は含めない（状態行は xhigh として出す）
    expect([...EFFORT_LEVELS]).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('エフォートの便は Rust と同じ綴りで届き、消える向きは null で届く', () => {
    const some = JSON.parse(
      `{"t":"effort","card_id":"${CARD_ID}","effort":"max"}`,
    ) as ServerMessage
    expect(some.t === 'effort' && some.effort).toBe('max')
    const none = JSON.parse(
      `{"t":"effort","card_id":"${CARD_ID}","effort":null}`,
    ) as ServerMessage
    expect(none.t === 'effort' && none.effort).toBeNull()
  })

  it('revive_session', () => {
    // 4箇所同期の最後の1つ（復旧設計§4-4）。Rust 側 `client_messageは全種が往復する`
    // が固定している綴りと1文字も違わないこと。**運ぶのはカードIDだけ**——
    // 作業ディレクトリや権限モードを載せると、古い写しで起こし直す経路ができる
    const message: ClientMessage = { t: 'revive_session', card_id: CARD_ID }
    expect(JSON.stringify(message)).toBe(
      `{"t":"revive_session","card_id":"${CARD_ID}"}`,
    )
    // 頼みの番号（実装レビュー第6回）は材料ではなく答えの宛名。CLI だけが付ける
    const op = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const withOp: ClientMessage = { t: 'revive_session', card_id: CARD_ID, op }
    expect(JSON.stringify(withOp)).toBe(
      `{"t":"revive_session","card_id":"${CARD_ID}","op":"${op}"}`,
    )
  })

  it('recall_session', () => {
    // 4箇所同期の最後の1つ（名前付け設計§7-1）。Rust 側
    // `client_messageは全種が往復する` が固定している綴りと1文字も違わないこと。
    // **カードIDを持たない**（カードはまだ無い）
    const session = '11111111-2222-3333-4444-555555555555'
    const 指名なし: ClientMessage = {
      t: 'recall_session',
      claude_session_id: session,
      permission_mode: null,
    }
    expect(JSON.stringify(指名なし)).toBe(
      `{"t":"recall_session","claude_session_id":"${session}","permission_mode":null}`,
    )

    // `agent_id` は **`spawn` と同じで、選択肢が無い場面ではキーごと省く**
    const 指名あり: ClientMessage = {
      t: 'recall_session',
      claude_session_id: session,
      permission_mode: 'acceptEdits',
      agent_id: '66666666-7777-8888-9999-000000000000',
    }
    expect(JSON.stringify(指名あり)).toBe(
      `{"t":"recall_session","claude_session_id":"${session}",` +
        `"permission_mode":"acceptEdits","agent_id":"66666666-7777-8888-9999-000000000000"}`,
    )
  })

  it('set_nickname', () => {
    // 4箇所同期の最後の1つ（名前付け設計§5-1）。Rust 側
    // `client_messageは全種が往復する` が固定している綴りと1文字も違わないこと。
    // **運ぶのはカードIDだけ**——宛先の CLI セッションはサーバが記録から引く
    const 付ける: ClientMessage = {
      t: 'set_nickname',
      card_id: CARD_ID,
      nickname: 'あとで直すやつ',
    }
    expect(JSON.stringify(付ける)).toBe(
      `{"t":"set_nickname","card_id":"${CARD_ID}","nickname":"あとで直すやつ"}`,
    )

    // 消すときは `null` を運ぶ。**キーごと省かない**——省くと「触っていない」と
    // 区別が付かなくなる
    const 消す: ClientMessage = {
      t: 'set_nickname',
      card_id: CARD_ID,
      nickname: null,
    }
    expect(JSON.stringify(消す)).toBe(
      `{"t":"set_nickname","card_id":"${CARD_ID}","nickname":null}`,
    )
  })

  it('SessionMeta はモデルを3つのフィールドで運ぶ', () => {
    // 確定値と要求値を同じ入れ物に潰すと、CLI に拒否されたときに画面が
    // 嘘をつき続ける（設計§5）。Rust 側の
    // `確定したモデルと切替を要求した値は別のフィールドで運ばれる` と対になる
    const raw =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"model":"claude-opus-5","model_label":"Opus 5",' +
      '"model_requested":"sonnet","status":{"kind":"unknown"},"subagent_active":0,' +
      '"last_activity_at":1,"last_assistant_message":null,"created_at":1,"hooks_seen":false,' +
      '"agent_id":null,"agent_connected":true,"account":null,"toml_account":null}'
    const meta = JSON.parse(raw) as SessionMeta
    expect(meta.model).toBe('claude-opus-5')
    expect(meta.model_label).toBe('Opus 5')
    expect(meta.model_requested).toBe('sonnet')
  })

  it('まだ名乗っていないモデルは null で届く', () => {
    // キーごと消えるのではなく null。「モデルが無い」ではなく
    // 「まだ CLI が名乗っていない」を表す
    const raw =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"model":null,"model_label":null,"model_requested":null,' +
      '"status":{"kind":"starting"},"subagent_active":0,' +
      '"last_activity_at":1,"last_assistant_message":null,"created_at":1,"hooks_seen":false,' +
      '"agent_id":null,"agent_connected":true,"account":null,"toml_account":null}'
    const meta = JSON.parse(raw) as SessionMeta
    expect(meta.model).toBeNull()
    expect(meta.model_label).toBeNull()
    expect(meta.model_requested).toBeNull()
  })

  it('SessionMeta は hooks_seen を持つ', () => {
    // Rust 側 `session_metaが往復する` と同じ形。片方だけ足すと
    // 「繋がるのに警告が出ない」状態になる
    const raw =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"status":{"kind":"unknown"},"subagent_active":0,"last_activity_at":1,' +
      '"last_assistant_message":null,"created_at":1,"hooks_seen":false,' +
      '"agent_id":null,"agent_connected":true,"account":null,"toml_account":null}'
    const meta = JSON.parse(raw) as SessionMeta
    expect(meta.hooks_seen).toBe(false)
  })

  it('SessionMeta は PC の帰属と接続の鮮度を運ぶ', () => {
    // Rust 側 `session_metaのPCまわりは省略できない` と対になる。
    // `agent_connected` は `status` を上書きせず、その鮮度だけを表す——
    // 「作業中（接続断）」と見えるのが要件2-3 の充足形
    const raw =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"model":null,"model_label":null,"model_requested":null,' +
      '"status":{"kind":"working"},"subagent_active":0,"last_activity_at":1,' +
      '"last_assistant_message":null,"created_at":1,"hooks_seen":true,' +
      '"agent_id":"11111111-1111-1111-1111-111111111111",' +
      '"agent_connected":false,"account":"mao","toml_account":null,"session_title":null}'
    const meta = JSON.parse(raw) as SessionMeta
    expect(meta.agent_id).toBe('11111111-1111-1111-1111-111111111111')
    expect(meta.agent_connected).toBe(false)
    expect(meta.account).toBe('mao')
    // 切断していても、最後に知っていた状態はそのまま残る
    expect(meta.status.kind).toBe('working')
  })

  it('ローカルモードでは PC の帰属が null で届く', () => {
    // セッションホストという単位が存在しないので、埋めるべき値が無い。
    // 「1台だけの PC」を表す ID を作って埋めてはいけない（後から本物が繋がったときに
    // 区別できなくなる）
    const raw =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"model":null,"model_label":null,"model_requested":null,' +
      '"status":{"kind":"starting"},"subagent_active":0,"last_activity_at":1,' +
      '"last_assistant_message":null,"created_at":1,"hooks_seen":false,' +
      '"agent_id":null,"agent_connected":true,"account":null,"toml_account":null}'
    const meta = JSON.parse(raw) as SessionMeta
    expect(meta.agent_id).toBeNull()
    expect(meta.account).toBeNull()
    expect(meta.agent_connected).toBe(true)
  })

  it('申告したアカウントと帰属したアカウントは別々に届く', () => {
    // Rust 側 `申告したアカウントと帰属したアカウントは別々に運ばれる` と対になる。
    // toml に他人の名前を書いても帰属（account）は動かない——**見ているのが
    // 申告ではなく接続だから**（設計§8-5）。両方が線を渡ってくるので、
    // 画面は「名乗った名前」と「実際の持ち主」を並べて出せる
    const raw =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"model":null,"model_label":null,"model_requested":null,' +
      '"status":{"kind":"idle"},"subagent_active":0,"last_activity_at":1,' +
      '"last_assistant_message":null,"created_at":1,"hooks_seen":true,' +
      '"agent_id":null,"agent_connected":true,' +
      '"account":"わたし","toml_account":"よその人"}'
    const meta = JSON.parse(raw) as SessionMeta
    expect(meta.account).toBe('わたし')
    expect(meta.toml_account).toBe('よその人')
  })

  it('SessionMeta はセッション名を運ぶ', () => {
    // Rust 側 `session_metaはセッション名を運ぶ` と対になる。
    // 名前は CLI が最初のターンのあとに付けるので、**起こした直後は必ず null**。
    const 名前あり =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"model":null,"model_label":null,"model_requested":null,' +
      '"status":{"kind":"idle"},"subagent_active":0,"last_activity_at":1,' +
      '"last_assistant_message":null,"created_at":1,"hooks_seen":true,' +
      '"agent_id":null,"agent_connected":true,"account":null,"toml_account":null,' +
      '"session_title":"TODOを完了に変更し作業内容をまとめる"}'
    expect((JSON.parse(名前あり) as SessionMeta).session_title).toBe(
      'TODOを完了に変更し作業内容をまとめる',
    )

    // **欄ごと無い形も来る**——名前の欄を知らない古い版の PC が名乗ると、
    // サーバはそれをそのまま運ぶ。読む側は `undefined` を受け取るので、
    // 画面は「まだありません」を出す側へ倒す（フェーズ4）。
    //
    // この節の他の JSON リテラルが `session_title` を持たないのは**わざと**で、
    // どれも欄が増える前の名乗りをそのまま残してある。
    const 名前の欄が無い =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"model":null,"model_label":null,"model_requested":null,' +
      '"status":{"kind":"idle"},"subagent_active":0,"last_activity_at":1,' +
      '"last_assistant_message":null,"created_at":1,"hooks_seen":true,' +
      '"agent_id":null,"agent_connected":true,"account":null,"toml_account":null}'
    expect((JSON.parse(名前の欄が無い) as SessionMeta).session_title).toBeUndefined()
  })

  it('SessionMeta は利用者が付けた名前を運ぶ', () => {
    // Rust 側 `session_metaは利用者が付けた名前を運ぶ` と対になる。
    // **CLI が付ける `session_title` とは別の欄**で、互いを潰さない
    const 両方ある =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"model":null,"model_label":null,"model_requested":null,' +
      '"status":{"kind":"idle"},"subagent_active":0,"last_activity_at":1,' +
      '"last_assistant_message":null,"created_at":1,"hooks_seen":true,' +
      '"agent_id":null,"agent_connected":true,"account":null,"toml_account":null,' +
      '"session_title":"TODOを完了に変更し作業内容をまとめる",' +
      '"nickname":"あとで直すやつ"}'
    const meta = JSON.parse(両方ある) as SessionMeta
    expect(meta.nickname).toBe('あとで直すやつ')
    expect(meta.session_title).toBe('TODOを完了に変更し作業内容をまとめる')

    // **欄ごと無い形も来る**——名前の欄を知らない古い版の PC が名乗る場合。
    // 読む側は `undefined` を受け取るので、画面は「付けていない」側へ倒す
    const 名前の欄が無い =
      '{"card_id":"' +
      CARD_ID +
      '","project":"/dev/app","claude_session_id":null,' +
      '"permission_mode":null,"model":null,"model_label":null,"model_requested":null,' +
      '"status":{"kind":"idle"},"subagent_active":0,"last_activity_at":1,' +
      '"last_assistant_message":null,"created_at":1,"hooks_seen":true,' +
      '"agent_id":null,"agent_connected":true,"account":null,"toml_account":null}'
    expect((JSON.parse(名前の欄が無い) as SessionMeta).nickname).toBeUndefined()
  })

  it('メモの宛先が Rust と同じ綴りで往復する', () => {
    // Rust 側 `メモの便は決まった綴りで線に乗る` と対になる。
    //
    // **AnnotationTarget の欄の形には見張りが無い。** 台帳（cli_surface）が
    // 突き合わせているのは口の種別（`t` の綴り）の在否だけで、中身の欄は見ない。
    // この対だけがズレを捕まえる
    const 全体 = '{"t":"memo_list","target":{"t":"global"}}'
    const message = JSON.parse(全体) as ClientMessage
    expect(message.t).toBe('memo_list')
    if (message.t === 'memo_list') {
      expect(message.target.t).toBe('global')
    }

    // **セッション宛ては欄を1つ持つ。** 綴りを違えるとサーバが宛先を解釈できない
    const セッション =
      '{"t":"memo_list","target":{"t":"session","claude_session_id":"' +
      SESSION_ID +
      '"}}'
    const 宛先 = (JSON.parse(セッション) as ClientMessage & { t: 'memo_list' })
      .target
    expect(宛先.t).toBe('session')
    if (宛先.t === 'session') {
      expect(宛先.claude_session_id).toBe(SESSION_ID)
    }

    // 組み立てた側も同じ綴りになること（受けるだけでなく送る側も見る）
    const 送る: AnnotationTarget = { t: 'session', claude_session_id: SESSION_ID }
    expect(JSON.stringify({ t: 'memo_list', target: 送る })).toBe(セッション)
  })

  it('メモの一覧が Rust と同じ綴りで届く', () => {
    // **checked_at は空だと欄ごと消える**（Rust 側の skip_serializing_if）。
    // null で来るのではないので、`=== null` で見ると未チェックを取り落とす
    const raw =
      '{"t":"memos","target":{"t":"global"},"memos":[{"id":"' +
      MEMO_ID +
      '","body":{"blocks":[]},"noted_at":1700000000000}]}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('memos')
    if (message.t === 'memos') {
      expect(message.target.t).toBe('global')
      expect(message.memos).toHaveLength(1)
      const memo: MemoView = message.memos[0]
      expect(memo.id).toBe(MEMO_ID)
      expect(memo.noted_at).toBe(1700000000000)
      // **欄が無い**ことを見る。null ではない
      expect('checked_at' in memo).toBe(false)
      expect(memo.checked_at).toBeUndefined()
    }
  })

  it('チェック済みは checked_at を持って届く', () => {
    const raw =
      '{"t":"memos","target":{"t":"global"},"memos":[{"id":"' +
      MEMO_ID +
      '","body":{"blocks":[]},"noted_at":1700000000000,"checked_at":1700000001000}]}'
    const message = JSON.parse(raw) as ServerMessage
    if (message.t === 'memos') {
      expect(message.memos[0].checked_at).toBe(1700000001000)
    }
  })

})

/**
 * 構造化ビューのノード（設計§3）。Rust 側 `crates/protocol/src/lib.rs` の
 * `nodeは全バリアントが往復する` と同じ形を、こちら側でも固定しておく。
 */
describe('構造化ビューのノード', () => {
  it('全種別が kind 付きの形で解釈できる', () => {
    const raws: string[] = [
      '{"kind":"user_message","text":"テストを流して"}',
      '{"kind":"assistant_text","text":"了解しました"}',
      '{"kind":"thinking","text":"まず失敗を確認する"}',
      '{"kind":"tool_call","name":"Edit","input":{"old_string":"a"},"result":null,"status":"pending","subagent":null}',
      '{"kind":"subagent","agent_type":"Explore","spawn_depth":1}',
      '{"kind":"queued_message","text":"あとで直して","taken":false}',
      // **`queue-operation` はもう未知ではない**（作業中に送った追加メッセージ 設計§2-1）。
      // 例に使い続けると、次に読む人が分類を取り違える
      '{"kind":"unknown","record_type":"atis-latch","raw":{"type":"atis-latch"}}',
    ]
    const kinds = raws.map((raw) => (JSON.parse(raw) as Node).kind)
    expect(kinds).toEqual([
      'user_message',
      'assistant_text',
      'thinking',
      'tool_call',
      'subagent',
      'queued_message',
      'unknown',
    ])
  })

  it('サブエージェント付きのツールコールを解釈できる', () => {
    const raw =
      '{"id":"11111111-2222-3333-4444-555555555555","parent":null,' +
      '"node":{"kind":"tool_call","name":"Agent","input":{"prompt":"調査して"},' +
      '"result":null,"status":"pending","subagent":' +
      '{"agent_type":"Explore","transcript_path":"subagents/agent-001.jsonl","spawn_depth":1}},' +
      '"ts":1700000000123}'
    const node = JSON.parse(raw) as TreeNode
    expect(node.parent).toBeNull()
    expect(node.node.kind).toBe('tool_call')
    if (node.node.kind === 'tool_call') {
      // サブエージェント起動ツールの実名は v2.1.220 の実データでは `Agent`
      expect(node.node.name).toBe('Agent')
      expect(node.node.subagent?.spawn_depth).toBe(1)
    }
  })

  it('transcript_append は TreeNode の配列で届く', () => {
    const raw =
      '{"t":"transcript_append","card_id":"' +
      CARD_ID +
      '","nodes":[{"id":"n1","parent":null,"node":{"kind":"thinking","text":"考え中"},"ts":1}]}'
    const message = JSON.parse(raw) as ServerMessage
    expect(message.t).toBe('transcript_append')
    if (message.t === 'transcript_append') {
      expect(message.nodes[0].node.kind).toBe('thinking')
      expect(message.snapshot).toBeUndefined()
    }
  })

  it('transcript_append の snapshot と transcript_reset の history_through_ms を読める', () => {
    const snapshotRaw =
      '{"t":"transcript_append","card_id":"' +
      CARD_ID +
      '","nodes":[],"snapshot":true}'
    const snapshot = JSON.parse(snapshotRaw) as ServerMessage
    if (snapshot.t === 'transcript_append') {
      expect(snapshot.snapshot).toBe(true)
      expect(snapshot.more).toBeUndefined()
    } else {
      throw new Error('transcript_append として読めていない')
    }

    const partRaw =
      '{"t":"transcript_append","card_id":"' + CARD_ID + '","nodes":[],"snapshot":true,"more":true}'
    const part = JSON.parse(partRaw) as ServerMessage
    if (part.t === 'transcript_append') {
      expect(part.more).toBe(true)
    } else {
      throw new Error('transcript_append として読めていない')
    }

    const resetRaw =
      '{"t":"transcript_reset","card_id":"' +
      CARD_ID +
      '","history_through_ms":1700000000123}'
    const reset = JSON.parse(resetRaw) as ServerMessage
    if (reset.t === 'transcript_reset') {
      expect(reset.history_through_ms).toBe(1700000000123)
    } else {
      throw new Error('transcript_reset として読めていない')
    }

    const oldReset = JSON.parse(
      '{"t":"transcript_reset","card_id":"' + CARD_ID + '"}',
    ) as ServerMessage
    if (oldReset.t === 'transcript_reset') {
      expect(oldReset.history_through_ms).toBeUndefined()
    } else {
      throw new Error('transcript_reset として読めていない')
    }
  })
})

describe('状態のラベル', () => {
  it('全ての状態に日本語のラベルがある', () => {
    const all: SessionStatus[] = [
      { kind: 'starting' },
      { kind: 'working' },
      { kind: 'waiting_permission' },
      { kind: 'waiting_input' },
      { kind: 'waiting_subagents' },
      { kind: 'stalled' },
      { kind: 'ended', ok: true },
      { kind: 'ended', ok: false },
      { kind: 'unknown' },
    ]
    for (const status of all) {
      expect(statusLabel(status)).not.toBe('')
    }
  })

  it('終了しているかを判定できる', () => {
    expect(isEnded({ kind: 'ended', ok: true })).toBe(true)
    expect(isEnded({ kind: 'ended', ok: false })).toBe(true)
    expect(isEnded({ kind: 'working' })).toBe(false)
  })

  it('権限モードの表から表示名と危険度を引ける', () => {
    expect(permissionModeLabel('default')).toBe('手動確認')
    expect(permissionModeLabel('bypassPermissions')).toBe('自動承認')
    // まだ分からない状態を「不明」と出せること（空欄にしない）
    expect(permissionModeLabel(null)).toBe('不明')

    // 危険なモードほど目立つ見た目になる
    expect(permissionModeTone('bypassPermissions')).not.toBe(
      permissionModeTone('default'),
    )
    expect(permissionModeTone('dontAsk')).toBe(
      permissionModeTone('bypassPermissions'),
    )
  })

  it('プランは、危険度ではなく専用の色で決まる', () => {
    /*
      **プランは危険度が低いのではなく、危険度の軸に乗らない**（細かい修正 設計§3-1）。
      計画を立てるだけで何も実行しないので「どれくらい危ないか」で位置が決まらない。

      長らく `danger: 'low'` として**手動確認とまったく同じ無彩色**を返していた。
    */
    expect(permissionModeTone('plan')).not.toBe(permissionModeTone('default'))
    expect(permissionModeTone('plan')).toContain('blue-400')
  })

  it('プランは自分の地を持つ（カードの札が地を二重に足さない）', () => {
    // `SessionTile` の `chipGround` は「トーンに `bg-` が無いときだけ `bg-muted` を足す」
    // 作りなので、**自分の地を持った瞬間にその手当てが外れる**。これは正しい挙動だが、
    // 気づかずに戻すと札だけ灰色に戻る
    expect(permissionModeTone('plan')).toContain('bg-')
    expect(permissionModeTone('default')).not.toContain('bg-')
  })

  it('他の5モードの色は変わっていない', () => {
    // 直すのはプランだけ（設計§3-2）。6つのうち4つは Claude Code と既に一致しており、
    // 「編集自動承認」は §3-4 の理由で据え置いている
    expect(permissionModeTone('default')).toBe('border-border text-muted-foreground')
    expect(permissionModeTone('acceptEdits')).toBe(
      'border-amber-500/50 bg-amber-500/10 text-amber-300',
    )
    expect(permissionModeTone('auto')).toBe(permissionModeTone('acceptEdits'))
    expect(permissionModeTone('dontAsk')).toBe('border-red-500/60 bg-red-500/15 text-red-300')
    expect(permissionModeTone('bypassPermissions')).toBe(permissionModeTone('dontAsk'))
  })

  it('危険度の関係は保たれている（プランが自動承認より目立たない）', () => {
    // 一覧の目的は「見るべきものが埋もれないこと」。プランへ色を付けたせいで
    // 自動承認のセッションが埋もれたら、この工事は失敗である
    expect(permissionModeTone('bypassPermissions')).toContain('red')
    expect(permissionModeTone('plan')).not.toContain('red')
  })

  it('選択欄の色は、枠ではなく地で出す（枠は見えないくらいの薄さだけ）', () => {
    const modes = [null, ...PERMISSION_MODES.map((mode) => mode.value)]
    for (const mode of modes) {
      const face = permissionModeFace(mode)
      expect(face, `${mode} に地が無い`).toMatch(/(^| )bg-/)
      const edge = /(?:^| )border-[a-z]+(?:-\d+)?\/(\d+)(?: |$)/.exec(face)
      expect(edge, `${mode} の枠が薄さを持っていない`).not.toBeNull()
      expect(Number(edge?.[1]), `${mode} の枠が濃い`).toBeLessThanOrEqual(15)
    }
    expect(permissionModeFace('plan')).toContain('blue-400')
    expect(permissionModeFace('dontAsk')).toBe(permissionModeFace('bypassPermissions'))
    expect(permissionModeFace('auto')).toBe(permissionModeFace('acceptEdits'))
    expect(permissionModeFace('bypassPermissions')).not.toBe(permissionModeFace('default'))
    expect(permissionModeFace('acceptEdits')).not.toBe(permissionModeFace('default'))
  })

  it('一覧のカードの札は、左の太い帯の形を保つために枠の色を持ち続ける', () => {
    expect(permissionModeTone('bypassPermissions')).toContain('border-red-500/60')
  })

  it('接続の印は、静止・明滅・エラーで分かれる', () => {
    // 細かい修正 設計§3-6。**接続済みは静止**——ここが動くと、正常なのに何か
    // 起きているように見える
    expect(connectionDot('open')).toBe('bg-cyan-400')
    expect(connectionDot('connecting')).toContain('animate-pulse')
    expect(connectionDot('closed')).toContain('rose')
    // **新しい色を増やしていない**（役割色の dot と同じ綴り）
    for (const state of ['open', 'connecting', 'closed'] as const) {
      expect(connectionDot(state)).toMatch(/bg-(cyan|amber|rose)-400/)
    }
  })

  it('表に無いモードでも落ちずにそのまま表示する', () => {
    // CLI がモードを増やしても画面が壊れないこと（union 型にしない理由そのもの）
    const info = permissionModeInfo('まだ知らないモード')
    expect(info.label).toBe('まだ知らないモード')
    expect(permissionModeLabel('まだ知らないモード')).toBe('まだ知らないモード')
    expect(permissionModeTone('まだ知らないモード')).not.toBe('')
  })

  it('切替で到達できないモードが表に印として入っている', () => {
    // Shift+Tab の巡回は起動条件とアカウントで変わる（設計§11 の実測）。
    // 押す前に分かることは押す前に出す
    const reach = (value: string) =>
      PERMISSION_MODES.find((mode) => mode.value === value)?.reach
    expect(reach('default')).toBe('cycle')
    expect(reach('acceptEdits')).toBe('cycle')
    expect(reach('plan')).toBe('cycle')
    expect(reach('auto')).toBe('conditional')
    expect(reach('dontAsk')).toBe('launch-only')
    expect(reach('bypassPermissions')).toBe('launch-required')
  })

  it('フック未受信による不明だけを見分けられる', () => {
    // ただの「不明」と出すと利用者は打つ手が分からない。原因を名指しできるときはする
    const base: SessionMeta = {
      card_id: CARD_ID,
      project: '/dev/app',
      claude_session_id: null,
      resumed_from: null,
      permission_mode: null,
      model: null,
      model_label: null,
      model_requested: null,
      status: { kind: 'unknown' },
      subagent_active: 0,
      last_activity_at: 0,
      last_assistant_message: null,
      created_at: 0,
      hooks_seen: false,
      agent_id: null,
      agent_connected: true,
      account: null,
      toml_account: null,
      session_title: null,
      position: 0,
      nickname: null,
      branched_from: null,
      context_usage: null,
      rate_limits: null,
      cost: null,
    }
    expect(isHookSilent(base)).toBe(true)
    expect(isHookSilent({ ...base, hooks_seen: true })).toBe(false)
    expect(isHookSilent({ ...base, status: { kind: 'working' } })).toBe(false)
  })
})

/**
 * 状態から見た目を決める（カード設計§8）。
 *
 * 見た目そのものはテストで捕まらないが、**状態から何を選んだか**は捕まる。
 * 判断を純関数へ集めてあるのはそのためで、部品はここが返した値を貼るだけにする。
 */
describe('状態から見た目を決める', () => {
  /** 9つの姿。**`ended` は ok で2つに割れる**ので、`kind` の数（8）とは合わない */
  const ALL: SessionStatus[] = [
    { kind: 'working' },
    { kind: 'stalled' },
    { kind: 'waiting_subagents' },
    { kind: 'waiting_input' },
    { kind: 'waiting_permission' },
    { kind: 'starting' },
    { kind: 'ended', ok: true },
    { kind: 'ended', ok: false },
    { kind: 'unknown' },
  ]

  const accentOf = (status: SessionStatus) =>
    (statusAccent(status) as Record<string, string>)['--tile-accent']
  const dimOf = (status: SessionStatus) =>
    (statusAccent(status) as Record<string, string>)['--tile-dim']
  const floorOf = (status: SessionStatus) =>
    (statusAccent(status) as Record<string, string>)['--tile-floor']

  it('回る輪を出すのは、作業中・停滞・サブ待ちのときだけ', () => {
    const moving = ALL.filter((status) => isMovingSession({ status, agent_connected: true }))
    expect(moving.map((status) => status.kind)).toEqual(['working', 'stalled', 'waiting_subagents'])
    expect(isMovingSession(undefined)).toBe(false)
  })

  it('線の切れたカードは、どの状態でも動いていると言わない', () => {
    for (const meta of disconnectedMetas('a')) {
      expect(isMovingSession(meta), JSON.stringify([meta.status, meta.stopped_from])).toBe(false)
    }
  })

  it('9つの姿それぞれに動きの種類が対応づいている', () => {
    // 作業中＝速く回る／停滞＝遅く回る／入力待ち＝呼吸／承認待ち＝揺れ／残りは動かさない
    expect(statusMotion({ kind: 'working' })).toBe('spin-fast')
    expect(statusMotion({ kind: 'stalled' })).toBe('spin-slow')
    expect(statusMotion({ kind: 'waiting_input' })).toBe('breathe')
    // **サブ待ちは入力待ちと同じ明滅。** 色が違うので混ざらない（設計§14）
    expect(statusMotion({ kind: 'waiting_subagents' })).toBe('breathe')
    expect(statusMotion({ kind: 'waiting_permission' })).toBe('shake')
    expect(statusMotion({ kind: 'starting' })).toBe('still')
    expect(statusMotion({ kind: 'ended', ok: true })).toBe('still')
    expect(statusMotion({ kind: 'ended', ok: false })).toBe('still')
    expect(statusMotion({ kind: 'unknown' })).toBe('still')
  })

  it('9つの姿それぞれに記号が対応づいている', () => {
    // **色が消える環境でも、動きを止めても残る**のは記号と文字だけ（設計§8-4）。
    // 入力待ちは `DESIGN.md` §14.1「Filled / Solid 主体」へ寄せて `▶`（塗り）にした
    expect(ALL.map(statusGlyph)).toEqual(['⟳', '‖', '☕', '▶', '!', '◌', '✓', '✕', '?'])
  })

  it('輪の色が4種類しか現れない', () => {
    // 1つの画面で色符号化に使えるのは6色まで（調査§4-4）。7色から畳んだ。
    // **終了を `neutral` へ移したので、いまは4色**——役割表の Positive は
    // 「操作が成功した合図」で、「もう動いていない」こととは違う（利用者の判断）
    expect(new Set(ALL.map(accentOf)).size).toBe(4)
  })

  it('同じ色を持つものは、記号で分かれている', () => {
    // 色だけでは見分けられないことを承知で畳んだので、記号が最後の砦になる。
    // **停滞は進行中（Primary）へ移した**（2026-08-26）——作業中の一種なので同じ
    // シアンにし、弱さは太さと濃さで作る。**起動中と終了は同じ灰**にしてある——
    // どちらも「動いていない・対処が要らない」ので、静かな側でまとめている
    //
    // **2つ組ではなく群で見る。** サブ待ちが入ってシアンが3つになったため（設計§14）、
    // 対で書くと組み合わせを書き漏らす。**実際の色で束ねて、群ごとに記号が全部違うこと**
    // を見れば、何色が何個になっても同じ検査で足りる
    const 群ごと = new Map<string, SessionStatus[]>()
    for (const status of ALL) {
      const 色 = accentOf(status)
      群ごと.set(色, [...(群ごと.get(色) ?? []), status])
    }
    for (const [色, 仲間] of 群ごと) {
      expect(仲間.length, `${色} が1つだけ`).toBeGreaterThan(1)
      const 記号 = 仲間.map(statusGlyph)
      expect(new Set(記号).size, `${色} の記号: ${記号.join('')}`).toBe(仲間.length)
    }
    // シアンは3つ（作業中・停滞・サブ待ち）。畳んだ結果をここで固定しておく
    expect(群ごと.get(accentOf({ kind: 'working' }))?.length).toBe(3)
  })

  it('色を伏せても、記号と文言だけで9つの姿を判別できる', () => {
    // ハイコントラストの環境では輪が丸ごと消える（調査§6-4）。そこでも状態が読めること
    const 手掛かり = ALL.map((status) => statusGlyph(status) + statusLabel(status))
    expect(new Set(手掛かり).size).toBe(ALL.length)
  })

  it('輪の薄い側の濃さが、カードの地に対して 3:1 を満たす値になっている', () => {
    // **周期の一部だけ状態が読めなくなる**という壊れ方なので、目で見ても気づけない。
    //
    // **模型は設計§9-2-1 のとおり**——合成の相手はページ地（`#0a0a0a`）、判定の相手は
    // カードの地（`#171717`）。いまは合成の相手を PJT 枠の地（`#18181b`）、判定の相手を
    // カードの地（`#202024`）にして引き直してある。§9-2-1 が公表している旧5色の最小α（琥珀 0.472 /
    // 橙 0.625 / 緑 0.591 / 灰 0.589 / 赤 0.744）を**この模型で再現できることを確かめて
    // から**、いまの5色へ当てた（差 ±0.0004。フェーズ8）。
    //
    // **比の数値を書き添えるときは、この模型で引き直すこと。** 前の版はここに
    // 7.62 / 6.88 / 4.36 / 5.87 / 3.14 と書いてあったが、**どの模型でも再現できない
    // 数値**だった。値そのものは検査が守るが、**コメントの数字は誰も守らない**。
    expect(floorOf({ kind: 'working' })).toBe('50%') // Cyan・最小α 0.477
    expect(floorOf({ kind: 'waiting_input' })).toBe('55%') // Amber・0.523
    expect(floorOf({ kind: 'starting' })).toBe('60%') // Slate・0.589
    expect(floorOf({ kind: 'unknown' })).toBe('70%') // Coral・0.676

    // **静止しているときに塗る濃さは、床より濃くてよい。** 見た目の明るさを揃える
    // ぶんだけ床から上げてある（実物を見た判断・2026-08-26）
    expect(dimOf({ kind: 'working' })).toBe('70%') // Cyan・5.16:1
    expect(dimOf({ kind: 'waiting_permission' })).toBe('75%') // Amber・4.97:1
    // **停滞は作業中と同じシアンなので、濃さで弱さを作る**（2026-08-26）。
    // `primary` の床（50%）は割らない
    expect(dimOf({ kind: 'stalled' })).toBe('55%') // Cyan・作業中の 70% より弱い
    expect(dimOf({ kind: 'unknown' })).toBe('90%') // Coral・4.50:1

    // **起動中だけ床を割っていた**（55% で 2.77:1）。床まで上げた（フェーズ8）
    expect(dimOf({ kind: 'starting' })).toBe('60%') // Slate・3.07:1

    // **終了だけ群より静かにする。** 起動中と同じ灰だが、一覧でいちばん数が多く、
    // 対処が要らない唯一の群である（設計§8-3-1）。
    //
    // **これは床を割る。意図して割る**（設計§9-2-3）——判別は記号と文言が担って
    // おり、輪は補強にすぎない（§8-4。ハイコントラストでは丸ごと消える前提）
    expect(dimOf({ kind: 'ended', ok: true })).toBe('35%') // 1.80:1・床(60%)を割る
  })

  it('どの群にも、床と、床以上の濃さがある', () => {
    // **1つの値に2つの役割を持たせない**（設計§9-2-2）。呼吸の底は `--tile-floor`、
    // 静止時に塗る濃さは `--tile-dim` で、**兼ねると呼吸の幅を広げられない**——
    // 底を下げると、呼吸しない停滞・権限確認待ちまで暗くなる
    const 数 = (v: string) => Number(v.replace('%', ''))
    for (const status of ALL) {
      const 床 = 数(floorOf(status))
      expect(床).toBeGreaterThan(0)
      // 終了だけは意図して割る（上のテスト）。それ以外は床以上であること
      if (status.kind === 'ended' && status.ok) continue
      expect(数(dimOf(status))).toBeGreaterThanOrEqual(床)
    }
  })

  it('文字色は状態ごとに変わり、輪と同じ表から引いている', () => {
    // 表を2つに割ると、同じ状態が場所によって違う色になる（設計§8-3）。
    // **輪と同じ4色**——終了を Neutral へ戻したぶん、こちらも1つ減る
    expect(new Set(ALL.map(statusTextTone)).size).toBe(4)
    expect(statusTextTone({ kind: 'working' })).not.toBe(
      statusTextTone({ kind: 'waiting_permission' }),
    )
  })

  it('セッション画面の●も同じ表から引いている', () => {
    // 一覧は●をやめたが、セッション画面には残る（設計§8-5）。**色は4色へ追随する**
    expect(new Set(ALL.map(statusTone)).size).toBe(4)
    // **起動中と終了は同じ灰**（設計§8-1-2）。どちらも「動いていない・対処が要らない」
    // ので静かな側でまとめてある。分けるのは記号（`◌` / `✓`）の役目
    expect(statusTone({ kind: 'starting' })).toBe(
      statusTone({ kind: 'ended', ok: true }),
    )
    // **停滞は作業中と同じ**（2026-08-26）。入力待ちと同じに見えるのを直した
    expect(statusTone({ kind: 'stalled' })).toBe(statusTone({ kind: 'working' }))
    expect(statusTone({ kind: 'stalled' })).not.toBe(
      statusTone({ kind: 'waiting_input' }),
    )
  })
})

/**
 * 戻せるかの判定（復旧設計§3-1・§3-2）。
 *
 * サーバ側の同じ規則（`SessionMeta::revivable`）と突き合わせる台帳は作らない（§3-3）。
 * ずれても「押せてしまってサーバが断る」に倒れるだけで、危険側にはならない。
 */
describe('戻せるかの判定', () => {
  const AGENT_ID = '99999999-9999-9999-9999-999999999999'

  function card(overrides: Partial<SessionMeta> = {}): SessionMeta {
    return {
      card_id: CARD_ID,
      project: '/dev/app',
      // 戻す先。**製品の経路では必ず埋まる**（起動時に採番して渡すため）が、
      // 記録の形の上では NULL を取りうる
      claude_session_id: '22222222-2222-2222-2222-222222222222',
      resumed_from: null,
      permission_mode: 'bypassPermissions',
      model: null,
      model_label: null,
      model_requested: null,
      status: { kind: 'working' },
      subagent_active: 0,
      last_activity_at: 0,
      last_assistant_message: null,
      created_at: 0,
      hooks_seen: true,
      agent_id: null,
      agent_connected: false,
      account: null,
      toml_account: null,
      session_title: null,
      position: 0,
      nickname: null,
      branched_from: null,
      context_usage: null,
      rate_limits: null,
      cost: null,
      ...overrides,
    }
  }

  it('接続断のカードは戻せる', () => {
    expect(reviveState(card(), null)).toEqual({ kind: 'ready' })
  })

  it('終了したカードも戻せる', () => {
    // 繋がっていても、擬似ターミナルが消えていれば実体は無い（設計§3-1 の B）
    const ended = card({
      agent_connected: true,
      status: { kind: 'ended', ok: true },
    })
    expect(reviveState(ended, null)).toEqual({ kind: 'ready' })
  })

  it('実体があるカードでは、そもそもボタンを出さない', () => {
    const live = card({ agent_connected: true })
    expect(reviveState(live, null)).toEqual({ kind: 'live' })
    // 出さないのはこの1通りだけ。残りは出したうえで押せなくする（設計§3-2）
    expect(reviveReason({ kind: 'live' })).toBeNull()
  })

  it('呼び戻す先が無いカードは、理由を出して押させない', () => {
    const state = reviveState(card({ claude_session_id: null }), null)
    expect(state).toEqual({ kind: 'no-target' })
    expect(reviveReason(state)).toBe('呼び戻す先が記録されていません')
  })

  it('PC が繋がっていなければ、そう言う', () => {
    const remote = card({ agent_id: AGENT_ID })
    // 一覧に居ないときも、居るが切れているときも同じ言い方
    expect(reviveReason(reviveState(remote, null))).toBe(
      'この PC が繋がっていません',
    )
    expect(
      reviveReason(reviveState(remote, { connected: false, supports_revive: true })),
    ).toBe('この PC が繋がっていません')
  })

  it('名乗らない PC は、版が古いと言う', () => {
    const remote = card({ agent_id: AGENT_ID })
    const state = reviveState(remote, { connected: true })
    expect(state).toEqual({ kind: 'pc-old' })
    expect(reviveReason(state)).toBe('この PC の版が古くて対応していません')
  })

  it('在否を先に、能力を後に見る', () => {
    // 逆にすると、**知らない PC が「版が古い」と断られる**（設計§6-2）。
    // 存在しないことと古いことを言い分けられなくなる
    const remote = card({ agent_id: AGENT_ID })
    expect(reviveState(remote, null)).toEqual({ kind: 'pc-offline' })
  })

  it('ローカルモードでは PC の在否を理由にしない', () => {
    // `agents` は常に空なので、素直に引くと全カードが「PC が繋がっていません」になる
    expect(reviveState(card({ agent_id: null }), null)).toEqual({ kind: 'ready' })
  })

  it('名乗っている PC が繋がっていれば戻せる', () => {
    const remote = card({ agent_id: AGENT_ID })
    expect(
      reviveState(remote, { connected: true, supports_revive: true }),
    ).toEqual({ kind: 'ready' })
  })
})
