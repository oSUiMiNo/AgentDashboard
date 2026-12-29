import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import {
  addProject,
  archiveAll,
  openDashboard,
  spawnSession,
  WORK_DIR,
  フォルダを展開した状態にする,
} from "./helpers";

/**
 * PJT 専用画面の左パネル（イシューグループ_2026_0805_0514 設計§14・§15。
 * テスト計画フェーズ5）。
 *
 * ここでしか確かめられないのは「**画面 → REST → セッションホスト → 実ファイル**」が
 * 1本に繋がっていること。単体テストは応答を作り物にしているので、実物のフォルダを
 * 読めるかどうかについては何も言っていない。
 *
 * 目的は要件のいちばん短い言い方に沿って「**左でパスをコピーして、右の入力欄へ貼る**」
 * が成立すること。
 */

/** 実物を読ませるための小さな PJT。中身が決まっていないと主張が書けない。 */
const PROJECT_DIR = path.join(WORK_DIR, "adash-e2e-files");
const PLAN = "計画.md";
/** 画面に収まらない長さの文書（`ファイルの中身をスクロールできない` 設計§8）。 */
const LONG = "長い文書.md";
/**
 * **横に溢れる文書。** `LONG` は縦に長いだけで**横には溢れない**ので、
 * 「内側が先に消費する」を確かめる材料には使えない。
 */
const WIDE = "横に長い表.md";
/** 2段目のフォルダ。**入れ子の展開の記憶は、1段では確かめられない** */
const DEEP = "設計";
/** 末尾に置く目印。**辿り着けたこと**は、数ではなくこれが見えることで言う。 */
const TAIL = "いちばん最後の行";
/** 一覧のほうも溢れさせる数。同じ器の中で高さを取り合うので、両方を見る。 */
const FILLERS = 60;
/**
 * 改行の見え方を確かめる材料（`構造化ビューでメッセージの改行が反映されない` 設計§5）。
 *
 * **このリポジトリのドキュメントの作法をそのまま写してある**——節の区切りに `<br/>` を
 * 2行、本文は折り返しのために行を分ける。**利用者が実際に開くのはこの形**なので、
 * ここが変わることが今回いちばん大きい見え方の変化になる。
 */
const BREAKS = "改行.md";

/** 1x1 の PNG。**実物**（`<img>` が実際に描けることを幅で見る）。 */
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PICTURE = "撮った.png";
/** 拡張子は画像・中身は違う。**壊れていても画面が壊れないこと**を見る。 */
const BROKEN = "嘘.png";
const DOCUMENT = "理解.html";
const DANGEROUS = "危ない.html";
const VECTOR = "図.svg";
/** 上限を超える画像。**その場で作ってその場で消す**（置きっぱなしにしない）。 */
const HUGE = "大きい.png";

/**
 * 材料に埋めておく、外への宛先の印。
 *
 * **本物の番号はテストの中で決まる**（受け口を立ててみるまで分からない）ので、
 * ここでは差し替えられる形だけを置く。固定の番号を焼き込むと、その番号が埋まって
 * いる機械で**嘘の緑**になる。
 */
const OUTSIDE_MARK = "http://外の宛先/beacon.png";

/**
 * 理解doc と同じ作りの HTML。**利用者が実際に読みたいものの形**を写してある
 * （自己完結型・インライン `<style>`・`data:` の画像・インライン SVG）。
 */
const RICH_HTML = `<!doctype html><html><head><meta charset="utf-8">
<style>#塗り { color: rgb(1, 2, 3); }</style></head><body>
<h1 id="見出し">理解ドキュメント</h1>
<p id="塗り">色が付く</p>
<img id="埋め込み" src="data:image/png;base64,${TINY_PNG_BASE64}">
<svg id="図形" width="12" height="12"><rect width="12" height="12" fill="red"/></svg>
</body></html>`;

/**
 * script と外部への読み込みを持つ材料。**この2つが止まることがこの工事の要**。
 *
 * 「書き換えるはずの文字」を置いてあるのは、**動かなかったことを字で言える**ようにするため。
 */
const DANGEROUS_HTML = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<p id="印">元のまま</p>
<img id="外" src="${OUTSIDE_MARK}">
<script>
document.getElementById('印').textContent = '書き換えられた'
// **取ってくる道は2本ある。** 上の <img> は img-src が、こちらは default-src が止める。
// 片方だけ試すと、もう片方の指令を落としても「出ない」が通ってしまう
try { fetch('${OUTSIDE_MARK}/fetch-beacon', { mode: 'no-cors' }) } catch (e) {}
</script>
</body></html>`;

/** 生で返しても実行されないことを見る材料（`ファイルの中身に掛けた隔離を、script の1段だけ解く` 設計§5-3）。 */
const SCRIPTY = "組み込み.js";

const TINY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect id="四角" width="20" height="20" fill="green"/></svg>';

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

test.beforeAll(() => {
  const docs = path.join(PROJECT_DIR, "MyDocs");
  fs.mkdirSync(docs, { recursive: true });
  /*
    **2段目を作る。** 1段しか無いと「入れ子で展開した形を覚えている」を作れない——
    ルートの子だけでは、子の中の展開を覚えているかを見られない
  */
  fs.mkdirSync(path.join(docs, DEEP), { recursive: true });
  fs.writeFileSync(path.join(docs, DEEP, "奥.md"), "# 奥\n", "utf8");
  fs.writeFileSync(
    path.join(docs, PLAN),
    "# 計画\n\n- [x] 済んだこと\n- [ ] まだのこと\n",
    "utf8",
  );

  // **短いファイルでは症状が出ない**（収まってしまう）ので、材料の長さがそのまま
  // このテストの効き目になる。**一括で読む線（`WHOLE_TEXT_BYTES` ＝ 3 MiB）の内側**に収める——
  // 超えると全文が届かない（先頭の窓だけになるか、設定の上限で断られる）ので、遡りを1度も測れないまま緑になる
  const lines = Array.from({ length: 3_000 }, (_, at) => `- ${at + 1} 行目\n`);
  fs.writeFileSync(
    path.join(docs, LONG),
    `# 長い文書\n\n${lines.join("")}\n## ${TAIL}\n`,
    "utf8",
  );

  // **折り返さない長さの行**を並べる。動く余地が無いと、内側が消費したのか
  // 誰も動かなかったのか言えない
  const 広い行 = `| ${"長い見出しと値をつないだ列".repeat(12)} |`;
  fs.writeFileSync(
    path.join(docs, WIDE),
    `${広い行}\n`.repeat(40),
    "utf8",
  );

  fs.writeFileSync(
    path.join(docs, BREAKS),
    "# 改行の見え方\n\n---\n<br/>\n<br/>\n\n## 節\nこの行と\nつぎの行は、折り返しのために分けてあるだけです。\n\n```\nコードの中\nここは触らない\n```\n",
    "utf8",
  );

  for (let at = 0; at < FILLERS; at += 1) {
    fs.writeFileSync(
      path.join(docs, `埋め草-${String(at).padStart(2, "0")}.txt`),
      "x\n",
      "utf8",
    );
  }

  // --- 画像と HTML（`ファイル閲覧で画像とHTMLも表示する` テスト計画フェーズ5）------
  //
  // **`fixtures/` へは1枚も置かない**（公開リポジトリ・壊れた材料を含むため）。
  // その場で書いて、`afterAll` でフォルダごと消える
  fs.writeFileSync(
    path.join(docs, PICTURE),
    Buffer.from(TINY_PNG_BASE64, "base64"),
  );
  // 拡張子は画像・中身は違う。**画面が壊れないこと**を見るための材料
  fs.writeFileSync(
    path.join(docs, BROKEN),
    "これは画像ではありません\n",
    "utf8",
  );
  // 理解doc と同じ作り（インライン `<style>`・`data:` の画像・インライン SVG）
  fs.writeFileSync(path.join(docs, DOCUMENT), RICH_HTML, "utf8");
  // script と外部への読み込みを持つ材料。**隔離が効いているかを言うのはこれ**
  fs.writeFileSync(path.join(docs, DANGEROUS), DANGEROUS_HTML, "utf8");
  fs.writeFileSync(path.join(docs, VECTOR), TINY_SVG, "utf8");
  // 生で返しても `<script src>` から実行できないことを見る材料（設計§5-3）
  fs.writeFileSync(
    path.join(docs, SCRIPTY),
    'window.__走った = "実行されてしまった"\n',
    "utf8",
  );
});

/**
 * その箱が「遡れる状態か」を実測する。
 *
 * **要素が在ることを見ても分からない。** 高さが決まっていない箱は中身と一緒に伸びるので、
 * `overflow-auto` が付いていても `scrollHeight` と `clientHeight` が並んだままになる
 * （`ファイルの中身をスクロールできない` 設計§2）。jsdom には配置が無いので、
 * これを測れるのは実物のブラウザだけである。
 */
async function scrollState(box: Locator) {
  return box.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollTop: el.scrollTop,
  }));
}

/** 下端まで遡らせる。**溢れているだけでは、動くとは限らない**ので実際に動かす。 */
async function scrollToBottom(box: Locator) {
  await box.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
}

/** 溢れていること・実際に動くことを、まとめて見る。 */
async function expectScrollable(box: Locator) {
  await box.evaluate((el) => {
    el.scrollTop = 0;
  });
  const before = await scrollState(box);
  expect(
    before.scrollHeight,
    "中身が箱より高いこと（高さが決まっていないと、ここが並ぶ）",
  ).toBeGreaterThan(before.clientHeight);

  await scrollToBottom(box);
  expect(
    (await scrollState(box)).scrollTop,
    "実際に遡れること",
  ).toBeGreaterThan(0);
}

test.afterAll(() => {
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true });
});

test.afterEach(async ({ page }) => {
  // **開閉の記憶を既定へ戻してから片付ける**（設計§14 で覚える作りにしてある）。
  // 開いたまま終わると、狭い画面ではドロワーが全面を覆い、**このテストの後片付けも
  // 無関係な次のテストも押せなくなる**。ガイドライン「E2E が設定を書き換えるとき」
  // と同じ扱いで、残る側の状態は必ず戻す
  await page.evaluate(() => {
    globalThis.localStorage?.removeItem("agentdashboard.project-files-open");
    // **幅も戻す。** 足さないと、幅を変えたテストが後続へ漏れる——症状は
    // 「別のテストがランダムに落ちる」で、原因からいちばん遠いところに出る
    globalThis.localStorage?.removeItem("agentdashboard.project-files-width");
    // **覚えた展開と開いていたファイルも戻す。** 残すと、次のテストが前のテストの展開した形から始まる
    globalThis.localStorage?.removeItem("agentdashboard.project-files-place");
  });
  await page.reload();
  await archiveAll(page);
});

test("左パネルを開き、ファイルを読み、相対パスをコピーできる", async ({
  page,
}) => {
  await openDashboard(page);
  const group = await addProject(page, PROJECT_DIR);

  // 枠の余白から PJT 専用画面へ（セッションは1本も起こしていない）
  await group.dblclick({ position: { x: 5, y: 5 } });
  await expect(page).toHaveURL(`/p/local/${encodeURIComponent(PROJECT_DIR)}`);
  await expect(page.getByTestId("group-view")).toBeVisible();

  // セッションが0本でも「+」は出る（設計§14）
  await expect(page.getByTestId("spawn-open")).toBeVisible();

  // 切り替えボタンでサイドバーが開く
  await expect(page.getByTestId("project-files-panel")).toHaveCount(0);
  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();

  // 起点は枠のパス。**実物のフォルダが読めている**ことがここで分かる
  await expect(panel.getByTestId("folder-browser")).toHaveAttribute(
    "data-path",
    PROJECT_DIR,
  );
  await フォルダを展開した状態にする(panel, "MyDocs");
  await panel.getByTestId("folder-entry").filter({ hasText: PLAN }).click();

  // 整形されて、進捗（チェックボックス）がそのまま読める
  const view = page.getByTestId("file-view");
  await expect(view).toBeVisible();
  const boxes = view.getByRole("checkbox");
  await expect(boxes).toHaveCount(2);
  await expect(boxes.first()).toBeChecked();
  await expect(boxes.last()).not.toBeChecked();

  /*
    **タブに名前が出て、場所の全体は `data-tip` に残る。**

    相対パスの chip は**タブ帯が置き換えた**（`サイドバーで開いたファイルを、タブで
    並べて切り替える`）。役目が同じ（いま何を見ているか）なので置き換えられるが、
    要件26 の「基準の分からない相対パスは貼られた側で解釈できない」は消えていない
    要求なので、どこのファイルかは **`data-tip` が全体のパスで答える**。
  */
  await expect(view.getByTestId("file-tab")).toHaveText(PLAN);
  await expect(view.getByTestId("file-relative-path")).toHaveCount(0);
  await expect(view.getByTestId("file-relative-base")).toHaveCount(0);
  await expect(view.getByTestId("file-tab")).toHaveAttribute(
    "data-tip",
    `${PROJECT_DIR}/MyDocs/${PLAN}`,
  );

  // **写す道はサイドバーだけになった**（要件24）。値がそのまま貼れる形で入ること
  await expect(view.getByTestId("file-copy")).toHaveCount(0);
  /*
    **値を固定で書かない。** ここへ来るまでに `MyDocs` を展開しているので、一覧の
    最初の行は**それまでの手順で決まる**（中へ入る作りだった頃は `MyDocs/設計/` だった）。
    階層をどこまで辿ったかに寄りかかると、途中の手順を1つ足しただけで落ちる。

    **ボタンが「写す」と言っている値と突き合わせる。** 確かめたいのは
    「押した値がそのまま入ること」であって、行の並びではない。
  */
  const 押す = panel.getByTestId("folder-copy").first();
  const 写す値 = await 押す.getAttribute("data-value");
  await 押す.click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(写す値);
  // **そのまま貼れる形**であること（絶対パスではなく、枠からの相対パス）
  expect(copied).not.toMatch(/^\//);

  // 開いたことは覚えている（設計§14）。一覧へ出て戻っても畳まれていない
  await page.goto("/");
  await page.goto(`/p/local/${encodeURIComponent(PROJECT_DIR)}`);
  await expect(page.getByTestId("project-files-panel")).toBeVisible();
});

/**
 * **新しい口が無くても、古い方法が実物のブラウザで写す**
 * （イシュー `フォルダとファイル一覧のコピーボタンが効かない` §2 の層②）。
 *
 * # 設計は「E2E では言えない」としていたが、言えた
 *
 * 設計は「テストは `127.0.0.1` で走り、そこは常に安全なオリジンとして扱われるので
 * ②の経路を実物のブラウザで通す道が無い」と書いていた。**前半は正しいが、結論は
 * 違った**——`navigator.clipboard` を**こちらで外せば**、②はそのまま走る。
 *
 * # それでも実機が要る
 *
 * ここで言えるのは「**この Chromium で、この DOM の作りなら `execCommand` が写す**」
 * まで。**本当に安全でないオリジンで開いたときの挙動**と、**iOS Safari ／ Android
 * Chrome** は別物なので、そこは実機で見る（テスト計画【要人間】）。
 */
test("新しい口が無いとき、古い方法が実物のブラウザで写す", async ({ page }) => {
  // **`goto` より先に置く。** これは次の読み込みから効くので、あとからでは遅い
  await page.addInitScript(() => {
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
  });

  await openDashboard(page);
  const group = await addProject(page, PROJECT_DIR);
  await group.dblclick({ position: { x: 5, y: 5 } });
  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();

  await panel.getByTestId("folder-copy").first().click();

  // **写せている。** 直す前はここが「コピーできません」だった。
  // ボタンは絵になったので（要件23）、答えは中の字で見る
  await expect(
    panel.getByTestId("folder-copy").first().getByTestId("folder-copy-state"),
  ).toHaveText("コピーしました");
  // 写せたのに逃げ道が出ると、押せていないように見える
  await expect(panel.getByTestId("folder-copy-failed")).toHaveCount(0);
});

/**
 * **どちらの口も無いとき、値を選べる形が実物のブラウザに出る**（同§5 の層③）。
 *
 * ②の寿命は保証されていない（MDN が明言）ので、**消えた日に手詰まりへ戻らない**
 * ことをここで押さえる。直す前の一覧は値が `data-tip` の中にしか無く、
 * **`data-tip` を読む操作が無いスマホでは取る手段が1つも残らなかった**。
 */
/**
 * **写す口が `execCommand` しか無い環境で、右クリック経由でも本当に写ること**
 * （2026-09-07・利用者の報告から）。
 *
 * # なぜ「どちらの口も無い」テストでは捕まらなかったのか
 *
 * あちらは `navigator.clipboard` と `document.execCommand` を**両方**消しており、
 * `copyToClipboard` は**選択を作る前に偽を返して帰る**。つまり**古い方法の中身を
 * 1行も通っていない**。
 *
 * **スマホや LAN から素の HTTP で開いた実際の姿は「`navigator.clipboard` は無いが
 * `execCommand` は在る」**で、この組み合わせだけが古い方法の中身を通る。そこが
 * 抜けていたため、**メニューの焦点の檻に選択を奪われて何も写らない**のに
 * 「コピーしました」と出る状態が、単体でも通しでも緑のまま配られた。
 *
 * # 画面の表示では足りない
 *
 * 壊れていたときも画面は「コピーしました」と言っていた。**クリップボードの中身
 * そのものを読む**まで、写せたことにしない。
 */
test("写す口が古い方法だけでも、右クリックから本当に写る", async ({ page }) => {
  await page.addInitScript(() => {
    // 本物は隠し持ち、画面からは「無い」ように見せる（＝素の HTTP と同じ姿）。
    // **`execCommand` は消さない**——ここを消すと古い方法の中身を通らない
    const real = navigator.clipboard;
    Object.defineProperty(window, "__realClipboard", { value: real });
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
  });

  // クリップボードの中身を読むために要る。**画面から見える口は上で消してある**ので、
  // これは検査する側の道であって、試験対象の環境を緩めるものではない
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  await openDashboard(page);
  const group = await addProject(page, PROJECT_DIR);
  await group.dblclick({ position: { x: 5, y: 5 } });
  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();

  const 読む = () =>
    page.evaluate(() =>
      (window as unknown as { __realClipboard: Clipboard }).__realClipboard.readText(),
    );
  const 置く = (v: string) =>
    page.evaluate(
      (x) =>
        (window as unknown as { __realClipboard: Clipboard }).__realClipboard.writeText(x),
      v,
    );

  // ① 行のボタン——ここは元から通っていた道。**直したことで壊していない**ことを見る
  await 置く("まだ写していない①");
  await panel.getByTestId("folder-copy").first().click();
  await expect(panel.getByTestId("folder-copy-state").first()).toHaveText(
    "コピーしました",
  );
  expect(await 読む()).toBe("MyDocs/");

  // ② 右クリック——**ここが壊れていた**。メニューが焦点を奪い返し、選択が空のまま
  //    `execCommand` へ入って、何も写らないのに真が返っていた
  await 置く("まだ写していない②");
  await panel.getByTestId("folder-entry").first().click({ button: "right" });
  await page.getByTestId("folder-menu-copy-abs").click();
  await expect(panel.getByTestId("folder-copy-state").first()).toHaveText(
    "コピーしました",
  );
  expect(await 読む()).toBe(`${PROJECT_DIR}/MyDocs`);
});

test("どちらの口も無いとき、一覧とファイルの両方で値を選べる形が出る", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(window.document, "execCommand", {
      configurable: true,
      value: undefined,
    });
  });

  await openDashboard(page);
  const group = await addProject(page, PROJECT_DIR);
  await group.dblclick({ position: { x: 5, y: 5 } });
  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();

  // ① 一覧——**ここが今回の本体**
  await panel.getByTestId("folder-copy").first().click();
  await expect(panel.getByTestId("folder-copy-failed")).toBeVisible();
  // 起点は枠そのものなので、最初の行は枠直下のフォルダ。**末尾に `/` が付く**
  await expect(panel.getByTestId("folder-copy-fallback")).toHaveText("MyDocs/");

  // ② 右クリック経由でも、同じ逃げ道が出ること（別の道を作っていない）
  await panel.getByTestId("folder-entry").first().click({ button: "right" });
  await page.getByTestId("folder-menu-copy-abs").click();
  await expect(panel.getByTestId("folder-copy-fallback")).toHaveText(
    `${PROJECT_DIR}/MyDocs`,
  );

  /*
    **ファイルの画面には、もう逃げ道が無い**（要件24 で「パスをコピー」を落とした）。
    写せない環境で詰まる形にはならない——写す道はサイドバーに残っており、
    そちらの逃げ道は上で出ている。
  */
  await フォルダを展開した状態にする(panel, "MyDocs");
  await panel.getByTestId("folder-entry").filter({ hasText: PLAN }).click();
  const view = page.getByTestId("file-view");
  await expect(view.getByTestId("file-copy")).toHaveCount(0);
  await expect(view.getByTestId("file-copy-fallback")).toHaveCount(0);
});

/**
 * 狭い画面で**ページが横にはみ出さない**こと（設計§28）。
 *
 * # なぜ E2E でしか捕まらないのか
 *
 * jsdom には配置が無いので、単体テストでは幅を測れない。しかもこの壊れ方は
 * **画面が崩れて見えない**——はみ出すのはヘッダの右端で、普通に見ると何も
 * おかしくない。表に出るのは**左パネルのドロワーの右端が画面の外へ出る**形で、
 * モバイルの `fixed` が「広がったページ幅」を基準にするために起きる。
 *
 * 実機のスマホで2度報告された（閉じるボタンとコピーが見えない）。
 */
test("狭い画面で、セッション専用画面が横にはみ出さない", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await openDashboard(page);
  await addProject(page, PROJECT_DIR);

  await page.getByTestId("spawn-open").click();
  await page.getByTestId("spawn-button").click();
  await page.getByTestId("session-tile").first().dblclick();
  await expect(page.getByTestId("session-view")).toBeVisible();

  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();

  // **ページが画面より広くなっていないこと。** これが破れると、
  // 閉じるボタンもコピーも画面の外へ出る
  const overflows = await page.evaluate(() => {
    const de = document.documentElement;
    return de.scrollWidth > de.clientWidth;
  });
  expect(overflows).toBe(false);

  // 実際に押せる位置に在ること（幅の計算だけでは「在るが届かない」を見逃す）
  await expect(panel.getByTestId("project-files-close")).toBeInViewport();
  await expect(panel.getByTestId("folder-copy").first()).toBeInViewport();

  // 閉じられること自体もここで見る（狭い画面ではこれが唯一の畳む手）
  await panel.getByTestId("project-files-close").click();
  await expect(panel).toBeHidden();
});

/**
 * **狭い窓でファイルを開いたときの、セッション専用画面**
 * （`スマホでファイルビュアを開くと画面が崩れる` 設計§9-2）。
 *
 * # なぜ上の1本では足りなかったのか
 *
 * 上のテストは**サイドバーを開くだけで、ファイルを開かない**。中身の列は
 * **ファイルを開いていなければ描かれない**ので、**問題の 672px の面がそもそも
 * 存在しない状態**を測っていた。名前のうえではこの不具合を捕まえるはずだったのに、
 * 壊れている側でも通っていたのはこのためである。
 *
 * 「狭い窓 × セッション専用画面 × **ファイルを開く**」の3つが揃うのはこの1本だけ。
 * 2つずつの組み合わせは既に覆われている。
 *
 * # 幅の話を、高さでも検算する
 *
 * 面が潰れると、入力欄のプレースホルダが**1文字ずつ折り返して縦に伸びる**
 * （実測で 954px）。**幅と高さのどちらから壊れても捕まる**ようにしてある。
 */
test("狭い画面でファイルを開いても、セッションの面が潰れない", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await openDashboard(page);
  await addProject(page, PROJECT_DIR);

  await page.getByTestId("spawn-open").click();
  await page.getByTestId("spawn-button").click();
  await page.getByTestId("session-tile").first().dblclick();
  await expect(page.getByTestId("session-view")).toBeVisible();

  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();
  await フォルダを展開した状態にする(panel, "MyDocs");
  await panel.getByTestId("folder-entry").filter({ hasText: LONG }).click();
  await expect(page.getByTestId("file-view")).toBeVisible();

  const レール = page.getByTestId("session-rail");
  await expect(レール, "レールが在ること").toBeVisible();

  // ① ページが横へ広がっていない（直す前は 1054 対 390 だった）
  const はみ出す = await page.evaluate(() => {
    const de = document.documentElement;
    return de.scrollWidth > de.clientWidth;
  });
  expect(はみ出す, "ページが横へ広がっていないこと").toBe(false);

  // ② セッションの面が潰れていない（直す前は 0px）
  const 面 = await レール.evaluate((el) => {
    const セッション = [...el.children].find((c) =>
      c.className.toString().includes("isolate"),
    );
    const 列 = el.querySelector('[data-testid="file-column"]');
    return {
      レール: Math.round(el.getBoundingClientRect().width),
      セッション: Math.round(セッション?.getBoundingClientRect().width ?? 0),
      ファイル: Math.round(列?.getBoundingClientRect().width ?? 0),
    };
  });
  expect(面.セッション, "セッションの面が1画面ぶんあること").toBeCloseTo(
    面.レール,
    0,
  );
  expect(面.ファイル, "ファイルの面も1画面ぶんであること").toBeCloseTo(
    面.レール,
    0,
  );

  // ③ 入力欄が縦に伸びていない（直す前は 954px で窓の 780 を超えていた）
  const 入力欄の高さ = await page
    .getByTestId("composer-input")
    .evaluate((el) => Math.round(el.getBoundingClientRect().height));
  expect(入力欄の高さ, "入力欄が窓の高さを超えていないこと").toBeLessThan(780);

  // ③-2 中身が左右とも画面の端に届いている（追加要望2・設計§13）
  const 中身 = await page.getByTestId("file-column").evaluate((el) => {
    const e =
      el.querySelector("iframe") ??
      el.querySelector('[data-testid="file-body"]');
    const r = e?.getBoundingClientRect();
    return r ? { 左: Math.round(r.left), 右: Math.round(r.right) } : null;
  });
  expect(中身?.左, "中身の左が画面の端に届いている").toBe(0);
  expect(中身?.右, "中身の右が画面の端に届いている").toBe(390);

  // ④ 開いた直後はファイル側が見えている（設計§5）
  expect(
    await レール.evaluate((el) => el.scrollLeft),
    "開いた直後はファイル側",
  ).toBe(0);

  // ⑤ 払ってから別のファイルを開くと、ファイル側へ戻る
  await レール.evaluate((el) => {
    el.scrollLeft = 99999;
  });
  expect(
    await レール.evaluate((el) => el.scrollLeft),
    "セッション側へ払えること",
  ).toBeGreaterThan(0);
  await panel.getByTestId("folder-entry").filter({ hasText: PLAN }).click();
  await expect(page.getByTestId("file-view")).toBeVisible();
  await expect
    .poll(async () => レール.evaluate((el) => el.scrollLeft), {
      message: "別のファイルを開いたらファイル側へ戻ること",
    })
    .toBe(0);

  /*
    **同じ1枚を押し直したときも寄る**（設計§5）。押すのは「見たい」という意思表示なので、
    いま開いているものと同じかどうかは関係ない。

    **ここは1度落とし穴になった。** 「開いているファイルが変わったか」をパスで数える形に
    していたので、同じ1枚を押しても何も起きなかった——**セッション側に居るときに同じ
    ファイルを押した人が、押しても変わらないのを見る**ことになる。
  */
  await レール.evaluate((el) => {
    el.scrollLeft = 99999;
  });
  expect(
    await レール.evaluate((el) => el.scrollLeft),
    "もう一度セッション側へ払えること",
  ).toBeGreaterThan(0);
  await panel.getByTestId("folder-entry").filter({ hasText: PLAN }).click();
  await expect
    .poll(async () => レール.evaluate((el) => el.scrollLeft), {
      message: "同じファイルを押し直してもファイル側へ戻ること",
    })
    .toBe(0);
});

/**
 * ファイルの中身を末尾まで辿れること（`ファイルの中身をスクロールできない` 設計§8）。
 *
 * # なぜ E2E でしか捕まらないのか
 *
 * 壊れていたのは**高さの鎖**で、要素も `overflow-auto` も最初から在った。したがって
 * 「在ること」を見るテストは**壊れている側でも通る**。jsdom には配置が無く
 * `scrollHeight` も `clientHeight` も 0 を返すので、単体では原理的に測れない。
 *
 * しかも症状は「上のほうしか出ない」——**短い文書を開いたときと見分けが付かない**ので、
 * 目で見てもすぐには壊れていると分からない。
 */
test("長い文書を末尾まで辿れる（整形と編集の両方）", async ({ page }) => {
  await openDashboard(page);
  const panel = await openLongFile(page);

  // **一覧のほうも遡れること。** 同じ器の中で高さを取り合うので、片方を直した
  // 拍子にもう片方が伸び放題になっていないかを、同じ場所で見る
  await expectScrollable(
    panel.locator(`[data-testid="folder-children"][data-path="${PROJECT_DIR}"]`),
  );

  const body = page.getByTestId("file-body");

  // 整形して見るとき
  await expect(page.getByTestId("file-markdown")).toBeVisible();
  // **編集面（Milkdown/Crepe）は遅延読み込み＋非同期初期化。** `file-markdown` の器は
  // 用意が終わる前から見えているので、高さを測る前に中身の用意が整うのを待つ
  // （長い文書は読み込みに数秒かかるため timeout を延ばす）。
  await expect(page.getByTestId("file-markdown-editor")).toBeVisible({
    timeout: 60_000,
  });
  await expectScrollable(body);
  // **数だけでは「遡れた」と言い切れない。** 末尾の目印が実際に見えるところまで見る
  await expect(page.getByRole("heading", { name: TAIL })).toBeInViewport();

  // 編集で見るとき。**層が3つになった**（行番号・色付きの `<pre>`・打つ `<textarea>`）。
  //
  // **送りを持っているのは打つ層**で、見せる2層はそれに合わせて動く（設計§6-1 の
  // 条件3）。したがって「箱が遡れる」では足りない——**3層が同じだけ動いている**ことまで
  // 見る。ずれると、行番号と本文の行が合わなくなる。
  await page.getByTestId("file-toggle-mode").click();
  const editor = page.getByTestId("file-editor");
  await expect(editor).toBeVisible();
  await expectScrollable(editor);

  const 送り = await editor.evaluate(
    (el) => (el as HTMLTextAreaElement).scrollTop,
  );
  expect(送り, "打つ層が実際に遡れていること").toBeGreaterThan(0);
  for (const 綴り of [".file-editor-paint", ".file-editor-gutter"]) {
    const 動き = await page.locator(綴り).evaluate((el) => {
      const 行列 = new DOMMatrixReadOnly(getComputedStyle(el).transform);
      // 上へ送るので、写した値は負になる
      return -行列.m42;
    });
    expect(動き, `${綴り} が打つ層と同じだけ動いていない`).toBeCloseTo(送り, 0);
  }
});

/**
 * 狭い画面（全幅のドロワー）でも遡れること。
 *
 * 高さの決まり方が変わる（`fixed inset-0` になる）ので、広い画面で直っていても
 * こちらが直っている保証は無い。**そして、この画面はスマホで使うほうが本番**である。
 */
test("狭い画面でも、ファイルの中身を遡れる", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await openDashboard(page);
  await openLongFile(page);

  const body = page.getByTestId("file-body");
  await expect(page.getByTestId("file-markdown")).toBeVisible();
  // 編集面の用意が整ってから測る（上のテストと同じ理由。設計上 §8 参照）
  await expect(page.getByTestId("file-markdown-editor")).toBeVisible({
    timeout: 60_000,
  });
  await expectScrollable(body);
  // 下端が画面の外へ出ていないこと。**在るが届かない**を、位置まで見て否定する
  await expect(page.getByRole("heading", { name: TAIL })).toBeInViewport();
});

/**
 * 左パネルを開き、`MyDocs` へ入って長い文書を開く（上の2本で共有する手順）。
 *
 * 広い画面と狭い画面で**同じ手順**を通すのが要点——手順が分かれると、
 * 片方でしか踏まない道ができる。
 */
test("ファイルでも、素の改行と `<br/>` が改行として出る", async ({
  page,
}, testInfo) => {
  // **履歴と同じ配列を使っている**ことの現れ（`構造化ビューでメッセージの改行が
  // 反映されない` 設計§5）。`skipHtml` は rehype の**あと**に効くので、`<br/>` は
  // 先に `br` 要素へ変わって残る——**このリポジトリの文書が意図した行間が戻る**
  await 開いて選ぶ(page, BREAKS);

  const view = page.getByTestId("file-markdown");
  await expect(view).toBeVisible();
  // 行頭の `<br/>` が2つ ＋ 折り返しの改行が1つ。
  // ブロック編集面（ProseMirror）は文末に自分で足す空の段落を持ち、
  // そこへカーソルを置けるように `<br class="ProseMirror-trailingBreak">` を
  // 内部的に挿入する——これは編集面の都合であって文書側の改行ではないので、
  // 数える対象から外す
  await expect(
    view.locator("br:not(.ProseMirror-trailingBreak)"),
  ).toHaveCount(3);
  // 囲みコードの中では増えない
  await expect(view.locator("pre br")).toHaveCount(0);
  // `skipHtml` は効いたまま（字面としては出ない）
  await expect(view).not.toContainText("<br");

  // **見え方の良し悪しは目でしか言えない**ので、1枚だけ残す。
  //
  // **ファイルのパスを焼き込まないこと。** `screenshot({ path })` は**親フォルダを勝手に
  // 作る**ので、イシューのフォルダを指すと、そのイシューをクローズへ移したあとも
  // **走るたびに元の場所へフォルダが生えてくる**（実際にそうなった）。報告への添付なら
  // 置き場所は Playwright が決めるので、外に何も残らない
  await testInfo.attach("ファイル閲覧の見え方", {
    body: await view.screenshot(),
    contentType: "image/png",
  });
});

async function openLongFile(page: Page) {
  const group = await addProject(page, PROJECT_DIR);
  await group.dblclick({ position: { x: 5, y: 5 } });
  await expect(page.getByTestId("group-view")).toBeVisible();

  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();

  await フォルダを展開した状態にする(panel, "MyDocs");
  await panel.getByTestId("folder-entry").filter({ hasText: LONG }).click();
  await expect(page.getByTestId("file-view")).toBeVisible();
  return panel;
}

// ---------------------------------------------------------------------------
// 画像と HTML（`ファイル閲覧で画像とHTMLも表示する` テスト計画フェーズ5）
//
// ここでしか言えないのは「**本当に描かれるか**」と「**本当に外へ出ないか**」である。
// 細かい見え方は前のフェーズで済ませてある。
// ---------------------------------------------------------------------------

/** 左パネルを開いて、`MyDocs` の中の1件を選ぶところまで。 */
async function 開いて選ぶ(page: Page, name: string) {
  await openDashboard(page);
  const group = await addProject(page, PROJECT_DIR);
  await group.dblclick({ position: { x: 5, y: 5 } });
  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();
  await フォルダを展開した状態にする(panel, "MyDocs");
  await panel.getByTestId("folder-entry").filter({ hasText: name }).click();
  return panel;
}

test("画像が実際に描かれる", async ({ page }) => {
  await 開いて選ぶ(page, PICTURE);

  const image = page.getByTestId("file-image");
  await expect(image).toBeVisible();
  // **要素が在ることを見ても足りない。** 描けていない画像も要素としては在る
  await expect
    .poll(async () => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBeGreaterThan(0);
  await expect(page.getByTestId("file-meta")).toContainText(/^PNG ・ \d+ × \d+ px ・ \d/);
});

test("理解doc と同じ作りの HTML が、箱の中で読める", async ({ page }) => {
  await 開いて選ぶ(page, DOCUMENT);

  const frame = page.getByTestId("file-frame");
  await expect(frame).toBeVisible();
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  /*
    **HTML の箱には地を敷かない。** 箱の地はスクロールバーの溝にも回り込むので、
    白を敷くと暗い画面の右端に白い帯が残る（2026-12-03 の実測）。白い地は
    文書側（`:where(html)`）が持つ。
  */
  await expect(frame).not.toHaveClass(/bg-white/);

  const inside = page.frameLocator('[data-testid="file-frame"]');
  await expect(inside.locator("#見出し")).toHaveText("理解ドキュメント");
  // インライン `<style>` が効いていること（CSP の `style-src 'unsafe-inline'`）
  await expect
    .poll(async () =>
      inside.locator("#塗り").evaluate((el) => getComputedStyle(el).color),
    )
    .toBe("rgb(1, 2, 3)");
  // `data:` の画像とインライン SVG が出ること
  await expect
    .poll(async () =>
      inside
        .locator("#埋め込み")
        .evaluate((el: HTMLImageElement) => el.naturalWidth),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(async () =>
      inside
        .locator("#図形")
        .evaluate((el) => el.getBoundingClientRect().width),
    )
    .toBeGreaterThan(0);
});

test("SVG も箱の中で描かれる", async ({ page }) => {
  await 開いて選ぶ(page, VECTOR);

  const frame = page.getByTestId("file-frame");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  /*
    **SVG だけは箱に白を敷く。** `</svg>` の外へ要素を置けないので、
    HTML と同じ差し込みができない。地を決めていない SVG が暗い画面に沈まないよう、
    箱の白を残す。
  */
  await expect(frame).toHaveClass(/bg-white/);
  const inside = page.frameLocator('[data-testid="file-frame"]');
  await expect
    .poll(async () =>
      inside
        .locator("#四角")
        .evaluate((el) => el.getBoundingClientRect().width),
    )
    .toBeGreaterThan(0);
});

/**
 * 外への読み込みを、**受け取る側で**数える。
 *
 * # なぜブラウザ側の出来事では言えないのか
 *
 * 実測で2通り踏んだ。**`request` は CSP に止められた要求でも上がり**（＝出たように
 * 見える）、**`requestfailed` は上がらない**（＝止めた証拠にもならない）。どちらも
 * 「網へ出たか」という問いに答えていない。
 *
 * **本物の受け口を立てて、そこへ1件でも届いたかを数える。** 届いていなければ
 * 出ていない、で議論の余地が無い。
 */
async function 外の受け口() {
  const http = await import("node:http");
  const 届いた: string[] = [];
  const server = http.createServer((request, response) => {
    届いた.push(request.url ?? "(パスなし)");
    response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("受け口の番号が分かりません");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    届いた,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

test("script は動くが、外へは1件も出ない", async ({ page }) => {
  const 外 = await 外の受け口();
  // **宛先はここで焼き込む。** 受け口の番号は立ててみないと分からないので、
  // 材料もこの場で書く（固定の番号にすると、埋まっている機械で嘘の緑になる）
  const html = DANGEROUS_HTML.replaceAll(
    OUTSIDE_MARK,
    `${外.origin}/beacon.png`,
  );
  const 材料 = path.join(PROJECT_DIR, "MyDocs", DANGEROUS);
  fs.writeFileSync(材料, html, "utf8");

  try {
    await 開いて選ぶ(page, DANGEROUS);
    await expect(page.getByTestId("file-frame")).toBeVisible();

    const inside = page.frameLocator('[data-testid="file-frame"]');
    /*
      **script は動くようになった**（`ファイルの中身に掛けた隔離を、script の1段だけ
      解く` 設計§2）。理解ドキュメントの作法が文書内で完結するインライン script を
      許しているのに、読む側が黙って落としていた——それがこの工事の出発点である。
    */
    await expect(inside.locator("#印")).toHaveText("書き換えられた");
    // 描き終わってから数える。**先に数えると、まだ出ていないだけの0を見る**
    await expect
      .poll(async () =>
        inside.locator("#外").evaluate((el: HTMLImageElement) => el.complete),
      )
      .toBe(true);
    /*
      **ここがこの工事の要である**（設計§7-1）。「動かないから出ない」では、緩めた
      意味が確かめられていない。**動く script が居てなお0件**であることを見る。

      **取ってくる道は2本ある**（`<img>` と `fetch`）ので、材料は両方を試している。
      片方だけだと、もう片方の指令を落としても「出ない」が通ってしまう——実際に
      `default-src 'none'` を外して確かめたら、`img-src data:` だけで止まっていた。

      **数える前に間を置く。** `fetch` は非同期なので、すぐ数えると**まだ出ていない
      だけの0**を見る。
    */
    await page.waitForTimeout(700);
    expect(外.届いた, "網へは1バイトも出ていないこと").toHaveLength(0);
    // **箱は出自を持たない。** `allow-same-origin` を書き忘れたらここが落ちる（設計§4-2）
    expect(
      await inside.locator("#印").evaluate(() => String(window.origin)),
      "出自を名乗れないこと",
    ).toBe("null");

    // **肯定側の裏取り。** 同じ材料が、隔離の外でなら動いて外へも出る。
    // これが無いと、材料の script が最初から壊れていても上は通る
    const control = await page.evaluate(async (source) => {
      const frame = document.createElement("iframe");
      frame.srcdoc = source;
      document.body.appendChild(frame);
      await new Promise((done) => {
        frame.addEventListener("load", done, { once: true });
        setTimeout(done, 2000);
      });
      return (
        frame.contentDocument?.getElementById("印")?.textContent ?? "(読めず)"
      );
    }, html);
    expect(control, "隔離の外でなら、この材料の script は動く").toBe(
      "書き換えられた",
    );
    /*
      **肯定側の裏取りは、外への読み込みのほうへ移した。** script が動くことは箱の中で
      既に見ているので、ここで裏を取りたいのは**「出ないこと」が探し方の誤りでない**
      ことだけである。隔離の外でなら同じ材料が実際に外へ出る。
    */
    await expect
      .poll(() => 外.届いた.length, {
        message: "隔離の外でなら、この材料は外へ出る",
      })
      .toBeGreaterThan(0);
  } finally {
    await 外.close();
    // 材料を元へ戻す（次のテストが同じファイルを開く）
    fs.writeFileSync(材料, DANGEROUS_HTML, "utf8");
  }
});

test("箱の側から allow-scripts を外すと、script は動かなくなる", async ({
  page,
}) => {
  /*
    **二重の鍵の、片方ずつ**（設計§9-2）。緩めた先でも鍵は2枚あり、**片方ずつ効くことを
    見ないと、二重であることを確かめたことにならない。**

    ここで見るのは**箱の側**。属性から `allow-scripts` を落とすと、サーバの CSP が
    許していても動かなくなる。**両方が同じ1段で揃っていないと効かない**という設計
    （§2）の裏返しである。
  */
  await 開いて選ぶ(page, DANGEROUS);
  await expect(page.getByTestId("file-frame")).toBeVisible();

  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>(
      '[data-testid="file-frame"]',
    );
    if (frame === null) {
      throw new Error("箱が見つかりません");
    }
    frame.setAttribute("sandbox", "");
    // 属性を変えただけでは読み込み直されない。同じ宛先へ入れ直す
    frame.src = `${frame.src}&再読み込み=1`;
  });

  const inside = page.frameLocator('[data-testid="file-frame"]');
  await expect(inside.locator("#印")).toHaveText("元のまま");
});

test("生で返した .js は、script として実行できない", async ({ page }) => {
  /*
    **口を広げたぶんの守りを固定する**（設計§5-3）。`.js` も `text/plain` で返るように
    なったが、**`text/javascript` では返さない**。守っているのは `nosniff` の1枚だけで、
    ダッシュボード本体は CSP を1つも出していないので二重にする道が無い。

    2026-09-04 に実ブラウザで測ってあるが、**製品の口でも固定しておく**。
  */
  // **画面の口をそのまま叩く。** `.js` は箱に入らない種別なので、宛先は自分で組む
  const 宛先 = `/api/hosts/local/file?path=${encodeURIComponent(
    path.join(PROJECT_DIR, "MyDocs", SCRIPTY),
  )}&as=raw`;

  await openDashboard(page);
  await addProject(page, PROJECT_DIR);

  const 走った = await page.evaluate(async (src) => {
    await new Promise((done) => {
      const el = document.createElement("script");
      el.src = src;
      el.onload = () => done(null);
      el.onerror = () => done(null);
      document.head.appendChild(el);
      setTimeout(() => done(null), 2000);
    });
    return (
      (window as unknown as { __走った?: string }).__走った ?? "(走っていない)"
    );
  }, 宛先);

  expect(走った, "実行されないこと").toBe("(走っていない)");

  // **肯定側の裏取り。** 同じ中身が、実行できる型で返れば走る。これが無いと
  // 「材料がもともと動かないだけ」と見分けが付かない
  const 裏取り = await page.evaluate(async () => {
    const blob = new Blob(['window.__裏 = "走った"'], {
      type: "text/javascript",
    });
    const src = URL.createObjectURL(blob);
    await new Promise((done) => {
      const el = document.createElement("script");
      el.src = src;
      el.onload = () => done(null);
      el.onerror = () => done(null);
      document.head.appendChild(el);
      setTimeout(() => done(null), 2000);
    });
    return (window as unknown as { __裏?: string }).__裏 ?? "(走っていない)";
  });
  expect(裏取り, "実行できる型でなら走ること").toBe("走った");
});

test("ブラウザで開くと、新しいタブでも script が動く", async ({
  page,
  context,
}) => {
  /*
    **2件を1つの設計として解いた理由が、ここに出る。** 新しいタブで開いても通るのは
    同じ `?as=raw` の口なので、**サーバの CSP がそのまま効く**。片方だけ緩めていたら、
    ファイルビュアの中では動くのに新しいタブでは黙って死ぬ——**表からは見えない**
    食い違いになる（`メタ.md`）。
  */
  const 外 = await 外の受け口();
  const html = DANGEROUS_HTML.replaceAll(
    OUTSIDE_MARK,
    `${外.origin}/beacon.png`,
  );
  const 材料 = path.join(PROJECT_DIR, "MyDocs", DANGEROUS);
  fs.writeFileSync(材料, html, "utf8");

  try {
    await 開いて選ぶ(page, DANGEROUS);
    const 開く = page.getByTestId("file-open-tab");
    await expect(開く).toBeVisible();

    const 新タブ = await Promise.all([
      context.waitForEvent("page"),
      開く.click(),
    ]).then(([出た]) => 出た);
    await 新タブ.waitForLoadState("load");

    // **ファイルビュアの中と同じ結果になること。** これが要件の「通常通りビューアーで
    // 表示される」の実体である
    await expect(新タブ.locator("#印")).toHaveText("書き換えられた");
    // **それでも外へは出ない。** ヘッダ側の鍵はトップレベルでも効いている
    await 新タブ.waitForTimeout(700);
    expect(外.届いた, "新しいタブでも網へは出ないこと").toHaveLength(0);
    await 新タブ.close();
  } finally {
    await 外.close();
    fs.writeFileSync(材料, DANGEROUS_HTML, "utf8");
  }
});

test("描けない種別も、新しいタブで字が出る", async ({ page, context }) => {
  /*
    **415 を見せない**（設計§5-1）。要件が「ファイルによって表示するか判別する必要は
    今のところない」と言っているので、押した結果がエラー画面では辻褄が合わない。
  */
  await 開いて選ぶ(page, PLAN);

  const 新タブ = await Promise.all([
    context.waitForEvent("page"),
    page.getByTestId("file-open-tab").click(),
  ]).then(([出た]) => 出た);
  await 新タブ.waitForLoadState("load");

  await expect(新タブ.locator("body")).toContainText("済んだこと");
  await 新タブ.close();
});

test("狭い窓でも、操作の列が横へはみ出さない", async ({ page }) => {
  /*
    **4つ目を足したぶん**（設計§6-4）。操作の群は「縮まない・折り返さない」設定だった
    ので、そのままだと狭い窓で横へはみ出す。**jsdom は矩形を固定で返すので、ここでしか
    言えない**——設計§11 の未決4 をここで解消する。
  */
  await page.setViewportSize({ width: 390, height: 780 });
  await 開いて選ぶ(page, PLAN);

  const 溢れ = await page.getByTestId("file-open-tab").evaluate((el) => {
    const 群 = el.parentElement;
    if (群 === null) {
      throw new Error("操作の列が見つかりません");
    }
    return { はみ出し: 群.scrollWidth - 群.clientWidth };
  });
  expect(
    溢れ.はみ出し,
    "操作の列が入れ物からはみ出していないこと",
  ).toBeLessThanOrEqual(1);

  // どれも押せること（隠れていないこと）。**3つの工事で部品が増えた**——
  // 探す・文字の大きさが同じ帯に入っている
  for (const id of [
    "file-find-open",
    "file-zoom-out",
    "file-zoom-reset",
    "file-zoom-in",
    "file-toggle-mode",
    "file-open-tab",
    "file-close",
  ]) {
    const 的 = page.getByTestId(id);
    if ((await 的.count()) === 0) {
      continue;
    }
    await expect(的).toBeVisible();
  }
});

test("壊れた画像でも画面は壊れない", async ({ page }) => {
  await 開いて選ぶ(page, BROKEN);

  // **断られたのとは別の言い方**（サーバは読めているので断っていない）
  await expect(page.getByTestId("file-broken")).toContainText(
    "画像として読めません",
  );
  await expect(page.getByTestId("file-error")).toHaveCount(0);
  // 画面そのものは生きている（生テキストへの逃げ道は今までどおり押せる）
  await expect(page.getByTestId("file-open-tab")).toBeVisible();
});

test("上限を超える画像は、理由と大きさが出る", async ({ page }) => {
  // **開く前に置く。** 一覧はパネルを開いたときに1回読むだけなので、
  // 開いたあとに置いたファイルは行として現れない（押す相手が永久に出てこない）
  const huge = path.join(PROJECT_DIR, "MyDocs", HUGE);
  // 画像の上限は天井（ローカルモードは 100 MiB）。読まずに大きさで断られるので、疎でよい
  const fd = fs.openSync(huge, "w");
  fs.ftruncateSync(fd, 100 * 1024 * 1024 + 1);
  fs.closeSync(fd);
  try {
    await 開いて選ぶ(page, HUGE);
    const error = page.getByTestId("file-error");
    await expect(error).toBeVisible();
    await expect(error, "大きさが読めること").toContainText("104857601");
    // 描こうとしていないこと（断られた側の道を通っている）
    await expect(page.getByTestId("file-image")).toHaveCount(0);
  } finally {
    // **その場で消す。** 置きっぱなしにしない
    fs.rmSync(huge, { force: true });
  }
});

test("HTML でも編集と整形を行き来できる", async ({ page }) => {
  await 開いて選ぶ(page, DOCUMENT);
  await expect(page.getByTestId("file-frame")).toBeVisible();

  await page.getByTestId("file-toggle-mode").click();
  // **`textarea` の中身は `value` であって字ではない。** `toContainText` は当たらない
  await expect(page.getByTestId("file-editor")).toHaveValue(/<h1 id="見出し">/);
  await expect(page.getByTestId("file-frame")).toHaveCount(0);

  await page.getByTestId("file-toggle-mode").click();
  await expect(page.getByTestId("file-frame")).toBeVisible();
});

test("狭い幅でも、画像と箱がページを横へはみ出させない", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await 開いて選ぶ(page, PICTURE);
  await expect(page.getByTestId("file-image")).toBeVisible();

  const widths = await page.evaluate(() => ({
    body: document.body.scrollWidth,
    window: window.innerWidth,
  }));
  expect(widths.body, "ページ全体が横へはみ出さないこと").toBeLessThanOrEqual(
    widths.window,
  );
});

test("一覧の印が、種別ごとに分かれている", async ({ page }) => {
  // **単体テストは「印を引ける」までしか言えない。** 実際に行へ出ているかは、
  // 一覧を描いてみないと分からない
  await openDashboard(page);
  const group = await addProject(page, PROJECT_DIR);
  await group.dblclick({ position: { x: 5, y: 5 } });
  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await フォルダを展開した状態にする(panel, "MyDocs");

  const 印 = async (name: string) =>
    panel
      .locator(`[data-testid="folder-entry"][data-name="${name}"]`)
      .getByTestId("folder-entry-icon")
      .locator("svg")
      .getAttribute("data-icon");

  const 画像 = await 印(PICTURE);
  const 文書 = await 印(DOCUMENT);
  const 計画 = await 印(PLAN);
  const 図 = await 印(VECTOR);

  expect(画像, "画像は画像の印").toBe("image");
  expect(文書, "HTML はそれと分かる印").toBe("code");
  expect(計画, "Markdown はそれと分かる印").toBe("document");
  expect(図, "SVG は画像と同じ印").toBe(画像);
  // **3つが互いに違うこと。** 片方だけ変えて同じに戻すのを防ぐ
  expect(new Set([画像, 文書, 計画]).size).toBe(3);
});

/*
  ここから下は `イシューグループ_2026-0826-1146`（ファイルのパネルの置き場所と幅。
  テスト計画フェーズ4）。**縁で幅が変わること**と、**狭い画面で縁を出さないこと**を通す。

  上の既存分と合わせて、この1ファイルが「移設で壊していないこと」と「新しくできること」
  の両方を持つ。
*/

/** 幅を測る。**`getBoundingClientRect` で実際の見た目を見る**（クラス名では言えない）。 */
async function 幅(box: Locator): Promise<number> {
  const rect = await box.boundingBox();
  if (!rect) {
    throw new Error("位置が取れません");
  }
  return rect.width;
}

/** 位置ごと欲しいとき。**押しのけているかは、幅ではなく左端で分かる。** */
async function 矩形(box: Locator) {
  const rect = await box.boundingBox();
  if (!rect) {
    throw new Error("位置が取れません");
  }
  return rect;
}

/** 左端。押しのけの前後で比べるためだけに使う。 */
async function 左端(box: Locator): Promise<number> {
  return (await 矩形(box)).x;
}

/** 縁をマウスで掴んで動かす。**しきい値（3px）を必ず超える刻みで運ぶ。** */
async function 縁を引く(page: Page, edge: "folder" | "file", dx: number) {
  const 縁 = page.locator(`[data-testid="files-resizer"][data-edge="${edge}"]`);
  const box = await 縁.boundingBox();
  if (!box) {
    throw new Error("縁の位置が取れません");
  }
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let step = 1; step <= 8; step += 1) {
    await page.mouse.move(x + (dx * step) / 8, y);
  }
  await page.mouse.up();
}

/**
 * 縁を**指で**掴んで動かす。
 *
 * **CDP でしか合成できない**（`swipeTerminal` と同じ理由）。`page.dispatchEvent` は
 * リスナーへ届きはするが既定動作が一切起きないので、**握れているかを一度も確かめない
 * まま緑になる**。
 *
 * `jitter` を入れるのは、**実機の指が真っ直ぐ動かない**ため。真っ直ぐな合成タッチ
 * だけだと、壊した状態でも通ることが既存イシューで実測されている（2px と 12px では
 * 通り、30px で初めて落ちた）。
 */
async function 縁を指で引く(
  page: Page,
  edge: "folder" | "file",
  dx: number,
  jitter = 30,
) {
  const 縁 = page.locator(`[data-testid="files-resizer"][data-edge="${edge}"]`);
  const box = await 縁.boundingBox();
  if (!box) {
    throw new Error("縁の位置が取れません");
  }
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;

  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    // **縦にも振れる小さな1回目。** ここで向きを取り違える実装だと、そのなぞりは
    // 二度と握れない
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x + 4, y: y + jitter }],
    });
    for (let step = 1; step <= 8; step += 1) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          {
            x: x + (dx * step) / 8,
            y: y + (step % 2 === 0 ? jitter : -jitter),
          },
        ],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await cdp.detach();
  }
}

test("縁を掴むと、フォルダの幅が実際に変わる", async ({ page }) => {
  await openDashboard(page);
  await openLongFile(page);
  const panel = page.getByTestId("project-files-panel");

  const 前 = await 幅(panel);
  expect(前, "既定は 20rem").toBeCloseTo(320, 0);

  await 縁を引く(page, "folder", 80);

  const 後 = await 幅(panel);
  expect(後, "引いたぶん広がること").toBeGreaterThan(前);
  expect(後).toBeCloseTo(400, 0);
});

test("縁を掴むと、ファイルの中身の列の幅も変わる", async ({ page }) => {
  await openDashboard(page);
  await openLongFile(page);
  const column = page.getByTestId("file-column");

  const 前 = await 幅(column);
  await 縁を引く(page, "file", -100);

  expect(await 幅(column), "左へ引けば縮むこと").toBeLessThan(前);
});

test("広い窓では、サイドバーが被さらずに右のものを押しのける", async ({
  page,
}) => {
  /*
    **計画フェーズ7 の本体。** 0.1.41 までは広い窓でも被せていたが、サイドバーは
    ファイルを選んでも畳まないので**開いたまま読む時間が長い**——被さっている限り、
    その裏のファイルの中身は読めない。

    **「見えているか」では言えない。** ずれずに被さっていても、手前のパネルは普通に
    描かれるので画面は破綻しない。**左端を数字で測り、重なっていないことまで見る。**

    レールはセッションが1本も無いと描かれないので、ここだけは起こしてから測る。
  */
  await openDashboard(page);
  await spawnSession(page, PROJECT_DIR);
  const group = page.locator(
    `[data-testid="project-group"][data-project="${PROJECT_DIR}"]`,
  );
  await group.dblclick({ position: { x: 5, y: 5 } });
  await expect(page.getByTestId("group-view")).toBeVisible();

  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await フォルダを展開した状態にする(panel, "MyDocs");
  await panel.getByTestId("folder-entry").filter({ hasText: LONG }).click();
  const column = page.getByTestId("file-column");
  const rail = page.getByTestId("group-rail");
  await expect(column).toBeVisible();

  // **畳んだ状態を基準にする。** 開いた側だけ見ても、寄ったのかどうかは言えない
  await page.getByTestId("project-files-toggle").click();
  await expect(panel).toBeHidden();
  const 畳んだときの列 = await 左端(column);
  const 畳んだときのレール = await 左端(rail);

  await page.getByTestId("project-files-toggle").click();
  await expect(panel).toBeVisible();

  /*
    **滑り終わるまで待つ**（220ms のスライド）。「増えたか」で待つと**1フレーム目で
    条件が満たされ、途中の値を掴む**——実際に踏んだ（336 のところで 285 を測った）。
    **落ち着いた値そのもので待つ。**

    寄る量は**フォルダの幅（既定 320）**。サイドバーの右の間隔は持たない
    （見える隙間はアプリの左の余白 12px がそのまま担う）
  */
  await expect
    .poll(async () => Math.round((await 左端(column)) - 畳んだときの列), {
      message: "中身の列が、フォルダの幅ぶん右へ寄ること",
    })
    .toBe(320);
  expect(
    (await 左端(rail)) - 畳んだときのレール,
    "セッションのレールも同じだけ寄ること",
  ).toBeCloseTo(320, -1);

  // **被さっていないこと。** 寄ったうえで、なお重なっていたら押しのけていない
  const サイドバー = await 矩形(panel);
  expect(
    サイドバー.x + サイドバー.width,
    "サイドバーの右端が、中身の列の左端を越えないこと",
  ).toBeLessThanOrEqual((await 左端(column)) + 1);
});

/**
 * セッション専用画面で、サイドバーを開いたまま中身の列を開く。**セッションの面の幅を返す。**
 *
 * `サイドバーを押しのけるとセッションの面が潰れる`：中身の列の上限が窓の幅に対して
 * 掛かっていて、サイドバーが押しのけたぶんを見ていなかった（窓 780px で 0px）。
 */
async function セッション専用画面でファイルを開く(page: Page) {
  await openDashboard(page);
  const tile = await spawnSession(page, PROJECT_DIR);
  const id = await tile.getAttribute("data-card-id");
  expect(id).toBeTruthy();
  await page.goto(`/s/${id}`);
  await expect(page.getByTestId("session-view")).toBeVisible();

  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();
  await フォルダを展開した状態にする(panel, "MyDocs");
  await panel.getByTestId("folder-entry").filter({ hasText: LONG }).click();
  await expect(page.getByTestId("file-column")).toBeVisible();
}

/**
 * レールの中の、セッションの面（`isolate` を持つ列）の幅。**滑り終わった値で返す。**
 *
 * 待ちはブラウザの中で済ませる（機械が混んでいると、1回ごとの往復が数秒かかり、外から
 * 繰り返すと待ちの上限を越える）。
 */
async function セッションの面の幅(page: Page): Promise<number> {
  return page.getByTestId("session-rail").evaluate(async (el) => {
    const 測る = () => {
      const セッション = [...el.children].find((c) =>
        c.className.toString().includes("isolate"),
      );
      return Math.round(セッション?.getBoundingClientRect().width ?? 0);
    };
    let 前 = -1;
    let 同じ回数 = 0;
    for (let n = 0; n < 40 && 同じ回数 < 3; n += 1) {
      await new Promise((done) => setTimeout(done, 80));
      const 今 = 測る();
      同じ回数 = 今 === 前 ? 同じ回数 + 1 : 0;
      前 = 今;
    }
    return 前;
  });
}

test("窓 780px でサイドバーを開いても、セッションの面が押せる大きさを保つ", async ({
  page,
}) => {
  await page.setViewportSize({ width: 780, height: 780 });
  await セッション専用画面でファイルを開く(page);

  // 直す前は 0px（窓の 50% の 390px を中身の列が取り、サイドバーが取った残りを食い尽くした）。
  // 床（中身の列 160px）で止まるので、いまは 228px 残る
  expect(
    await セッションの面の幅(page),
    "セッションの面が押せる大きさ（200px）を割らないこと",
  ).toBeGreaterThanOrEqual(200);

  // サイドバーを閉じれば、中身の列は覚えている幅（窓の 50%）へ戻る
  const 列 = page.getByTestId("file-column");
  const 開いているとき = await 幅(列);
  await page.getByTestId("project-files-toggle").click();
  await expect(page.getByTestId("project-files-panel")).toBeHidden();
  await expect
    .poll(async () => Math.round(await 幅(列)), {
      message: "サイドバーを閉じたら、中身の列が元の幅へ戻ること",
    })
    .toBeGreaterThan(Math.round(開いているとき) + 100);
});

test("縁を右へ引き切っても、セッションの面が押せる大きさを割らない", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 780 });
  await セッション専用画面でファイルを開く(page);
  expect(
    await セッションの面の幅(page),
    "開いた直後（引く前）もセッションの面が押せる大きさを保つこと",
  ).toBeGreaterThanOrEqual(200);

  await 縁を引く(page, "file", 2000);

  // 窓 1000px・サイドバー 320：中身の列の上限は 1000 − 12 − 320 − 16 − 240 = 412（窓の 50% なら 500）
  expect(
    await セッションの面の幅(page),
    "引き切ってもセッションの面が 240px を割らないこと",
  ).toBeGreaterThanOrEqual(236);
  expect(
    Math.round(await 幅(page.getByTestId("file-column"))),
    "中身の列の上限は、窓の割合ではなく、サイドバーの残りに対して掛かること",
  ).toBeLessThanOrEqual(412);

  // 覚えるのは希望の幅。上限で止まった値（384）まで、希望として書き込まない
  const 覚え = await page.evaluate(() =>
    globalThis.localStorage.getItem("agentdashboard.project-files-width"),
  );
  expect(JSON.parse(覚え ?? "{}").folder, "フォルダの幅は変わっていない").toBe(320);
});

test("広い窓では、サイドバーを開いても中身の列の上限は今までどおり", async ({
  page,
}) => {
  // 左の PJT タブの列（200px）を足した窓。列を除く 1280px の 50% が上限になる
  await page.setViewportSize({ width: 1480, height: 780 });
  await セッション専用画面でファイルを開く(page);

  await 縁を引く(page, "file", 2000);

  expect(
    Math.round(await 幅(page.getByTestId("file-column"))),
    "列を除いた幅の 50%（640px）で止まること",
  ).toBe(640);
});

test("PJT タブの列が出ている 1280px の窓でも、引き切ってセッションの面が 240px を割らない", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 780 });
  await セッション専用画面でファイルを開く(page);
  await expect(page.getByTestId("pjt-tabs")).toBeVisible();

  await 縁を引く(page, "file", 2000);

  expect(await セッションの面の幅(page)).toBeGreaterThanOrEqual(236);
  // 1280 − 列 200 − 余白 18 − サイドバー 320 − 隙間 16 − セッション 240
  expect(
    Math.round(await 幅(page.getByTestId("file-column"))),
  ).toBeLessThanOrEqual(486);
});

test("下限より狭くも、上限より広くもできない", async ({ page }) => {
  await openDashboard(page);
  await openLongFile(page);
  const panel = page.getByTestId("project-files-panel");

  // 思い切り左へ。**0 にはならない**——畳むのは切り替えボタンの仕事（設計§4）
  await 縁を引く(page, "folder", -2000);
  const 狭いとき = await 幅(panel);
  expect(狭いとき, "下限（10rem）で止まること").toBeCloseTo(160, 0);

  // 思い切り右へ。上限は絶対値（40rem）と画面比（40%）の狭いほう
  await 縁を引く(page, "folder", 4000);
  const 広いとき = await 幅(panel);
  expect(広いとき).toBeGreaterThan(狭いとき);
  expect(広いとき, "上限を超えないこと").toBeLessThanOrEqual(640);

  // **ページ全体が横へはみ出さないこと。** 幅を広げても破れない
  const overflows = await page.evaluate(() => {
    const de = document.documentElement;
    return de.scrollWidth > de.clientWidth;
  });
  expect(overflows, "上限が効いていればページは横へ広がらない").toBe(false);
});

test("変えた幅は、読み込み直しても残る", async ({ page }) => {
  await openDashboard(page);
  await openLongFile(page);
  const panel = page.getByTestId("project-files-panel");

  await 縁を引く(page, "folder", 120);
  const 変えた幅 = await 幅(panel);
  expect(変えた幅).toBeGreaterThan(400);

  await page.reload();
  /*
    **押し直さない。** 開閉は `localStorage` に残るので、読み込み直すと**開いた状態で
    戻ってくる**——押すと畳む側へ倒れる。

    それでも以前これが通っていたのは、畳む動きが `x` の平行移動だけで**幅を変えない**
    まま 220ms のあいだ要素を DOM に残すからで、**退場の最中に測っていた**。実行機が遅ければ
    `boundingBox()` が `null` を返して落ちる形だった
  */
  await expect(page.getByTestId("project-files-panel")).toBeVisible();

  // **離した時点の値が正**（設計§5）。読み込み直しても同じ幅で始まる
  expect(await 幅(page.getByTestId("project-files-panel"))).toBeCloseTo(
    変えた幅,
    0,
  );
});

test("展開していたフォルダは、読み込み直しても展開したまま残る", async ({ page }) => {
  await openDashboard(page);
  const group = await addProject(page, PROJECT_DIR);
  await group.dblclick({ position: { x: 5, y: 5 } });
  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();

  // **2段展開する。** 1段では、覚えていなくても同じ場所に見えてしまう
  const 中 = path.join(PROJECT_DIR, "MyDocs");
  const 掘った先 = path.join(中, DEEP);
  const 奥 = path.join(掘った先, "奥.md");
  await フォルダを展開した状態にする(panel, "MyDocs", 中);
  await フォルダを展開した状態にする(panel, DEEP, 掘った先);
  await expect(行(panel, 奥)).toHaveCount(1);

  await page.reload();

  // **押し直さない。** 開閉も展開も覚えているので、開いて展開した状態で戻ってくる
  await expect(行(panel, 中)).toHaveAttribute("aria-expanded", "true");
  await expect(行(panel, 掘った先)).toHaveAttribute("aria-expanded", "true");
  await expect(行(panel, 奥)).toHaveCount(1);
});

test("開いていたファイルは、読み込み直しても残る", async ({ page }) => {
  await openDashboard(page);
  await openLongFile(page);
  const 開いた先 = path.join(PROJECT_DIR, "MyDocs", LONG);
  await expect(page.getByTestId("file-view")).toHaveAttribute(
    "data-path",
    開いた先,
  );

  await page.reload();

  await expect(page.getByTestId("file-view")).toHaveAttribute(
    "data-path",
    開いた先,
  );
});

function 行(panel: Locator, full: string): Locator {
  return panel.locator(`[data-testid="folder-entry"][data-path="${full}"]`);
}

async function 覚えの展開(page: Page): Promise<unknown> {
  return await page.evaluate((key) => {
    const table = JSON.parse(globalThis.localStorage.getItem("agentdashboard.project-files-place") ?? "{}") as Record<
      string,
      { expanded?: unknown }
    >;
    return table[key]?.expanded ?? null;
  }, JSON.stringify(["local", PROJECT_DIR]));
}

async function 消えるを展開する(page: Page, 消える: string): Promise<Locator> {
  await openDashboard(page);
  const group = await addProject(page, PROJECT_DIR);
  await group.dblclick({ position: { x: 5, y: 5 } });
  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();
  await フォルダを展開した状態にする(panel, "MyDocs", path.join(PROJECT_DIR, "MyDocs"));
  await フォルダを展開した状態にする(panel, "消える", 消える);
  await expect.poll(() => 覚えの展開(page)).toContain(消える);
  return panel;
}

test("覚えていた展開中のフォルダが消えていたら、断り文を出さずにその枝を畳む", async ({ page }) => {
  const 消える = path.join(PROJECT_DIR, "MyDocs", "消える");
  fs.mkdirSync(消える, { recursive: true });
  try {
    const panel = await 消えるを展開する(page, 消える);

    let 断った = 0;
    await page.route(
      (url) => url.pathname.endsWith("/dir") && url.searchParams.get("path") === 消える,
      async (route) => {
        断った += 1;
        await route.fulfill({ status: 404, body: "その場所は見つかりません" });
      },
    );
    await page.reload();

    await expect.poll(() => 断った, "その枝の問い合わせが 404 を受け取ったこと").toBeGreaterThan(0);
    await expect(行(panel, 消える)).toHaveAttribute("aria-expanded", "false");
    await expect(panel.getByTestId("folder-error")).toHaveCount(0);
    await expect(行(panel, path.join(PROJECT_DIR, "MyDocs"))).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => 覚えの展開(page)).not.toContain(消える);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    fs.rmSync(消える, { recursive: true, force: true });
  }
});

test("覚えていた展開中のフォルダを本当に消して読み込み直しても、断り文を出さず、ほかの行は出ている", async ({ page }) => {
  const 消える = path.join(PROJECT_DIR, "MyDocs", "消える");
  fs.mkdirSync(消える, { recursive: true });
  try {
    const panel = await 消えるを展開する(page, 消える);

    // **実際に消してから読み込み直す。** 覚えている先が無くなった状況を作る
    fs.rmSync(消える, { recursive: true, force: true });
    await page.reload();

    await expect(行(panel, path.join(PROJECT_DIR, "MyDocs"))).toHaveAttribute("aria-expanded", "true");
    await expect(行(panel, path.join(PROJECT_DIR, "MyDocs", DEEP))).toHaveCount(1);
    await expect(行(panel, 消える)).toHaveCount(0);
    // **断り文を出さない。** 覚えていた場所は、利用者がいま押したものではない
    await expect(panel.getByTestId("folder-error")).toHaveCount(0);
  } finally {
    fs.rmSync(消える, { recursive: true, force: true });
  }
});

test("縁は指でも掴める", async ({ page }) => {
  // **`touch-action: none` と「1回目で握る」が両方効いていないと、ここで落ちる。**
  // 単体テストは「そう書いてある」までしか言えない
  await openDashboard(page);
  await openLongFile(page);
  const panel = page.getByTestId("project-files-panel");

  const 前 = await 幅(panel);
  await 縁を指で引く(page, "folder", 90);

  expect(await 幅(panel), "指でも広がること").toBeGreaterThan(前);
});

test("狭い画面では、サイドバーは左端の帯で、裏が見えている", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await openDashboard(page);
  await openLongFile(page);

  /*
    **2026-08-28 に期待が変わった。** それまでは「両方が全幅の層になる」ことを
    見ていたが、実機で触って3つの不具合になった——裏が何も見えない・アプリの
    ヘッダごと覆うので切り替えボタンへ届かない・被さっているのか画面が切り替わった
    のか分からない。利用者が示した参考（ChatGPT のウェブアプリ）に合わせた。

    **縁は出ない**のは変わらない。`md` を JS から読まない約束（`lib/pointer.ts` の
    「画面幅では判定しない」）なので、出し分けは CSS（`hidden md:block`）がやる
    ——DOM には居たまま `display: none` になる
  */
  for (const 縁 of await page.getByTestId("files-resizer").all()) {
    await expect(縁).toBeHidden();
  }

  const panel = page.getByTestId("project-files-panel");
  const 帯 = await 矩形(panel);
  expect(帯.width, "サイドバーは 20rem の帯（全画面にしない）").toBeCloseTo(
    320,
    0,
  );
  /*
   **これが「裏が見えている」の本体。** 幅だけ見ても足りない——左端から出ているので、
   **右端が画面の端に届いていないこと**まで見て初めて言える
   */
  expect(帯.x + 帯.width, "右端が画面の端に届いていないこと").toBeLessThan(390);

  await expect(page.getByTestId("project-files-close")).toBeInViewport();

  /*
    **膜が画面全体を覆っていること。** 裏がそのままの明るさだと、被さっているのか
    画面が切り替わったのか分からない（参考の実測：ヘッダも本文も入力欄も、同じ比で
    約半分の明るさへ落ちていた）
  */
  const 膜 = await 矩形(page.getByTestId("sidebar-scrim"));
  expect(膜.width, "膜は画面いっぱい").toBeCloseTo(390, 0);
  expect(膜.height, "膜は画面いっぱい").toBeCloseTo(780, 0);

  // **膜を押しても畳める。** 押しても何も起きない膜は行き止まりになる
  await page.mouse.click(370, 400);
  await expect(panel).toBeHidden();
});

test("狭い画面でファイルを開いても、切り替えボタンへ届く", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await openDashboard(page);
  await openLongFile(page);

  /*
    **中身の列が全画面の層だったとき、ここが塞がっていた**（2026-08-28 に実機で踏んだ）。
    列がアプリのヘッダごと覆うので、サイドバーを開き直す道が無くなる。

    **「在ること」では言えない。** 覆われていても DOM には居るので、`toBeVisible` は
    通ってしまう。**実際に押して**、Playwright の届くかどうかの判定に任せる
  */
  await page.getByTestId("project-files-close").click();
  await expect(page.getByTestId("project-files-panel")).toBeHidden();
  await expect(page.getByTestId("file-column")).toBeVisible();

  await page.getByTestId("project-files-toggle").click({ timeout: 3000 });
  await expect(page.getByTestId("project-files-panel")).toBeVisible();
});

test("狭い画面では、中身の列が画面いっぱいで、地の余白が残らない", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await openDashboard(page);
  await openLongFile(page);
  await page.getByTestId("project-files-close").click();

  /*
    **【2026-09-04 に覆した】** それまでは「札と同じ 672px」を確かめていた——
    `窓の幅で作りを分けない`（2026-08-28）から、中身の列も札と同じ寸法にする、
    という理屈だった。

    **利用者の指定で、読む面だけは並びの都合より読みやすさを優先する**ことにした
    （`スマホでファイルビュアを開くと画面が崩れる` 追加要望1・設計§12）。672px は
    狭い窓で画面からはみ出し、**横に払わないと読めない**。

    あわせて**地の余白も外す**（追加要望2・設計§13）。独立したタブで同じ HTML を
    開いたときと、横幅だけは同じにする。
  */
  const column = page.getByTestId("file-column");
  const 窓 = page.viewportSize()?.width ?? 0;
  expect(await 幅(column), "画面幅ぴったり").toBeCloseTo(窓, 0);

  // **中身が左右とも画面の端に届いている**（直す前は左 12px・右 24px の地が見えた）
  const 中身 = await column.evaluate((el) => {
    const e =
      el.querySelector("iframe") ??
      el.querySelector('[data-testid="file-body"]');
    const r = e?.getBoundingClientRect();
    return r ? { 左: Math.round(r.left), 右: Math.round(r.right) } : null;
  });
  expect(中身?.左, "左が画面の端に届いている").toBe(0);
  expect(中身?.右, "右が画面の端に届いている").toBe(窓);

  // **端まで伸ばした代償にしていない。** ページは横へ広がらない
  const overflows = await page.evaluate(() => {
    const de = document.documentElement;
    return de.scrollWidth > de.clientWidth;
  });
  expect(overflows, "狭い画面でもページは横へ広がらない").toBe(false);

  // 札（672px）はそのままなので、レールは流せる
  const rail = page.getByTestId("group-rail");
  const 流した = await rail.evaluate((el) => {
    el.scrollLeft = 9999;
    return el.scrollLeft;
  });
  expect(流した, "レールの中で実際に流せること").toBeGreaterThan(0);
});

test("セッションを横へ流すと、中身の列も一緒に流れる", async ({ page }) => {
  /*
    **計画フェーズ8 の本体。** 0.1.44 までは中身の列だけレールの外に固定してあり、
    セッションを横へ流しても**その場に残っていた**。列もセッションの札と同じ扱いに
    する、というのが今回の要望である。

    **手放したものがある。** 「流しても見えたままなので、どのセッションへでもパスを
    貼れる」という利点を**意図して捨てた**（利用者の判断）。**不具合ではない。**

    レールが実際に溢れる必要があるので、セッションを起こしてから測る。
  */
  await openDashboard(page);
  await spawnSession(page, PROJECT_DIR);
  const group = page.locator(
    `[data-testid="project-group"][data-project="${PROJECT_DIR}"]`,
  );
  await group.dblclick({ position: { x: 5, y: 5 } });
  await expect(page.getByTestId("group-view")).toBeVisible();

  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await フォルダを展開した状態にする(panel, "MyDocs");
  await panel.getByTestId("folder-entry").filter({ hasText: LONG }).click();
  const column = page.getByTestId("file-column");
  await expect(column).toBeVisible();

  // サイドバーを畳む——被さったままだと測る対象が隠れる
  await page.getByTestId("project-files-toggle").click();
  await expect(panel).toBeHidden();

  const rail = page.getByTestId("group-rail");
  const 流す前 = await 左端(column);

  /*
    **流せる量は決め打ちできない。** 列（既定 672）と札（672）が窓に対してどれだけ
    溢れるかは窓の幅で決まる（実測で 96px だった）。**大きい値を入れて、ブラウザが
    実際に止まった位置を読み直す。**
  */
  const 流した = await rail.evaluate((el) => {
    el.scrollLeft = 9999;
    return el.scrollLeft;
  });
  expect(
    流した,
    "レールが実際に溢れていること（溢れていないと何も言えない）",
  ).toBeGreaterThan(0);

  /*
   **レールの中に居れば、流した量だけ左へ動く。** 外に固定してあると
   **1ピクセルも動かない**——そこがこのテストの見張っているところ。
   */
  await expect
    .poll(async () => Math.round(流す前 - (await 左端(column))), {
      message: "中身の列が、セッションと一緒に流れること",
    })
    .toBe(流した);
});

test("セッションが0本でも、ファイルを開けば中身が出る", async ({ page }) => {
  /*
    **列をレールの中へ入れたことで生まれた穴を塞ぐ**（計画フェーズ8）。レールは
    以前「セッションが1本も無ければ描かない」作りだったので、そのままだと**0本の
    PJT でファイルを開いても何も出なくなる。**

    セッションを1本も起こさずに開く、というのがこの PJT のふつうの初期状態なので、
    塞ぎ損ねると**いちばん最初に触った人が壊れた画面を見る。**
  */
  await openDashboard(page);
  await openLongFile(page);

  await expect(page.getByTestId("group-rail")).toBeVisible();
  await expect(page.getByTestId("file-column")).toBeVisible();
  await expect(page.getByTestId("file-view")).toBeVisible();
  // セッションは1枚も無い。それでも中身は読める
  await expect(page.getByTestId("session-tile")).toHaveCount(0);
});

test("中身の列の上で横へ回すと、セッションのレールが動く", async ({ page }) => {
  // **列はレールの中にある**ので、ブラウザのスクロール連鎖（祖先を辿る）がそのまま
  // 届く。**手渡しは要らなくなり、消した**（`FileColumn` の `onWheelX`）。
  //
  // **レールはセッションが1本も無いと描かれない**ので、ここだけは起こしてから測る。
  // 横並び1区画は 42rem 固定なので、中身の列（既定 42rem）と並べば必ず溢れる
  await openDashboard(page);
  await spawnSession(page, PROJECT_DIR);
  const group = page.locator(
    `[data-testid="project-group"][data-project="${PROJECT_DIR}"]`,
  );
  await group.dblclick({ position: { x: 5, y: 5 } });
  await expect(page.getByTestId("group-view")).toBeVisible();

  await page.getByTestId("project-files-toggle").click();
  const panel = page.getByTestId("project-files-panel");
  await フォルダを展開した状態にする(panel, "MyDocs");
  await panel.getByTestId("folder-entry").filter({ hasText: LONG }).click();
  await expect(page.getByTestId("file-column")).toBeVisible();
  // フォルダを畳む——被さったままだと列の上を押せない
  await page.getByTestId("project-files-toggle").click();
  await expect(panel).toBeHidden();

  const rail = page.getByTestId("group-rail");
  const 前 = await rail.evaluate((el) => el.scrollLeft);

  await page.getByTestId("file-column").hover();
  await page.mouse.wheel(200, 0);

  await expect
    .poll(async () => rail.evaluate((el) => el.scrollLeft), {
      message: "横ホイールがレールへ届くこと",
    })
    .toBeGreaterThan(前);
});

test("エディタの上では、その中が横へ動く", async ({ page }) => {
  // 列の中に横スクロールを持つのはここだけ。**素通しにすると、読みたい行の続きが
  // 読めないままレールが流れる**（設計§8）
  //
  // **【2026-09-13・振る舞いを見る段を足した】** ここは長らく `overflowX` の指定を
  // 見るだけで、**名前が約束している振る舞いを1度も確かめていなかった**。
  // ホイールを回していないので、**外側が全子孫から奪う作りに変えても緑のまま通る**
  // ——「ここは守られている」と読んだ人が、守られていないものを守られていると
  // 思い込む形だった（`PJT画面の横スクロールをどこからでも効かせる`）。
  //
  // **材料も差し替えた。** `LONG` は縦に長いだけで**横には溢れない**ので、
  // あれでは `scrollLeft` が動く余地が無い。
  const panel = await 開いて選ぶ(page, WIDE);
  // フォルダを畳む——被さったままだと列の上を押せない
  await page.getByTestId("project-files-toggle").click();
  await expect(panel).toBeHidden();
  //
  // **【2026-09-13・横スクロールを持つ層が移った】** 生テキストの `<pre>` は
  // エディタ（`<textarea wrap="off">`）へ置き換わった。**折り返さずに横へ送るのは
  // こちらになった**ので、見る相手を移してある——**振る舞いを見る段と材料は
  // そのまま引き継いでいる。**
  await page.getByTestId("file-toggle-mode").click();

  const pre = page.getByTestId("file-editor");
  await expect(pre).toBeVisible();

  // **CSS の指定は前提として残す。** 振る舞いと別に見ておくと、落ちたときに
  // 「指定が消えた」と「動かなかった」を別の言い分にできる
  const 横へ動けるか = await pre.evaluate(
    (el) => getComputedStyle(el).overflowX,
  );
  expect(横へ動けるか, "エディタは自分で横へ動く").toMatch(/auto|scroll/);

  const 溢れ = await pre.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(溢れ, "エディタが横に溢れていること").toBeGreaterThan(0);

  const 前 = await pre.evaluate((el) => el.scrollLeft);
  await pre.hover();
  await page.mouse.wheel(200, 0);

  /*
    **内側が先に消費する**のが既定の振る舞いで、ここは手を入れていない。
    **外側が奪わないこと**は向きが逆の主張なので、`rail-pan.spec.ts` の
    `生テキストの上では、レールは動かない` が別に持っている。**片方だけでは
    いまの穴を塞げない。**
  */
  await expect
    .poll(async () => pre.evaluate((el) => el.scrollLeft), {
      message: "エディタの中が、自分で横へ動くこと",
    })
    .toBeGreaterThan(前);
});

/* ============================================================================
   エディタ（`ファイルビュアにエディタ機能を追加` テスト計画 11-1）

   **ここでしか確かめられないもの**を3つ置く。単体（jsdom）は配置も組版も持たない
   ので、**重ね方が崩れていないこと**は原理的に測れない。そして**保存が実ファイルまで
   届いていること**は、応答を作り物にしている単体では何も言っていない。
   ========================================================================== */

/** 打って保存する材料。**他のテストが読む材料を書き換えない**ため、専用に分ける。 */
const EDITABLE = "編集する.md";

test.beforeAll(() => {
  fs.writeFileSync(
    path.join(PROJECT_DIR, "MyDocs", EDITABLE),
    "# 編集する\n\nもとの行\n",
    "utf8",
  );
});

/**
 * 端から端まで1本（テスト計画 11-1）。
 *
 * **画面 → REST → セッションホスト → 実ファイル**が繋がっていることは、ここでしか
 * 言えない。単体は書く口の応答を作り物にしているので、**ディスクが変わったかどうかに
 * ついては何も主張していない**。
 */
test("打って保存すると、実ファイルが変わり、読み直しても残る", async ({
  page,
}) => {
  const 実物 = path.join(PROJECT_DIR, "MyDocs", EDITABLE);
  await 開いて選ぶ(page, EDITABLE);

  // `md` の既定はビュアー（要件⑦）なので、まず編集へ移す
  await page.getByTestId("file-toggle-mode").click();
  const 欄 = page.getByTestId("file-editor");
  await expect(欄).toBeVisible();

  await 欄.click();
  await page.keyboard.press("End");
  await 欄.pressSequentially("と、足した行");

  // **打っただけでは保存されていない。** 保存が押せる状態になることまで見る。
  //
  // **`file-unsaved` ではない。** あちらは「**前に開いたときの書きかけを復元した**」
  // ときの印で、打った直後には出ない（`FileView` の `戻した`）。いま見たいのは
  // 「ディスクと違う中身を抱えている」ことなので、**それを表しているのは
  // `保存できる` の述語＝保存ボタンの活性**である（設計§6-7）。
  await expect(page.getByTestId("file-save")).toBeEnabled();
  expect(
    fs.readFileSync(実物, "utf8"),
    "押す前はディスクが変わっていないこと",
  ).not.toContain("足した行");

  await page.keyboard.press("Control+s");

  // **押せなくなるのを待ってから**ディスクを見る。待たないと、書き終える前に読む
  await expect(page.getByTestId("file-save")).toBeDisabled();
  expect(
    fs.readFileSync(実物, "utf8"),
    "実ファイルへ届いていること",
  ).toContain("足した行");

  // **読み直しても残る。** 画面の中だけで完結していないことを、ここで否定する。
  //
  // **辿り直さない。** 開いていたタブは `localStorage` から戻る（`lib/filesPlace.ts`）ので、
  // 読み直した先では**既にこのファイルが開いている**。フォルダの一覧は出ていないため、
  // ここで `開いて選ぶ` を呼ぶと、**出てくるはずのない入口を待ち続けて時間切れになる**。
  await page.reload();
  await expect(page.getByTestId("project-files-panel")).toBeVisible();
  await page.getByTestId("file-toggle-mode").click();
  await expect(page.getByTestId("file-editor")).toHaveValue(/足した行/);
});

/**
 * 重ね方が実ブラウザで崩れないこと（設計§6-1・§6-2）。
 *
 * # なぜ E2E でしか捕まらないのか
 *
 * 打つ層（透明な `<textarea>`）と見せる層（色付きの `<pre>`）は**別の要素**なので、
 * 組版が1つでも食い違うと**カーソルが文字からずれる**。jsdom は `getComputedStyle` を
 * 返しはするが**配置を持たない**ので、ずれを測れない。
 *
 * **器から取る**（`--file-raw-size`）形にしてあるのは、片方だけ直される余地を消すため
 * （`FileView.matrix.test.tsx` の「器から取る印」と対）。
 */
test("打つ層と見せる層の組版が、実ブラウザで1つも食い違わない", async ({
  page,
}) => {
  await 開いて選ぶ(page, EDITABLE);
  await page.getByTestId("file-toggle-mode").click();
  await expect(page.getByTestId("file-editor")).toBeVisible();

  const 組版 = (el: Element) => {
    const s = getComputedStyle(el);
    return {
      fontFamily: s.fontFamily,
      fontSize: s.fontSize,
      lineHeight: s.lineHeight,
      letterSpacing: s.letterSpacing,
      tabSize: s.tabSize,
      whiteSpace: s.whiteSpace,
      paddingTop: s.paddingTop,
      paddingLeft: s.paddingLeft,
    };
  };

  const 打つ層 = await page.getByTestId("file-editor").evaluate(組版);
  const 見せる層 = await page.locator(".file-editor-paint").evaluate(組版);
  expect(見せる層, "組版が1つでも違うとカーソルが文字からずれる").toEqual(
    打つ層,
  );

  // **左上が同じ点から始まっていること。** 組版が同じでも、原点がずれれば意味が無い
  const 位置 = (el: Element) => {
    const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top) };
  };
  expect(
    await page.locator(".file-editor-paint").evaluate(位置),
    "2層の原点が揃っていること",
  ).toEqual(await page.getByTestId("file-editor").evaluate(位置));
});

/**
 * `text` をエディタのまま探せること（設計§5-4）。
 *
 * **撤回された判断へ戻らないための担保**である。かつて「エディタでは探すを出さない」と
 * 決めかけたが、`text` は**表に無い拡張子すべての落ちどころ**でビュアーを持たないため、
 * それを当てると**いちばん探したい相手から探す機能が消える**。
 */
test("拡張子が表に無いファイルを、エディタのまま探せる", async ({ page }) => {
  await 開いて選ぶ(page, SCRIPTY);
  // 表に無い拡張子なので、既定でエディタ（要件④）
  await expect(page.getByTestId("file-editor")).toBeVisible();

  await page.getByTestId("file-find-open").click();
  await page.getByTestId("file-find-input").fill("実行されてしまった");

  // **件数が出ること。** 0件のままなら、探す側が打つ層を見ていない
  await expect(page.getByTestId("file-find-count")).toContainText(/[1-9]/);
});
