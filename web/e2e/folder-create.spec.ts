import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import {
  addProject,
  archiveAll,
  holdTouch,
  openDashboard,
  WORK_DIR,
  フォルダを展開した状態にする,
} from "./helpers";

/**
 * サイドバーの行メニューから、フォルダ・ファイルを作り、名前を変える
 * （イシュー「フォルダとファイルを追加できるようにしてほしい」設計§8）。
 *
 * # ここでしか確かめられないこと
 *
 * **「作った後に、10秒の引き直しを待たずに行が出るか」。** 画面の試験（vitest）は
 * 引き直しを呼んだかまでは見られても、本物の一覧の取り直しと描き直しが繋がって
 * いるかは分からない。`expect` の既定タイムアウトは5秒で、`useFolderTree` の
 * 定期の引き直し（10秒）より短い——**既定の待ちで行が出たら、定期の引き直しでは
 * なく、成功時の引き直しが効いている**。
 *
 * **本物のファイルが出来たか。** 画面の行だけを見ていると、一覧の控えを書き換えて
 * 実体が無いのに行だけ出る形を見逃す。実体は `fs` で直接見る。
 *
 * 右クリックは本物のマウスで送る（jsdom はポインタを持たない）。長押しは
 * `hasTouch: true` の実ブラウザでだけ測れる（`folder-menu.spec.ts` と同じ）。
 */

const ROOT = path.join(WORK_DIR, "adash-e2e-folder-create");
const MYDOCS = path.join(ROOT, "MyDocs");
const 置き場 = path.join(ROOT, "置き場");

/** `radix-ui` の長押しは 700ms。**余裕を持って超えさせる**（境目を測るテストではない） */
const 長押し = 1000;

test.beforeAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(MYDOCS, { recursive: true });
  fs.mkdirSync(置き場, { recursive: true });
  fs.writeFileSync(path.join(ROOT, "README.md"), "# 題材\n", "utf8");
  /*
    **一覧の読み終わりを見分けるための種。** `フォルダを展開した状態にする` は
    `aria-expanded` が `true` になったことしか待たない——中身の取得はその後ろで
    走るので、**読み終わる前に行を数えると少なく数える**（TP5-4 の前後比較が
    実際にこれで揺れた）。種が1行見えたら読み終えたとみなす。
  */
  fs.writeFileSync(path.join(MYDOCS, "種.md"), "# 種\n", "utf8");
});

test.afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test.afterEach(async ({ page }) => {
  await page.evaluate(() => {
    globalThis.localStorage?.removeItem("agentdashboard.project-files-open");
    globalThis.localStorage?.removeItem("agentdashboard.project-files-width");
    globalThis.localStorage?.removeItem("agentdashboard.project-files-place");
  });
  await page.reload();
  await archiveAll(page);
});

function 行(panel: Locator, p: string): Locator {
  return panel.locator(`[data-testid="folder-entry"][data-path="${p}"]`);
}

/** メニューを掛けてあるのは `li` のほう（`TreeMenu` が木全体に1つ掛けている） */
function 行の器(panel: Locator, p: string): Locator {
  return 行(panel, p).locator("xpath=ancestor::li[1]");
}

async function サイドバーを開く(page: Page): Promise<Locator> {
  await openDashboard(page);
  const group = await addProject(page, ROOT);
  await group.dblclick({ position: { x: 5, y: 5 } });
  await expect(page.getByTestId("group-view")).toBeVisible();
  const toggle = page.getByTestId("project-files-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const panel = page.getByTestId("project-files-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("folder-browser")).toHaveAttribute("data-path", ROOT);
  await expect(行(panel, MYDOCS)).toBeVisible();
  return panel;
}

/** 行のメニューを右クリックで開く。**開く前に閉じていることを確かめる** */
async function 行のメニューを開く(page: Page, 器: Locator) {
  await expect(page.getByTestId("folder-menu")).toHaveCount(0);
  await 器.click({ button: "right", position: { x: 5, y: 5 } });
  await expect(page.getByTestId("folder-menu")).toBeVisible();
}

/** 位置が落ち着くまで待ってから、その真ん中を返す（`folder-menu.spec.ts` と同じ作法） */
async function 止まった真ん中(
  page: Page,
  target: Locator,
): Promise<{ x: number; y: number }> {
  let 前 = await target.boundingBox();
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(50);
    const 今 = await target.boundingBox();
    if (
      前 &&
      今 &&
      前.x === 今.x &&
      前.y === 今.y &&
      前.width === 今.width &&
      前.height === 今.height
    ) {
      return { x: 今.x + 今.width / 2, y: 今.y + 今.height / 2 };
    }
    前 = 今;
  }
  throw new Error("位置が落ち着きません");
}

test("パンくずと一覧の間は詰まっていて、名前の入力は枠で分かる", async ({ page }) => {
  /*
    **利用者の指摘（2026-12-03「ここ余白広すぎ」）。** パンくずの行が開くボタンの高さで
    34px あり、一覧との間も 8px 空いていたので、**一覧の1行ぶんの黒い帯**に見えていた。
    行を 30px（ボタンを 24px に）し、間を 4px にした。空の入力は地の色だけだと
    ただの帯に見えるので、**枠**を持たせた。
  */
  const panel = await サイドバーを開く(page);
  const パンくずの行 = panel.getByTestId("folder-crumbs-row");
  const パンくず = panel.getByTestId("folder-crumbs");
  const 一覧 = panel.locator('[data-testid="folder-children"]').first();
  await expect(一覧).toBeVisible();

  const 行箱 = await パンくずの行.boundingBox();
  const パンくず箱 = await パンくず.boundingBox();
  const 一覧箱 = await 一覧.boundingBox();
  expect(行箱, "パンくずの行が見えていること").not.toBeNull();
  expect(パンくず箱, "パンくずが見えていること").not.toBeNull();
  expect(一覧箱, "一覧が見えていること").not.toBeNull();
  expect(行箱!.height, "パンくずの行は 30px まで").toBeLessThanOrEqual(30);
  const 下 = パンくず箱!.y + パンくず箱!.height;
  expect(一覧箱!.y - 下, "パンくずの下から一覧の先頭まで").toBeLessThanOrEqual(12);

  await 行のメニューを開く(page, 行の器(panel, MYDOCS));
  await page.getByTestId("folder-menu-new-dir").click();
  const 入力 = page.getByTestId("folder-name-input");
  await expect(入力).toBeVisible();
  const 枠 = await 入力.evaluate((el) => getComputedStyle(el).borderTopWidth);
  expect(枠, "空でも入力欄と分かる枠").toBe("1px");
  await 入力.press("Escape");
});

test.describe("右クリックのメニューから作る・名前を変える", () => {
  test("行メニューから新しいフォルダを作ると、10秒待たずに行が出る（TP5-1）", async ({ page }) => {
    const panel = await サイドバーを開く(page);
    await 行のメニューを開く(page, 行の器(panel, MYDOCS));

    await page.getByTestId("folder-menu-new-dir").click();
    const 入力 = page.getByTestId("folder-name-input");
    await expect(入力).toBeVisible();
    await 入力.fill("新しい");
    await 入力.press("Enter");

    // **既定の5秒で出ること。** 10秒の定期の引き直しを待っていたら間に合わない
    const 作った = path.join(MYDOCS, "新しい");
    await expect(行(panel, 作った)).toBeVisible();
    expect(fs.statSync(作った).isDirectory(), "実体もフォルダであること").toBe(true);
  });

  test("同じ手順でファイルを作ると、0バイトで出来る（TP5-2a）", async ({ page }) => {
    const panel = await サイドバーを開く(page);
    await 行のメニューを開く(page, 行の器(panel, 置き場));

    await page.getByTestId("folder-menu-new-file").click();
    const 入力 = page.getByTestId("folder-name-input");
    await expect(入力).toBeVisible();
    await 入力.fill("空.txt");
    await 入力.press("Enter");

    const 作った = path.join(置き場, "空.txt");
    await expect(行(panel, 作った)).toBeVisible();
    expect(fs.statSync(作った).size, "中身の編集は作らないので0バイト").toBe(0);
  });

  test("ファイルの名前を変えると、行の名前が変わる（TP5-2b）", async ({ page }) => {
    const 元 = path.join(置き場, "元.txt");
    const 後 = path.join(置き場, "変えた.txt");
    fs.writeFileSync(元, "中身\n", "utf8");

    const panel = await サイドバーを開く(page);
    await フォルダを展開した状態にする(panel, "置き場", 置き場);
    await 行のメニューを開く(page, 行の器(panel, 元));

    await page.getByTestId("folder-menu-rename").click();
    const 入力 = page.getByTestId("folder-name-input");
    await expect(入力).toBeVisible();
    // **元の名前が入っている**（打ち直させない）
    await expect(入力).toHaveValue("元.txt");
    await 入力.fill("変えた.txt");
    await 入力.press("Enter");

    await expect(行(panel, 後)).toBeVisible();
    await expect(行(panel, 元)).toHaveCount(0);
    expect(fs.existsSync(後), "実体も改名されていること").toBe(true);
    expect(fs.existsSync(元), "元の名前は残らないこと").toBe(false);
  });

  test("同じ名前で作ろうとすると、その場に断りが出て入力が残る（TP5-3）", async ({ page }) => {
    fs.mkdirSync(path.join(置き場, "重なり"), { recursive: true });

    const panel = await サイドバーを開く(page);
    await 行のメニューを開く(page, 行の器(panel, 置き場));

    await page.getByTestId("folder-menu-new-dir").click();
    const 入力 = page.getByTestId("folder-name-input");
    await expect(入力).toBeVisible();
    await 入力.fill("重なり");
    await 入力.press("Enter");

    /*
      **断りの文面には依存しない。** 文はサーバ由来（`HostFsError` は本文をそのまま
      出す）で、規則や言い回しが変われば変わる。見るのは「その場に断りが出て、
      入力が残る」＝やり直せることまで。
    */
    await expect(page.getByTestId("folder-name-error")).toBeVisible();
    await expect(入力).toBeVisible();
    // 元のフォルダは壊れていない
    expect(fs.statSync(path.join(置き場, "重なり")).isDirectory()).toBe(true);

    await 入力.press("Escape");
    await expect(入力).toHaveCount(0);
  });

  test("空のフォルダの知らせの行から作ると、そのフォルダの中にできる（利用者の指摘 2026-12-02）", async ({
    page,
  }) => {
    /*
      **「最後の行」では届かない形を作る。** 根の直下にファイルを置き、一覧の
      末尾がそのファイル（根の子）になるようにする——このとき「最後の行の親」で
      辿ると根に落ちる。押すのは空のフォルダの「空のフォルダ」の行（文字の
      無い右側）で、利用者が実際に押した所に近づける。
    */
    const 空 = path.join(ROOT, "空の入れ物");
    fs.mkdirSync(空);
    fs.writeFileSync(path.join(ROOT, "zz-末尾.txt"), "", "utf8");

    const panel = await サイドバーを開く(page);
    await フォルダを展開した状態にする(panel, "空の入れ物", 空);
    const 知らせ = panel.locator(
      `[data-testid="folder-branch-empty"][data-path="${空}"]`,
    );
    await expect(知らせ).toBeVisible();

    // **位置が落ち着いてから押す**（読み込みや折り返しで行は動く。動いている最中に
    // 押すと、押した先が空白になってメニューが出ない。同ファイルの `止まった真ん中`
    // と同じ作法で、矩形が変わらなくなるまで待つ）
    await 知らせ.scrollIntoViewIfNeeded();
    let 矩形 = await 知らせ.boundingBox();
    for (let i = 0; i < 60 && 矩形 !== null; i++) {
      await page.waitForTimeout(50);
      const 次 = await 知らせ.boundingBox();
      if (
        次 !== null &&
        次.x === 矩形.x &&
        次.y === 矩形.y &&
        次.width === 矩形.width &&
        次.height === 矩形.height
      ) {
        break;
      }
      矩形 = 次;
    }
    if (矩形 === null) throw new Error("知らせの行の位置が取れません");
    await page.mouse.click(矩形.x + 矩形.width - 8, 矩形.y + 矩形.height / 2, {
      button: "right",
    });
    await expect(page.getByTestId("folder-menu")).toBeVisible();
    await page.getByTestId("folder-menu-new-file").click();

    const 入力 = page.getByTestId("folder-name-input");
    await expect(入力).toBeVisible();
    await 入力.fill("中身.md");
    await 入力.press("Enter");

    const 作った = path.join(空, "中身.md");
    await expect(行(panel, 作った)).toBeVisible();
    expect(fs.existsSync(作った), "空のフォルダの実体の中にできること").toBe(true);
    expect(fs.existsSync(path.join(ROOT, "中身.md")), "根には作らないこと").toBe(false);
  });

  test("空のまま Enter すると何も作られない（TP5-4）", async ({ page }) => {
    const panel = await サイドバーを開く(page);
    await フォルダを展開した状態にする(panel, "MyDocs", MYDOCS);
    // **中身の取得が終わるまで待つ**（展開の印は取得の完了ではない）
    await expect(行(panel, path.join(MYDOCS, "種.md"))).toBeVisible();
    const 前 = await panel.getByTestId("folder-entry").count();

    await 行のメニューを開く(page, 行の器(panel, MYDOCS));
    await page.getByTestId("folder-menu-new-dir").click();
    const 入力 = page.getByTestId("folder-name-input");
    await expect(入力).toBeVisible();
    await 入力.press("Enter");

    await expect(入力).toHaveCount(0);
    expect(await panel.getByTestId("folder-entry").count(), "行は増えない").toBe(前);
    expect(fs.readdirSync(MYDOCS).every((n) => n !== ""), "空の名前の実体は無い").toBe(true);
  });

  test("起点より上のフォルダでは、作る・名前を変えるの項目が出ない（TP5-5）", async ({ page }) => {
    const panel = await サイドバーを開く(page);
    /*
      **一覧が落ち着いてから押す。** 読み込み・折り返しでパンくずの位置は動く。
      動いている最中に押すと、**押した先が「…」でなく空白**になり、メニューが
      出ないまま5秒待つ（実際に1回落ちた）。種の行は MyDocs を開いたときだけ
      現れるので、先に開いて「読み終えた」印にする。
    */
    await フォルダを展開した状態にする(panel, "MyDocs", MYDOCS);
    await expect(行(panel, path.join(MYDOCS, "種.md"))).toBeVisible();
    // 「…」は押せない部品（`pointer-events-none`）なので、**本物のマウスで右クリック**
    const 点 = panel.getByTestId("folder-crumb").first();
    await expect(点).toHaveAttribute("title", `起点より上：${path.dirname(ROOT)}`);
    const 真ん中 = await 止まった真ん中(page, 点);
    await page.mouse.click(真ん中.x, 真ん中.y, { button: "right" });

    await expect(page.getByTestId("folder-menu")).toBeVisible();
    // **根の外なので、作る・名前を変えるは1本も出ない**（サーバの `writable` が偽）
    await expect(page.getByTestId("folder-menu-new-dir")).toHaveCount(0);
    await expect(page.getByTestId("folder-menu-new-file")).toHaveCount(0);
    await expect(page.getByTestId("folder-menu-rename")).toHaveCount(0);
    // コピーは使える（メニュー自体は出ている）
    await expect(page.getByTestId("folder-menu-copy-abs")).toBeVisible();
  });
});

test.describe("指で触る画面", () => {
  test.use({ hasTouch: true });

  test("狭い幅で長押ししても、メニューからフォルダを作れる（TP5-6）", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const panel = await サイドバーを開く(page);
    const 器 = 行の器(panel, MYDOCS);

    await expect(page.getByTestId("folder-menu")).toHaveCount(0);
    await holdTouch(page, 器, { holdMs: 長押し });
    await expect(page.getByTestId("folder-menu")).toBeVisible();

    await page.getByTestId("folder-menu-new-dir").click();
    const 入力 = page.getByTestId("folder-name-input");
    await expect(入力).toBeVisible();
    await 入力.fill("タッチ");
    await 入力.press("Enter");

    const 作った = path.join(MYDOCS, "タッチ");
    await expect(行(panel, 作った)).toBeVisible();
    expect(fs.statSync(作った).isDirectory()).toBe(true);
  });
});

/**
 * TP5-8（古い PC では一覧の行が押せない）は**E2E では踏まない**。
 *
 * 本物の旧版セッションホスト（`supports_fs_edit` を名乗らないバイナリ）が手元に
 * 無いため（計画.md【保留】2）。代替は単体・サーバの試験で、次の3本が名指しで
 * 守っている：
 *
 * - `server-core/src/hosts.rs` の「名乗らない PC の一覧は偽」・「名乗らない PC は全行偽」
 * - `server-core/tests/tenancy.rs` の「作る口を名乗らない PC は四〇九で断られる」
 *
 * フェーズ7の実行時点の試験名は `実行レポート.md` に写してある。
 */
