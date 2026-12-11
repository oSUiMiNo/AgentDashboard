/**
 * 追加シートの「フォルダを探す」の当て方（要望71）。
 *
 * 打った字が**順番どおりに現れるか**で当てる（fzf 風の甘い一致）。`tts` で
 * `Test_TTS-STT` に当たるのはこのため。名前（末尾のフォルダ名）で当たったものを、
 * 道の途中で当たったものより上に置く。同点は**渡された順のまま**にする——材料は
 * 最近使った場所・登録済み・いま開いている一覧の順に積むので、同点なら最近のものが先。
 */

/** 探す材料の1件。 */
export interface FolderCandidate {
  path: string
  /** すでに枠として登録済みか */
  added: boolean
}

/** 当たった1件。`score` は大きいほど上。 */
export interface FolderMatch extends FolderCandidate {
  score: number
}

/** 語の頭として加点する字。フォルダ名の区切りに使われるものを並べる。 */
const 区切り = new Set(['/', '\\', '-', '_', '.', ' ', '　', '（', '(', '[', '「', '・', '＋', '+'])

/** 末尾の区切りを落とす。ルート（`/`）だけは落とさない。 */
function 末尾を落とす(path: string): string {
  let end = path.length
  while (end > 1 && (path[end - 1] === '/' || path[end - 1] === '\\')) {
    end -= 1
  }
  return path.slice(0, end)
}

/** 末尾のフォルダ名。 */
export function baseName(path: string): string {
  const trimmed = 末尾を落とす(path)
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (cut < 0 || (cut === 0 && trimmed.length === 1)) {
    return trimmed
  }
  return trimmed.slice(cut + 1)
}

/** 親のパス。`/a/b` → `/a`、`C:\a` → `C:\`。 */
export function parentOf(path: string): string {
  const trimmed = 末尾を落とす(path)
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (cut < 0) {
    return ''
  }
  if (cut === 0) {
    return trimmed.slice(0, 1)
  }
  if (cut === 2 && trimmed[1] === ':') {
    return trimmed.slice(0, 3)
  }
  return trimmed.slice(0, cut)
}

/** 親をたどる。根（`/` やドライブの根）は含めない。 */
export function ancestorsOf(path: string): string[] {
  const out: string[] = []
  let at = parentOf(path)
  while (at !== '' && at !== '/' && at !== path) {
    out.push(at)
    const next = parentOf(at)
    if (next === at) {
      break
    }
    at = next
  }
  return out
}

/** `start` から始めて、needle が順番どおりに現れるときの点。現れなければ null。 */
function 走査(hay: string, needle: string, start: number): number | null {
  let qi = 0
  let score = 0
  let prev = -2
  let run = 0
  for (let i = start; i < hay.length && qi < needle.length; i += 1) {
    if (hay[i] !== needle[qi]) {
      continue
    }
    let bonus = 1
    if (i === 0 || 区切り.has(hay[i - 1])) {
      bonus += 4
    }
    if (i === prev + 1) {
      run += 1
      bonus += 2 + Math.min(run, 4)
    } else {
      run = 0
    }
    score += bonus
    prev = i
    qi += 1
  }
  return qi === needle.length ? score : null
}

/**
 * 甘い一致の点。**始められる所を全部試して、いちばん良い取り方を採る**。
 *
 * 左から貪欲に取ると、`tts` が `test_tts-stt` の先頭の `t` から拾って、
 * 続きの `tts` を跨いでしまう。始まりを変えて比べれば、続いた所の点が勝つ。
 */
export function fuzzyScore(query: string, text: string): number | null {
  const needle = query.toLowerCase()
  if (needle === '') {
    return 0
  }
  const hay = text.toLowerCase()
  if (needle.length > hay.length) {
    return null
  }
  let best: number | null = null
  for (let start = 0; start + needle.length <= hay.length; start += 1) {
    if (hay[start] !== needle[0]) {
      continue
    }
    const score = 走査(hay, needle, start)
    if (score !== null && (best === null || score > best)) {
      best = score
    }
  }
  return best
}

/** 道1つぶんの点。名前で当たる方を上に置く。 */
function folderScore(query: string, path: string): number | null {
  const name = baseName(path)
  const 名前の点 = fuzzyScore(query, name)
  const 道の点 = fuzzyScore(query, path)
  if (名前の点 === null && 道の点 === null) {
    return null
  }
  let score = Math.max(名前の点 ?? 0, 道の点 ?? 0)
  if (名前の点 !== null) {
    score += 8
  }
  const lowerName = name.toLowerCase()
  const lowerQuery = query.toLowerCase()
  if (lowerName === lowerQuery) {
    score += 20
  } else if (lowerName.startsWith(lowerQuery)) {
    score += 10
  }
  return score
}

/** 当てて、点の高い順に `limit` 件まで返す。同じ道は1度だけ。 */
export function searchFolders(
  query: string,
  candidates: readonly FolderCandidate[],
  limit = 8,
): FolderMatch[] {
  const q = query.trim()
  if (q === '') {
    return []
  }
  const found: FolderMatch[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) {
      continue
    }
    const score = folderScore(q, candidate.path)
    if (score === null) {
      continue
    }
    seen.add(candidate.path)
    found.push({ ...candidate, score })
  }
  found.sort((a, b) => b.score - a.score)
  return found.slice(0, limit)
}

/**
 * 打ち込んだ字が「場所そのもの」を指していそうか。
 *
 * 指しているときは、当てる材料としてではなく**その場所を開く**として扱う
 * （Windows 側から貼ったパスをそのまま通す、従来の道を残すため）。
 *
 * **PC 側が前から受け付けてきた形を落とさない**（レビューで指摘）。
 * - 引用符で囲んだパス（`"C:\Demo Folder"`）
 * - 先頭の区切りが抜けた `\home\me\work`（`\` を持つものは場所の形とみなす）
 */
export function looksLikePath(text: string): boolean {
  const t = stripPathQuotes(text)
  if (t === '') {
    return false
  }
  if (t === '~' || t.startsWith('~/')) {
    return true
  }
  if (t.startsWith('/') || t.startsWith('./') || t.startsWith('../')) {
    return true
  }
  if (t.includes('\\')) {
    return true
  }
  return /^[A-Za-z]:($|[\\/])/.test(t)
}

/** 囲みの引用符を外す。**判定と、場所として開く値の両方**で使う（PC 側も外して解決する）。 */
export function stripPathQuotes(text: string): string {
  const t = text.trim()
  if (t.length >= 2) {
    const first = t[0]
    if ((first === '"' || first === "'") && t[t.length - 1] === first) {
      return t.slice(1, -1).trim()
    }
  }
  return t
}
