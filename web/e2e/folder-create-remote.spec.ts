import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  archiveAll,
  openDashboard,
  openSession,
  spawnSession,
  WORK_DIR,
} from "./helpers";

/**
 * サーバ越しの「作る・名前を変える」（TP5-7）。
 *
 * # ここでしか確かめられないこと
 *
 * **A2S（`ServerToAgent::CreateEntry` / `RenameEntry`）の問いと答えが、実物の
 * セッションホストまで往復すること。** ローカルモードは `hostfs` を同じプロセスから
 * 直接呼ぶので、`RemoteSessionHost` → `/agent/ws` → PC 側の `answer_ask` という
 * 経路を1バイトも通らない。片方の実装だけ直してもう片方が古い、という壊れ方は
 * この構成でしか写らない。
 *
 * サーバとセッションホストは同じ PC のホストで動く（`scripts/e2e-remote`）ので、
 * 出来た実体は `fs` で直接見てよい。
 */

test.afterEach(async ({ page }) => {
  await archiveAll(page);
});

test.describe("サイドバーから作る・名前を変える（サーバ越し）", () => {
  let projectDir = "";

  test.beforeAll(() => {
    projectDir = fs.mkdtempSync(path.join(WORK_DIR, "adash-e2e-remote-create-"));
    fs.mkdirSync(path.join(projectDir, "MyDocs"), { recursive: true });
    fs.writeFileSync(path.join(projectDir, "MyDocs", "計画.md"), "# 計画\n", "utf8");
  });

  test.afterAll(() => {
    if (projectDir) fs.rmSync(projectDir, { recursive: true, force: true });
  });

  test("サーバ越しでも、フォルダを作って名前を変えられる", async ({ page }) => {
    await openDashboard(page);
    const tile = await spawnSession(page, projectDir);
    await openSession(page, tile);

    const toggle = page.getByTestId("project-files-toggle");
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const panel = page.getByTestId("project-files-panel");
    await expect(panel.getByTestId("folder-browser")).toHaveAttribute("data-path", projectDir);

    const mydocs = path.join(projectDir, "MyDocs");
    const 行 = panel.locator(`[data-testid="folder-entry"][data-path="${mydocs}"]`);
    await expect(行).toBeVisible();
    // メニューを掛けてあるのは `li` のほう（`TreeMenu` が木全体に1つ掛けている）
    const 器 = 行.locator("xpath=ancestor::li[1]");

    // **作る**：A2S の `CreateEntry` が往復する
    await 器.click({ button: "right", position: { x: 5, y: 5 } });
    await expect(page.getByTestId("folder-menu")).toBeVisible();
    await page.getByTestId("folder-menu-new-dir").click();
    const 入力 = page.getByTestId("folder-name-input");
    await expect(入力).toBeVisible();
    await 入力.fill("サーバ越し");
    await 入力.press("Enter");

    const 作った = path.join(mydocs, "サーバ越し");
    await expect(
      panel.locator(`[data-testid="folder-entry"][data-path="${作った}"]`),
    ).toBeVisible();
    expect(fs.statSync(作った).isDirectory(), "実体もフォルダであること").toBe(true);

    // **名前を変える**：A2S の `RenameEntry` が往復する
    const 作った行の器 = panel
      .locator(`[data-testid="folder-entry"][data-path="${作った}"]`)
      .locator("xpath=ancestor::li[1]");
    await 作った行の器.click({ button: "right", position: { x: 5, y: 5 } });
    await expect(page.getByTestId("folder-menu")).toBeVisible();
    await page.getByTestId("folder-menu-rename").click();
    const 改名の入力 = page.getByTestId("folder-name-input");
    await expect(改名の入力).toBeVisible();
    await 改名の入力.fill("改名した");
    await 改名の入力.press("Enter");

    const 後 = path.join(mydocs, "改名した");
    await expect(
      panel.locator(`[data-testid="folder-entry"][data-path="${後}"]`),
    ).toBeVisible();
    await expect(
      panel.locator(`[data-testid="folder-entry"][data-path="${作った}"]`),
    ).toHaveCount(0);
    expect(fs.existsSync(後), "実体も改名されていること").toBe(true);
    expect(fs.existsSync(作った), "元の名前は残らないこと").toBe(false);
  });
});
