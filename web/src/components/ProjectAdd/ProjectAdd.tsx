/**
 * PJT の枠を足す（イシューグループ_2026_0805_0514 設計§13）。
 *
 * # ここが起動の唯一の入口になった
 *
 * 以前はパスを打ち込んで直接セッションを起こしていた。いまは**枠を足し、枠の「+」で
 * 起こす**——入口が1つになるので、「どちらから起こしたか」を覚えておく必要がない。
 * 追加したその場で1本起こしたい人は、設定のトグルで叶える（§12）。
 *
 * # 打ち込む道と辿る道の両方を置く
 *
 * Windows 側から貼ったパスが最短な場面は今までどおり残す。読み替え（`\` 区切り・
 * `\\wsl.localhost\...`・`C:\...`・引用符付き）は PC 側の `session/cwd.rs` が持って
 * いるので、**画面では一切触らない**——ここで正規化すると、`\` を名前に含む実在の
 * フォルダを開けなくなる。
 *
 * # 始まりは2つ
 *
 * ホーム（PC に聞く）と、最近使った場所（**サーバの記録から組み立てる**）。後者は
 * PC が寝ていても出せるのが要点で、開いた瞬間に候補が並ぶ（設計§13）。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { FolderBrowser } from '@/components/FolderBrowser/FolderBrowser'
import { HarnessCandidates } from '@/components/ProjectAdd/HarnessCandidates'
import { childOf, findFolders, listDir, type DirListing } from '@/lib/hostfs'
import {
  ancestorsOf,
  baseName,
  looksLikePath,
  parentOf,
  searchFolders,
  stripPathQuotes,
  type FolderCandidate,
  type FolderMatch,
} from '@/lib/folderSearch'
import { Button } from '@/components/ui/button'
import { CloseGlyph, PlusGlyph } from '@/components/ui/glyphs'
import { FileTypeIcon } from '@/components/ui/fileTypeIcon'
import { Input } from '@/components/ui/input'
import { mouseMoved } from '@/lib/pointer'
import type { ProjectKind } from '@/lib/protocol'
import { LOCAL_HOST } from '@/lib/routes'
import { sectionText } from '@/lib/sectionText'
import { useDialog } from '@/lib/useDialog'
import { getSessions } from '@/stores/sessions'
import { hasProject, useProjects } from '@/stores/projects'
import { useSettingsStore } from '@/stores/settings'

interface Props {
  disabled: boolean
  kind?: ProjectKind
}

export function ProjectAdd({ disabled, kind = 'project' }: Props) {
  const [open, setOpen] = useState(false)
  const text = sectionText(kind)

  return (
    <div className="flex flex-wrap items-center gap-2">
      {/*
        **文字から「＋」へ**（細かい修正 要件16・設計§4-3）。枠の中の「＋」と同じ形に
        なるので、**足す操作はどこでも同じ形**になる。

        **読み上げ用の名前を必ず付ける。** いまは文字がラベルを兼ねていたので、絵にすると
        読み上げでは何のボタンか分からなくなる
      */}
      <Button
        type="button"
        data-testid="project-add-open"
        variant="ghost"
        size="icon"
        className="size-11 pointer-fine:size-8"
        aria-label={text.addLabel}
        title={text.addLabel}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <PlusGlyph />
      </Button>
      {open && <AddSheet kind={kind} onClose={() => setOpen(false)} />}
    </div>
  )
}

/**
 * 重ねて出す（設計§13）。
 *
 * 一覧は「押して開く」ための画面なので、**選んでいるあいだ小窓の並びが動かない**
 * ことが要る。差し込む形にすると、開いた拍子に下の一覧がずれる。
 */
function AddSheet({ kind, onClose }: { kind: ProjectKind; onClose: () => void }) {
  const text = sectionText(kind)
  const isHarness = kind === 'harness'
  const agents = useSettingsStore((state) => state.settings.agents)
  const projects = useProjects()
  const dialog = useRef<HTMLDivElement>(null)
  useDialog(dialog, onClose, '[data-testid="project-add-path"]')
  const [typed, setTyped] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [start, setStart] = useState<{ host: string; path: string } | null>(null)
  // **同じ行を押し直しても辿り直せるようにする。** `start` だけだと値が変わらず、
  // 一度そこへ行って別の階層を掘ったあと、もう一度押しても何も起きない
  const [startSeq, setStartSeq] = useState(0)
  // いま開いている一覧。**検索の材料**にする（`FolderBrowser` から受け取る）
  const [listing, setListing] = useState<{ host: string; value: DirListing } | null>(null)
  // 検索結果のうち、いま選ばれている**パス**（Enter と ↑↓ で動く）。
  // 番号で持つと、候補の順位が後から変わったときに別のフォルダを選んでしまう
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  // PC のホームの下を名前で探した答え。**いま開いている一覧に関係なく**候補を足す。
  // どの PC への答えかも持つ（PC を切り替えたあとに前の PC の道を混ぜない）
  const [remoteFound, setRemoteFound] = useState<{ host: string; paths: string[] } | null>(null)

  /**
   * 候補は**登録されている PC 全部**（設計§17・§29）。
   *
   * 繋がっているものだけに絞ると、2つの困りごとが出る。
   *
   * - **全部寝ているとき**、宛先がローカルへ落ちる。サーバモードに「ローカル」という
   *   単位は無いので、できるのは一覧に出るだけで何もできない番兵の枠になる
   * - 起きているのが1台のとき、**寝ている PC を選ぶ道が画面から消える**。枠は寝ていても
   *   足せる必要があり（§17）、サーバ側も帰属しか見ていない。断っているのは画面だけだった
   *
   * 辿れないのは事実なので、そこは選んだあとに案内する（下記）。
   */
  const isLocal = agents.length === 0
  const needsTarget = agents.length > 1
  const [target, setTarget] = useState('')
  // 1台のときとローカルモードは選ぶ余地が無い（設計§13）
  const host = isLocal ? LOCAL_HOST : needsTarget ? target : agents[0].id
  // 選んだ PC が寝ているか。**辿る道だけを塞ぐ**（打ち込む道は残す）
  const asleep =
    !isLocal &&
    host !== '' &&
    agents.find((agent) => agent.id === host)?.connected === false

  /*
    **PC を切り替えたら、前の PC で選んだものを捨てる**（レビュー2回目で指摘）。
    残すと、前の PC のパスを**新しい PC の宛先で登録**してしまう。
  */
  const 前のPC = useRef(host)
  useEffect(() => {
    if (前のPC.current === host) {
      return
    }
    前のPC.current = host
    setPicked(null)
    setStart(null)
    setStartSeq((seq) => seq + 1)
    setListing(null)
    setTyped('')
    setSelectedPath(null)
  }, [host])

  /*
    **打ち終えて 200ms 後に、PC のホームの下のフォルダを名前で探す。** 下の一覧が
    どこを開いていても出るようにするため（材料が「いま開いている一覧の子」だけだと、
    未登録・未起動のフォルダは、その親を開いているときしか当たらない）。

    検索語が変わる・シートを閉じる・PC を切り替えると、走っている呼び出しを止める
    （古い答えが新しい検索語の候補を上書きしない）。失敗（古い PC・通信）は黙って
    手元の材料だけで続ける。寝ている PC へは問い合わせない。
  */
  const searchQuery = typed.trim()
  useEffect(() => {
    if (searchQuery === '' || looksLikePath(searchQuery) || host === '' || asleep) {
      setRemoteFound(null)
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      findFolders(host, searchQuery, controller.signal)
        .then((found) => {
          if (!controller.signal.aborted) {
            setRemoteFound({ host, paths: found.hits.map((hit) => hit.path) })
          }
        })
        .catch(() => {})
    }, 200)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [searchQuery, host, asleep])

  /**
   * 最近使った場所（設計§13）。
   *
   * 材料は**サーバの記録**にある（枠と、過去に起こしたカードの作業ディレクトリ）ので、
   * PC へ問い合わせずに出せる。新しいものから並べる。
   */
  const recent = useMemo(() => {
    const seen = new Set<string>()
    const out: { path: string; added: boolean }[] = []
    const push = (path: string) => {
      if (seen.has(path) || hasProject(host, path, 'harness')) {
        return
      }
      seen.add(path)
      out.push({ path, added: hasProject(host, path) })
    }
    for (const project of [...projects].reverse()) {
      if (project.host === host) {
        push(project.path)
      }
    }
    for (const meta of getSessions()) {
      // **別の PC の履歴を出さない**（レビューで指摘）。選んでいる PC でしか
      // 使っていないフォルダを、その PC の宛先で登録してしまうのを防ぐ
      if ((meta.agent_id ?? LOCAL_HOST) !== host) {
        continue
      }
      push(meta.project)
    }
    return out.slice(0, 8)
  }, [projects, host])

  /**
   * 探す材料（要望71）。**登録済み・過去のカードの作業フォルダ・親の階層・
   * いま開いている一覧の子・PC のホームの下を名前で探した答え**を積む。
   * 親の階層を入れるのは、`work` のような途中のフォルダ名でも、その場所へ
   * 直接飛べるようにするため。
   */
  const pool = useMemo(() => {
    const out: FolderCandidate[] = []
    const seen = new Set<string>()
    const push = (path: string) => {
      if (path === '' || path === '/' || seen.has(path)) {
        return
      }
      /*
        **PJT のシートには、ハーネスの枠を出さない。** 出して選ぶと、既にある枠が
        ハーネスから PJT へ**移ってしまう**（新しい枠が増えるだけではない）。
        最近使った場所と同じ判定を、履歴・一覧の子にも当てる（レビューで指摘）
      */
      if (!isHarness && hasProject(host, path, 'harness')) {
        return
      }
      seen.add(path)
      out.push({ path, added: hasProject(host, path, kind) })
      for (const ancestor of ancestorsOf(path)) {
        if (ancestor === '' || ancestor === '/' || seen.has(ancestor)) {
          continue
        }
        /*
          **親もハーネスの判定に通す**（レビュー2回目で指摘）。ハーネスの子
          （例：`/home/me/.claude/skills/x`）を材料にすると、親の `/home/me/.claude`
          が候補に戻り、選ぶと**ハーネスの枠を PJT として登録**してしまう
        */
        if (!isHarness && hasProject(host, ancestor, 'harness')) {
          continue
        }
        seen.add(ancestor)
        out.push({ path: ancestor, added: hasProject(host, ancestor, kind) })
      }
    }
    for (const project of projects) {
      if (project.host !== host) {
        continue
      }
      // PJT のシートにはハーネスの枠を出さない（最近使った場所と同じ扱い）
      if (!isHarness && hasProject(host, project.path, 'harness')) {
        continue
      }
      push(project.path)
    }
    for (const meta of getSessions()) {
      if ((meta.agent_id ?? LOCAL_HOST) !== host) {
        continue
      }
      push(meta.project)
    }
    if (listing !== null && listing.host === host) {
      for (const entry of listing.value.entries) {
        /*
          **フォルダの行だけ。** `symlink` は一覧でも押せないので、検索からだけ
          選べると、フォルダでないパスを枠にできてしまう（レビューで指摘）
        */
        if (entry.kind === 'dir') {
          push(childOf(listing.value.path, entry.name))
        }
      }
    }
    // **いちばん後ろ**に積む。同点なら、手元の材料（最近のもの・登録済み）が先に出る
    if (remoteFound !== null && remoteFound.host === host) {
      for (const path of remoteFound.paths) {
        push(path)
      }
    }
    return out
  }, [projects, host, kind, isHarness, listing, remoteFound])

  /**
   * 打ち込んだ字で探す。場所の形（`/…`・`C:\…`・`~/…`）なら、**その場所を開く**
   * 行を先頭に置く——従来の「パスを打ち込む」道をそのまま残すため。
   */
  const query = typed.trim()
  const results = useMemo((): FolderMatch[] => {
    if (query === '') {
      return []
    }
    const found = searchFolders(query, pool, 8)
    if (!looksLikePath(query)) {
      /*
        **区切りを含む入力は、当たりが無ければ「そのまま開く」道を残す**（レビュー2回目で
        指摘）。`home/example/new/project` のような先頭の `/` を PC 側が補える形を、
        検索に置き換えたことで落としていた。当たりがあるときは今までどおり検索
      */
      if (found.length > 0 || !query.includes('/')) {
        return found
      }
      return [
        {
          path: stripPathQuotes(query),
          added: hasProject(host, stripPathQuotes(query), kind),
          score: Number.POSITIVE_INFINITY,
        },
      ]
    }
    // 引用符は外して開く（PC 側も外して解決する）。表示もその形にそろえる
    const literalPath = stripPathQuotes(query)
    const literal: FolderMatch = {
      path: literalPath,
      added: hasProject(host, literalPath, kind),
      score: Number.POSITIVE_INFINITY,
    }
    return [
      literal,
      ...found.filter((match) => match.path !== literalPath && match.path !== query),
    ].slice(0, 9)
  }, [query, pool, host, kind])
  const selectedIndex =
    selectedPath === null ? -1 : results.findIndex((match) => match.path === selectedPath)
  /*
    **選んだものが候補から消えたら、別の候補を勝手に選ばない**（レビュー3回目で指摘）。
    既定は先頭（打った字そのもの）。↑↓ で選んだあとは、そのパスが居る場所を選ぶ
  */
  const activeIndex =
    selectedPath === null ? (results.length === 0 ? -1 : 0) : selectedIndex
  const highlighted = activeIndex < 0 ? undefined : results[activeIndex]

  // **↑↓ で選んだ行が一覧の中に見えるようにする**（レビューで指摘）。
  // 入力欄に焦点を置いたままなので、何もしないと選択だけが見えない所へ進む
  const resultsRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const list = resultsRef.current
    if (list === null || activeIndex < 0) {
      return
    }
    const row = list.children[activeIndex] as HTMLElement | undefined
    if (row === undefined) {
      return
    }
    const box = list.getBoundingClientRect()
    const rect = row.getBoundingClientRect()
    if (rect.top < box.top) {
      list.scrollTop -= box.top - rect.top
    } else if (rect.bottom > box.bottom) {
      list.scrollTop += rect.bottom - box.bottom
    }
  }, [activeIndex])

  /*
    **一覧を押した時点で、古い検索と古い確定先を捨てる**（レビュー3回目で指摘）。
    到着を待って片付けると、読み込み中の数秒間に「検索候補のほう」を登録できてしまう。
    到着してからは確定先だけを新しい場所へ進める（**その間に打った新しい検索は消さない**）。

    この2つは `FolderBrowser` の `go` の依存に入るので、**同じものを渡し続ける**
    必要がある（作り直すと `start` の効果が走り直して辿り直しが止まらなくなる）。
  */
  const handlePathChange = useCallback((path: string) => {
    setPicked(path)
  }, [])
  const handleNavigate = useCallback(() => {
    setTyped('')
    setPicked(null)
    setSelectedPath(null)
  }, [])

  /**
   * 選んだ場所へ移る（検索の確定・最近使った場所の押下）。**探す字は片付ける**——
   * 残すと、移った先の一覧の上に前の結果が被さったままになる。
   */
  const choose = (path: string) => {
    setStart({ host, path })
    setPicked(path)
    setStartSeq((seq) => seq + 1)
    setTyped('')
    setSelectedPath(null)
  }

  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    // 日本語の変換中の Enter は確定にしない（名前入力と同じ作法）
    // 変換確定が `isComposing=false, keyCode=229` で届く環境もある（名前入力と同じ作法）
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      return
    }
    if (event.key === 'Escape' && typed !== '') {
      event.preventDefault()
      setTyped('')
      setSelectedPath(null)
      return
    }
    if (event.key === 'ArrowDown' && results.length > 0) {
      event.preventDefault()
      // 既定は先頭が選ばれている。↓は「1つ下」へ（消えたときは先頭へ戻す）
      const current = activeIndex < 0 ? -1 : activeIndex
      setSelectedPath(results[Math.min(current + 1, results.length - 1)].path)
      return
    }
    if (event.key === 'ArrowUp' && results.length > 0) {
      event.preventDefault()
      const current = activeIndex < 0 ? 0 : activeIndex
      setSelectedPath(results[Math.max(current - 1, 0)].path)
      return
    }
    if (event.key === 'Enter' && highlighted !== undefined) {
      event.preventDefault()
      choose(highlighted.path)
    }
  }

  /*
    **確定先は、いま選んでいる候補そのもの**（レビュー2回目で指摘）。以前は場所の形の
    入力だけ、選んだ行ではなく打った字を確定先にしていたので、↓で別の候補を選んでも
    追加ボタンは未完成の入力を送っていた。Enter と追加ボタンが同じ行を使う。
    0件のときに、いま開いている場所へ落ちない（レビュー1回目）のはそのまま。
  */
  const target_path =
    query === ''
      ? picked ?? ''
      : highlighted?.path ?? (looksLikePath(query) ? stripPathQuotes(query) : '')
  const blocked = busy || target_path === '' || (needsTarget && target === '')

  const submit = async (picked?: string) => {
    const chosen = picked ?? target_path
    if (picked === undefined ? blocked : busy || chosen === '') {
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      // **打ち込んだ形のまま保存しない。** Windows 側から貼ったパス（`\` 区切り・
      // `C:\...` など）をそのまま枠にすると、起こしたカードは解決後の絶対パスを
      // 名乗るので、**同じフォルダなのに枠とカードが別の箱に割れる**（設計§13）。
      //
      // 読み替えを持っているのは PC 側なので、一覧の口へ一度通して着いた先を貰う。
      // 引けなければ打ち込んだ形のまま足す——**寝ている PC の枠も足せる**必要がある（§17）
      const path = picked ?? (await canonical(host, chosen))
      /*
        **正規化した先がハーネスの枠なら、PJT としては足さない**（レビュー2回目で指摘）。
        末尾の区切りや別の綴りで同じフォルダを指すと、画面の候補から外しても
        サーバーが既存の枠をハーネスから PJT へ移してしまう
      */
      if (!isHarness && hasProject(host, path, 'harness')) {
        setError('このフォルダは設定フォルダとして登録済みです。PJT としては追加できません')
        return
      }
      const response = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(isHarness ? { host, path, kind } : { host, path }),
      })
      if (!response.ok) {
        setError((await response.text()).trim() || '追加できませんでした')
        return
      }
      const added = (await response.json()) as {
        spawned: boolean
        spawn_error?: string
      }
      // **枠は足せたが起こせなかった**、を言い分ける（設計§26-1）。黙って閉じると
      // 「起きるはずだったのに起きない」の理由が誰にも分からない
      if (added.spawn_error !== undefined) {
        setNotice(`枠は追加しました。セッションは起こせませんでした：${added.spawn_error}`)
        return
      }
      onClose()
    } catch {
      setError('追加できませんでした')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {/*
        暗い幕。**押しても閉じない**——打ち込んだ内容を事故で失わせないため、
        閉じるのは「閉じる」だけにしてある。ここに幕が無いと、下の画面の文字が
        シートの上に重なって読める（実際にそう見えていた）
      */}
      <div aria-hidden className="fixed inset-0 z-40 bg-black/60" />
      <div
        data-testid="project-add-sheet"
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-label={text.addTitle}
        /*
          **高さの決まった縦並びにする。** 以前はシート全体を `overflow-y-auto` に
          していたので、フォルダの多い場所を開くと一覧が伸び放題になり、
          「この場所を追加」が画面の外へ押し出されていた。
          いまは中の一覧だけがスクロールし、頭と脚は必ず見える。
        */
        className="bg-background fixed inset-0 z-50 flex flex-col gap-3 overflow-hidden p-4 sm:inset-x-auto sm:inset-y-8 sm:left-1/2 sm:w-[min(40rem,90vw)] sm:-translate-x-1/2 sm:rounded-xl sm:border sm:shadow-xl"
      >
      <header className="flex shrink-0 items-center gap-2">
        <h2 className="text-sm font-semibold">{text.addTitle}</h2>
        {/* **大きさを名指しする。** 既定（`h-8`）のままだと、絵にしたときに器が
            四角のままで他の ✕ と揃わない */}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="project-add-close"
          aria-label="閉じる"
          title="閉じる"
          className="ml-auto"
          onClick={onClose}
        >
          <CloseGlyph />
        </Button>
      </header>

      {needsTarget && (
        <label className="flex shrink-0 items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">どの PC か</span>
          <select
            data-testid="project-add-host"
            aria-label="どの PC か"
            className="border-border rounded border px-1.5 py-1 text-xs"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
          >
            {/* **既定を作らない。** 勝手に1台目を選ぶと、意図しない PC を辿ることになる */}
            <option value="">選んでください</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {/* 寝ていることは**隠さずに選ばせる**。枠は寝ていても足せる（§17） */}
                {agent.connected ? agent.name : `${agent.name}（寝ています）`}
              </option>
            ))}
          </select>
        </label>
      )}

      {isHarness && host !== '' && !asleep && (
        <HarnessCandidates
          key={host}
          host={host}
          busy={busy}
          onPick={(path) => void submit(path)}
        />
      )}

      <label className="flex shrink-0 flex-col gap-1 text-xs">
        <span className="text-muted-foreground">
          {isHarness ? '設定フォルダを探す' : 'フォルダを探す'}
        </span>
        <Input
          data-testid="project-add-path"
          data-arrows-out=""
          aria-label={isHarness ? '設定フォルダを探す' : 'フォルダを探す'}
          placeholder="名前の一部やパスで探す（例：tts ／ Dev/Work）"
          title={
            'フォルダ名の一部だけで探せます（順番が合っていれば、飛び飛びでも当たります）。' +
            'パスを打ち込めば、その場所をそのまま開きます' +
            '（\\ 区切り／先頭の区切り抜け／\\\\wsl.localhost\\... ／ C:\\...）'
          }
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value)
            setSelectedPath(null)
          }}
          onKeyDown={onSearchKey}
          role="combobox"
          aria-expanded={query !== ''}
          aria-controls="project-add-results"
          aria-autocomplete="list"
          aria-activedescendant={
            highlighted === undefined ? undefined : `project-add-result-${activeIndex}`
          }
        />
      </label>

      {query !== '' && (
        <div className="flex shrink-0 flex-col gap-1">
          <span className="text-muted-foreground text-xs">
            {results.length > 0 ? `検索結果 ${results.length}件` : '検索結果'}
          </span>
          {results.length === 0 ? (
            <p data-testid="project-add-search-empty" className="text-muted-foreground text-xs">
              「{query}」に当たるフォルダは見つかりませんでした。下の一覧から辿るか、パスをそのまま打ち込んでください。
            </p>
          ) : (
            <div
              ref={resultsRef}
              id="project-add-results"
              role="listbox"
              aria-label="検索結果"
              data-testid="project-add-results"
              className="flex max-h-40 flex-col overflow-y-auto"
            >
              {results.map((match, at) => {
                // 先頭の行が「打った字そのもの」なら、場所として開く行として見せる
                const literal = at === 0 && match.path === stripPathQuotes(query)
                // ハーネスのシートでは、PJT にある同じフォルダは「移す」と書く（§52.4）
                const moved =
                  isHarness && !match.added && hasProject(host, match.path, 'project')
                return (
                  <button
                    key={match.path}
                    type="button"
                    role="option"
                    id={`project-add-result-${at}`}
                    aria-selected={at === activeIndex}
                    data-testid="project-add-result"
                    data-path={match.path}
                    data-literal={literal ? 'true' : 'false'}
                    data-added={match.added ? 'true' : 'false'}
                    data-moved={moved ? 'true' : 'false'}
                    className={`flex w-full min-w-0 items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${
                      at === activeIndex ? 'bg-accent' : 'hover:bg-accent/60'
                    }`}
                    onMouseMove={(event) => mouseMoved(event.nativeEvent) && setSelectedPath(match.path)}
                    onClick={() => choose(match.path)}
                  >
                    <FileTypeIcon className="size-4 shrink-0" type="folder" />
                    <span className="min-w-0 truncate font-medium">
                      {baseName(match.path) || match.path}
                    </span>
                    <span className="text-muted-foreground min-w-0 truncate">
                      {literal ? 'このパスを開く' : parentOf(match.path)}
                    </span>
                    {match.added ? (
                      <span className="text-muted-foreground ml-auto shrink-0">追加済み</span>
                    ) : moved ? (
                      <span className="text-muted-foreground ml-auto shrink-0">PJT から移す</span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {!isHarness && query === '' && recent.length > 0 && (
        <div className="flex shrink-0 flex-col gap-1">
          <span className="text-muted-foreground text-xs">最近使った場所</span>
          {/* 8件まで並ぶので、狭い画面では一覧の場所を食い潰さないよう頭を押さえる */}
          <ul
            data-testid="project-add-recent"
            className="flex max-h-28 flex-col overflow-y-auto"
          >
            {recent.map((entry) => (
              <li key={entry.path}>
                <Button
                  type="button"
                  variant="ghost"
                  data-testid="project-add-recent-item"
                  data-added={entry.added ? 'true' : 'false'}
                  className="h-auto w-full justify-start gap-2 px-2 py-1.5 text-left text-xs font-normal"
                  onClick={() => {
                    // **押した場所を確定の相手にもする。** 辿り着いてから
                    // `onPathChange` で入るのを待つと、押しただけでは
                    // 「この場所を追加」が効かない
                    choose(entry.path)
                  }}
                >
                  <span className="min-w-0 truncate">{entry.path}</span>
                  {entry.added && (
                    <span className="text-muted-foreground ml-auto shrink-0">
                      追加済み
                    </span>
                  )}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* **ここだけが伸び縮みする。** `min-h-0` が無いと flex の子は縮まない */}
      <div className="border-border min-h-0 flex-1 overflow-hidden rounded border p-2">
        {needsTarget && target === '' ? (
          <p className="text-muted-foreground text-xs">
            どの PC のフォルダを見るか選んでください。
          </p>
        ) : asleep ? (
          // 辿る道だけが塞がる。**打ち込んで足す道は残っている**（設計§17）
          <p data-testid="project-add-asleep" className="text-muted-foreground text-xs">
            この PC は繋がっていないので、フォルダを辿れません。パスを打ち込めば枠は足せます。
          </p>
        ) : (
          <FolderBrowser
            // 同じ場所を押し直しても辿り直す（`start` だけでは値が変わらない）
            key={`${host}:${startSeq}`}
            host={host}
            // **前の PC で選んだ開始パスを、新しい PC へ渡さない**（レビュー3回目で指摘）
            start={start !== null && start.host === host ? start.path : undefined}
            onNavigate={handleNavigate}
            onPathChange={handlePathChange}
            onListing={(value) => setListing({ host, value })}
          />
        )}
      </div>

      {error !== null && (
        <p data-testid="project-add-error" className="shrink-0 text-xs text-red-400">
          {error}
        </p>
      )}
      {notice !== null && (
        <p data-testid="project-add-notice" className="shrink-0 text-xs text-amber-300">
          {notice}
        </p>
      )}

      <footer className="flex shrink-0 items-center gap-2">
        <span
          data-testid="project-add-target"
          className="text-muted-foreground min-w-0 flex-1 truncate text-xs"
          title={target_path}
        >
          {target_path === '' ? '場所を選ぶか、名前で探してください' : target_path}
        </span>
        <Button
          type="button"
          data-testid="project-add-submit"
          disabled={blocked}
          onClick={() => void submit()}
        >
          この場所を追加
        </Button>
      </footer>
      </div>
    </>
  )
}

/** 打ち込まれた形を、PC が解決した絶対パスへ寄せる（設計§13）。 */
async function canonical(host: string, path: string): Promise<string> {
  try {
    return (await listDir(host, path)).path
  } catch {
    // 引けない理由は「無い」だけとは限らない（寝ている・権限が無い）。
    // ここで断ると枠すら足せなくなるので、打ち込まれた形をそのまま返す
    return path
  }
}
