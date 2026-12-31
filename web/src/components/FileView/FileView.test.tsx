/**
 * ファイル1つの見せ方（設計§15。テスト計画 フェーズ4「ファイルの見せ方」）。
 *
 * ここで守っているのは2つ。**貼れる値が正しく取れること**と、**整形が嘘をつかないこと**。
 * とくに生の HTML は、通してしまっても画面は普通に見えるので、目視では気づけない。
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps } from "react";
import { webcrypto } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { FileView } from "@/components/FileView/FileView";
import { putEdit, readEdit, WRITE_DEBOUNCE_MS } from "@/lib/fileEdits";
import { MarkdownSource } from "@/lib/fileMarkdown";
import { previewUrl, rawUrl } from "@/lib/hostfs";
import { useSettingsStore } from "@/stores/settings";
import { fileViewFixture, settingsFixture } from "@/test/fixtures";
import type { FileViewSettings } from "@/stores/settings";

const ROOT = "/home/me/dev/app";

type FileViewProps = ComponentProps<typeof FileView>;
type 埋める =
  | "tabs"
  | "onSelectTab"
  | "onCloseTab"
  | "onReorderTab"
  | "onReorderTabCommit";
type ViewerProps = Omit<FileViewProps, 埋める> &
  Partial<Pick<FileViewProps, 埋める>>;

/**
 * タブの受け口を既定で埋める包み。
 *
 * ここの検査のほとんどは**1枚だけ開いている状態**を見ているので、`tabs` は既定で
 * そのパス1枚にする。**タブそのものの振る舞いは `FileTabs.test.tsx` と、この下の
 * 「タブ帯」で見る。**
 */
function Viewer({
  tabs,
  onSelectTab,
  onCloseTab,
  onReorderTab,
  onReorderTabCommit,
  ...rest
}: ViewerProps) {
  // **導線（`FileLimitHint`）が `Link` を持つ**ので、本物の画面と同じく router の中で描く
  return (
    <MemoryRouter>
      <FileView
        {...rest}
        tabs={tabs ?? [rest.path]}
        onSelectTab={onSelectTab ?? (() => {})}
        onCloseTab={onCloseTab ?? (() => {})}
        onReorderTab={onReorderTab ?? (() => {})}
        onReorderTabCommit={onReorderTabCommit ?? (() => {})}
      />
    </MemoryRouter>
  );
}

/** `/api/hosts/{host}/file` の応答。 */
function content(text: string, truncated = false) {
  return {
    path: `${ROOT}/計画.md`,
    text,
    truncated,
    bytes: text.length,
  };
}

let written: string[] = [];
/** `createObjectURL` で作ったもの／捨てたもの（下の「画像と HTML」で数える）。 */
const made: { url: string; size: number }[] = [];
const revoked: string[] = [];

/**
 * 読み取りの応答を差し替える。
 *
 * **中身を返すときは、既定で「書ける」ことにする**（`ファイルビュアにエディタ機能を
 * 追加` 設計§8）。**製品側は `writable` が付いていなければ「書けない」に倒れる**——
 * 書けない相手に打てる姿を見せるより害が小さいからで、その向きは正しい。
 * **ここで緩めるのは試験の材料だけ**である。ほとんどの試験は「書ける場所のファイルを
 * 編集する」話なので、1本ずつ書くと本題が埋まる。
 *
 * **「書けない」を確かめる試験は、自分で `writable: false` を渡す。**
 */
function serve(body: unknown, status = 200) {
  const 中身 =
    typeof body === "object" && body !== null && "text" in body && !("writable" in body)
      ? { ...body, writable: true }
      : body;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(中身), { status })),
  );
}

beforeEach(() => {
  written = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: vi.fn(async (text: string) => {
        written.push(text);
      }),
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function show(path = `${ROOT}/計画.md`) {
  render(<Viewer host="local" root={ROOT} path={path} />);
}

beforeAll(() => import("./MarkdownBlockEditor"), 60_000);

describe("ファイルの見せ方", () => {
  it("タブに名前が出て、絶対パスは吹き出しに残る", async () => {
    /*
      **相対パスの chip をタブ帯が置き換えた**（`サイドバーで開いたファイルを、タブで
      並べて切り替える` 要件）。役目が同じ（いま何を見ているか）なので置き換えられる。

      **`data-tip` は引き継ぐ。** `ファイル設計§15`「基準の分からない相対パスは貼られた
      側で解釈できない」は**消えていない要求**で、要件26・細かい修正 設計§8-6 が
      「画面の面積を使わずに満たす」形へ移しただけである——ここを落とすと要求ごと落ちる。
    */
    serve(content("# 計画"));
    show(`${ROOT}/MyDocs/計画.md`);

    const タブ = await screen.findByTestId("file-tab");
    expect(タブ).toHaveTextContent("計画.md");
    expect(screen.queryByTestId("file-relative-path")).toBeNull();
    expect(screen.queryByTestId("file-relative-base")).toBeNull();
    expect(タブ).toHaveAttribute("data-tip", `${ROOT}/MyDocs/計画.md`);
  });

  it("「パスをコピー」は無くなり、写す道はサイドバーだけになった", async () => {
    /*
      要件24。**コピーの逃げ道（写せない環境で値を選ばせる道）も一緒に消える**が、
      サイドバー側（`folder-copy-fallback`）は残っているので、**写せない環境で
      詰まる形にはならない**。右クリックの「絶対パスをコピー」も同じ道を通る。
    */
    serve(content("# 計画"));
    show(`${ROOT}/MyDocs/計画.md`);

    await screen.findByTestId("file-tab");
    expect(screen.queryByTestId("file-copy")).toBeNull();
    expect(screen.queryByTestId("file-copied")).toBeNull();
    expect(screen.queryByTestId("file-copy-fallback")).toBeNull();
    expect(written).toEqual([]);
  });

  it("Markdown が整形され、チェックボックスの入り／未入りが読める", async () => {
    serve(content("# 計画\n\n- [x] 済んだこと\n- [ ] まだのこと\n"));
    show();

    // ブロック編集面は非同期で用意される。中身（チェックボックス）を探す前に
    // 編集面そのものが用意できるのを待つ（他のテストと同じ形）
    await screen.findByTestId("file-markdown-editor", {}, { timeout: 60_000 });
    const boxes = await screen.findAllByRole("checkbox");
    // 進捗そのものなので、入り／未入りが**別々に読める**ことまで見る
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toBeChecked();
    expect(boxes[1]).not.toBeChecked();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("計画");
  });

  it("生のHTMLは実行せず、原文として保持する", async () => {
    serve(content('# 見出し\n\n<img src="x" onerror="alert(1)">\n\n<script>alert(2)</script>\n\n```html\n<div>コードブロックの中</div>\n```\n'));
    const { container } = render(<Viewer host="local" root={ROOT} path={`${ROOT}/計画.md`} />);
    await waitFor(() => {
      expect(screen.queryByRole("alert")?.textContent).toBeUndefined();
      expect(screen.getByTestId("file-markdown-editor")).toBeInTheDocument();
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
    expect(Array.from(container.querySelectorAll(".md-source-text"), (node) => node.textContent).join("\n")).toContain("onerror");
    await waitFor(() => expect(container.querySelector(".cm-content")).toHaveTextContent("<div>コードブロックの中</div>"));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("見出し");
  });

  it("素の改行が、改行として出る", async () => {
    // **履歴と同じ配列を使っている**ことの現れ（`構造化ビューでメッセージの改行が
    // 反映されない` 設計§5）。同じ字を貼れば同じ見え方になる
    serve(content("あいう\nかきく\n"));
    const { container } = render(
      <Viewer host="local" root={ROOT} path={`${ROOT}/計画.md`} />,
    );
    await screen.findByTestId("file-markdown");

    await waitFor(() => expect(container.querySelectorAll("br")).toHaveLength(1));
  });

  it("`<br/>` も改行として出る（`skipHtml` があっても消えない）", async () => {
    // **`skipHtml` は rehype が走った「あと」に効く。** 先に `br` 要素へ変わったものは
    // 残り、残りの生 HTML はいままでどおり落ちる。このリポジトリのドキュメントは
    // 節の区切りに `<br/>` を2行置く作法なので、**意図した行間がここで戻る**
    serve(content("# 見出し\n\n---\n<br/>\n<br/>\n\n本文\n"));
    const { container } = render(
      <Viewer host="local" root={ROOT} path={`${ROOT}/計画.md`} />,
    );
    await screen.findByTestId("file-markdown");

    await waitFor(() => expect(container.querySelectorAll("br")).toHaveLength(2));
    // 字面としては出ない（`skipHtml` は効いたまま）
    expect(screen.getByTestId("file-markdown").textContent).not.toContain(
      "<br",
    );
  });

  it("囲みコードの中の改行は、二重にならない", async () => {
    serve(content("```\n1行目\n2行目\n```\n"));
    const { container } = render(
      <Viewer host="local" root={ROOT} path={`${ROOT}/計画.md`} />,
    );
    await waitFor(() => {
      expect(screen.queryByRole("alert")?.textContent).toBeUndefined();
      expect(screen.getByTestId("file-markdown-editor")).toBeInTheDocument();
    });
    expect(container.querySelectorAll(".milkdown-code-block br")).toHaveLength(0);
    await waitFor(() => expect(Array.from(container.querySelectorAll(".cm-content .cm-line"), (line) => line.textContent)).toEqual(["1行目", "2行目"]));
  });

  it("エディタへ切り替えられる", async () => {
    serve(content("# 計画\n\n本文\n"));
    show();

    await screen.findByTestId("file-markdown");
    await userEvent.click(screen.getByTestId("file-toggle-mode"));

    // 整形が嘘をついたときに確かめる先が要る（設計§15）。
    // **いまはその面が編集もできる**（`ファイルビュアにエディタ機能を追加` 設計§5）
    expect(screen.getByTestId("file-editor")).toHaveValue("# 計画\n\n本文\n");
    expect(screen.getByTestId("file-markdown")).not.toBeVisible();

    await userEvent.click(screen.getByTestId("file-toggle-mode"));
    expect(await screen.findByTestId("file-markdown")).toBeVisible();
  });

  it("整形した面から原文へ移る時と、競合で上書きする時は、全文を読み直して確かめる", async () => {
    // 1打ごとの確かめは、変わった所と隣だけを読む。ファイルや原文の面へ渡す前だけは全体を見る
    const verify = vi.spyOn(MarkdownSource.prototype, "verify");
    putEdit("local", `${ROOT}/計画.md`, "# 計画\n\n自分の続き\n", null);
    serve(content("# 計画\n\n本文\n"));
    show();

    await waitFor(() => expect(screen.getByTestId("file-markdown-editor")).toHaveTextContent("自分の続き"));
    await userEvent.click(await screen.findByTestId("file-overwrite"));
    expect(verify).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByTestId("file-toggle-mode"));
    expect(verify).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("file-editor")).toHaveValue("# 計画\n\n自分の続き\n");
    verify.mockRestore();
  });

  it("Markdown ではないファイルは、最初からエディタで出る", async () => {
    serve(content("const a = 1\n"));
    show(`${ROOT}/src/index.ts`);

    // **ビュアーを持たない種別は、開いた瞬間からエディタである**（設計§5-1）。
    // 表に無い拡張子はすべてここへ落ちるので、**既定がエディタ**になる
    expect(await screen.findByTestId("file-editor")).toHaveValue("const a = 1\n");
    // 切り替える先が無いので、切替そのものを出さない
    expect(screen.queryByTestId("file-toggle-mode")).toBeNull();
  });

  it("打ち切られた中身が、打ち切られたと分かる", async () => {
    serve(content("先頭だけ", true));
    show();

    // 黙って切ると「そこで終わっている」と読めてしまう（設計§9）
    expect(await screen.findByTestId("file-truncated")).toBeInTheDocument();
  });

  it("大きい Markdown もビュアーで始まり、重いことが出る", async () => {
    // **`bytes` で決まる**ので、材料そのものを大きくしなくても道は通る。
    // 整形は大きさに対して超線形に伸び、3 MiB では終わらない（実測。`FileView.tsx`）
    serve({
      path: `${ROOT}/大きい.md`,
      text: "# 大きい文書",
      truncated: false,
      writable: true,
      bytes: 512 * 1024,
    });
    show(`${ROOT}/大きい.md`);

    /*
      **振る舞いが変わった**（`ファイルビュアにエディタ機能を追加` 設計§5-3）。

      もとは「重いので生テキストで始める」だったが、**生テキストの居場所はエディタに
      なった**。そのまま移すと**「重いので編集で開く」**という別の意味になる——
      **重いものを黙って編集させるほうが危ない**ので、**ビュアー既定のまま**にしてある。

      **情報は落としていない。** 重いことと、編集へ切り替えれば整形せずに出ることを言う。
    */
    expect(await screen.findByTestId("file-markdown")).toBeInTheDocument();
    expect(screen.queryByTestId("file-editor")).toBeNull();
    expect(screen.getByTestId("file-heavy")).toBeInTheDocument();
    expect(screen.getByTestId("file-heavy")).toHaveTextContent("0.5 MB");
    expect(screen.getByTestId("file-heavy")).not.toHaveTextContent("バイト");
  });

  it("大きくても、編集へ移れば整形せずに出る", async () => {
    serve({
      path: `${ROOT}/大きい.md`,
      text: "# 大きい文書",
      truncated: false,
      writable: true,
      bytes: 512 * 1024,
    });
    show(`${ROOT}/大きい.md`);

    await screen.findByTestId("file-markdown");
    await userEvent.click(screen.getByTestId("file-toggle-mode"));

    // **整形を待たずに中身へ触れる道は残っている。** 断り書きは引っ込む
    expect(await screen.findByTestId("file-editor")).toBeInTheDocument();
    expect(screen.queryByTestId("file-heavy")).toBeNull();
  });

  it("上限の内側なら、今までどおり整形で始まる", async () => {
    serve({
      path: `${ROOT}/計画.md`,
      text: "# 計画",
      truncated: false,
      writable: true,
      bytes: 256 * 1024,
    });
    show();

    // 境目ちょうどは整形の側。**上げたことで普段の文書の出方を変えない**
    expect(await screen.findByTestId("file-markdown")).toBeInTheDocument();
    expect(screen.queryByTestId("file-heavy")).toBeNull();
  });

  it("読めないときは理由がそのまま出る", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response("大きすぎます（343 KB）", { status: 413 }),
      ),
    );
    show();

    // 権限・不在・大きすぎ、はどれも利用者が直せる（設計§17）
    expect(await screen.findByTestId("file-error")).toHaveTextContent(
      "大きすぎます",
    );
  });
});

/**
 * 画像と HTML（`ファイル閲覧で画像とHTMLも表示する` 設計§7。テスト計画フェーズ4）。
 *
 * **否定側の主張が多いので、肯定側と対で書く。** 「叩かない」「出さない」は、
 * 探し方が間違っているときにも同じ答えを返す。
 */
describe("ブラウザで開く", () => {
  /**
   * 押す道はリンク（`ファイルの中身に掛けた隔離を、script の1段だけ解く` 設計§6-2）。
   *
   * **`window.open` を呼ぶボタンにしない。** 中クリック・修飾キー・キーボード操作・
   * ブラウザ自身の「新しいタブで開く」を、こちらで作り直すことになる。
   */
  it("宛先は rawUrl と字で一致する——画面で継ぎ足さない", async () => {
    serve(content("# 計画"));
    show();

    const 開く = await screen.findByTestId("file-open-tab");
    // **`rawUrl` の戻りと字で突き合わせる**（設計§6-3）。画面で組み立てると、
    // 符号化の仕方が2通りになる
    expect(開く).toHaveAttribute("href", rawUrl("local", `${ROOT}/計画.md`));
    expect(開く).toHaveAttribute("target", "_blank");
    expect(開く).toHaveAttribute("rel", "noopener");
  });

  /**
   * 文字から記号へ移した（項目3）。**落とすのは見える字だけ。**
   *
   * 読み上げ用の名前とマウスを乗せたときの説明を一緒に落とすと、**何のボタンか
   * 確かめる手段が画面から消える**。記号は意味を持たない絵なので、言葉の側が正になる。
   */
  it("記号になっても、リンクのままで名前が残る", async () => {
    serve(content("# 計画"));
    show();

    const 開く = await screen.findByTestId("file-open-tab");
    // **`<a>` のまま。** ボタンにすると中クリック・修飾キー・キーボード操作を作り直す
    expect(開く.tagName).toBe("A");
    // 言葉は両方に残す（読み上げと、マウスを乗せたとき）
    expect(開く).toHaveAttribute("aria-label", "ブラウザで開く");
    expect(開く).toHaveAttribute("data-tip", "ブラウザで開く");
    // **見える字は消えている。** 記号の `svg` は `aria-hidden` なので字を持たない
    expect(開く.textContent?.trim()).toBe("");
    expect(開く.querySelector("svg")).not.toBeNull();
  });

  it("記号は隣の閉じると同じ作りで描かれている", async () => {
    // 帯の中で浮かないこと。**同じ器の大きさ・同じ線の太さ**で並ぶ
    serve(content("# 計画"));
    render(
      <Viewer
        host="local"
        root={ROOT}
        path={`${ROOT}/計画.md`}
        onClose={() => {}}
      />,
    );

    const 開く = await screen.findByTestId("file-open-tab");
    const 閉じる = screen.getByTestId("file-close");
    const 開くの絵 = 開く.querySelector("svg");
    const 閉じるの絵 = 閉じる.querySelector("svg");

    // 24 のグリッドで、線の太さは 2 以上（`DESIGN.md` §18.2 の下限）
    expect(開くの絵?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(
      Number(開くの絵?.getAttribute("stroke-width")),
    ).toBeGreaterThanOrEqual(2);
    // **要素は3つ以下**（§18.2）。四角と矢印の2つで描いてある
    expect(開くの絵?.children.length).toBeLessThanOrEqual(3);
    // 太さは隣と揃える
    expect(開くの絵?.getAttribute("stroke-width")).toBe(
      閉じるの絵?.getAttribute("stroke-width"),
    );
  });

  it("種別で出し分けない——どのファイルでも出る", async () => {
    // 要件が「ファイルによって表示するか判別する必要は今のところない」と明記している。
    // 口を広げたので、押して意味の無い相手でも**字か理由のどちらかは必ず出る**（設計§6-6）
    for (const name of ["計画.md", "メモ.txt", "組み込み.js"]) {
      serve(content("中身"));
      const { unmount } = render(
        <Viewer host="local" root={ROOT} path={`${ROOT}/${name}`} />,
      );
      expect(await screen.findByTestId("file-open-tab")).toBeInTheDocument();
      unmount();
    }
  });

  it("閉じるは右端に残る", async () => {
    // いちばん結果の重い操作が、押し間違いで動かない位置に居ること（設計§6-1）
    serve(content("# 計画"));
    render(
      <Viewer
        host="local"
        root={ROOT}
        path={`${ROOT}/計画.md`}
        onClose={() => {}}
      />,
    );

    await screen.findByTestId("file-open-tab");
    /*
      **3つの工事が同じ帯へ入ったので、間に部品が増えている**（探す・文字の大きさ）。
      それでも見ているのは「いちばん結果の重い操作が右端に居ること」で、意味は変わらない。
    */
    const 並び = [
      "file-find-open",
      "file-zoom",
      "file-toggle-mode",
      "file-open-tab",
      "file-close",
    ].map((id) => screen.getByTestId(id));
    for (let at = 0; at + 1 < 並び.length; at += 1) {
      expect(
        並び[at].compareDocumentPosition(並び[at + 1]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });
});

describe("画像と HTML", () => {
  /** 呼ばれた URL を全部控える。**「叩かない」を数で言うため。** */
  function record(handler: (url: string) => Response) {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        return handler(url);
      }),
    );
    return calls;
  }

  beforeEach(() => {
    // jsdom は `createObjectURL` を持たない。**捨てたかどうかを数えたい**ので、
    // 作った URL と捨てた URL の両方を控える形にする
    made.length = 0;
    revoked.length = 0;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn((blob: Blob) => {
        const url = `blob:偽物/${made.length}`;
        made.push({ url, size: blob.size });
        return url;
      }),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn((url: string) => {
        revoked.push(url);
      }),
    });
  });

  it("画像は生の口から取って img に渡す。テキストの口は1回も叩かない", async () => {
    const calls = record(
      () =>
        new Response(
          new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
          {
            status: 200,
            headers: { "content-type": "image/png" },
          },
        ),
    );
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/撮った.png`} />);

    const image = await screen.findByTestId("file-image");
    expect(image).toHaveAttribute("src", "blob:偽物/0");
    // **二度運ばない**（設計§7-2）。`as=raw` の1本だけが叩かれていること
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("as=raw");
    // モードの切替は出さず、代わりに素性を出す（設計§7-4）。
    // **綴りを追随させること**——`file-toggle-raw` は既に存在しないので、
    // 古い綴りのまま残すと**何も見ていないのに緑になる**
    expect(screen.queryByTestId("file-toggle-mode")).toBeNull();
    expect(screen.getByTestId("file-meta")).toHaveTextContent(/^PNG ・ \d+ B/);
  });

  it("断られたら、本文をそのまま断り欄へ出す", async () => {
    record(
      () => new Response("大きすぎます（9000000 バイト）", { status: 413 }),
    );
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/大きい.png`} />);

    expect(await screen.findByTestId("file-error")).toHaveTextContent(
      "大きすぎます（9000000 バイト）",
    );
    // 断られたときは箱も画像も出さない
    expect(screen.queryByTestId("file-image")).toBeNull();
  });

  it("中身が画像でないときは、断られたのとは別の言い方をする", async () => {
    record(
      () =>
        new Response(
          new Blob(["これは画像ではありません"], { type: "image/png" }),
          {
            status: 200,
            headers: { "content-type": "image/png" },
          },
        ),
    );
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/嘘.png`} />);

    const image = await screen.findByTestId("file-image");
    // jsdom は画像を解こうとしないので、`onError` を自分で起こす
    fireEvent.error(image);

    const broken = await screen.findByTestId("file-broken");
    expect(broken).toHaveTextContent("画像として読めません");
    // **断り欄とは別の場所に出ること。** 同じ言葉に潰すと、直す場所が分からなくなる
    expect(screen.queryByTestId("file-error")).toBeNull();
  });

  it("別のファイルへ移ると、作った URL を捨てる", async () => {
    record(
      () =>
        new Response(new Blob([new Uint8Array([1])], { type: "image/png" }), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    );
    const view = render(
      <Viewer host="local" root={ROOT} path={`${ROOT}/一枚目.png`} />,
    );
    await screen.findByTestId("file-image");
    expect(revoked).toHaveLength(0);

    view.rerender(
      <Viewer host="local" root={ROOT} path={`${ROOT}/二枚目.png`} />,
    );
    await waitFor(() => expect(revoked).toContain("blob:偽物/0"));
  });

  it("HTML は先にテキストの口で読んでから、隔離した箱に入れる", async () => {
    const calls = record(
      () =>
        new Response(
          JSON.stringify({
            path: `${ROOT}/理解.html`,
            text: "<!doctype html><p>理解</p>",
            truncated: false,
            writable: true,
            bytes: 26,
          }),
          { status: 200 },
        ),
    );
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/理解.html`} />);

    const frame = await screen.findByTestId("file-frame");
    // **鍵の片方。** 許すのは script の1段だけで、**`allow-same-origin` は書かない**
    // （`ファイルの中身に掛けた隔離を、script の1段だけ解く` 設計§4-2）
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    // **宛先は `as=preview`**（2026-09-08）。中を探す係が足された姿で返る——
    // 「ブラウザで開く」の `as=raw` には1バイトも足さない
    expect(frame.getAttribute("src")).toContain("as=preview");
    expect(frame.getAttribute("src")).toContain(
      encodeURIComponent(`${ROOT}/理解.html`),
    );
    // 先に叩くのはテキストの口（`as=` を含まない）
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain("as=");
  });

  it("大きい HTML も箱に入る（整形を止める線を持ち込まない）", async () => {
    // **同じ `readFile` を通るからといって、Markdown と同じ扱いにしない。**
    // 箱の中を描くのはブラウザ自身のパーサ（別の文書）なので、`ReactMarkdown` の
    // 重さは当てはまらない。取り違えて `<pre>` へ落とした前科がある
    record(
      () =>
        new Response(
          JSON.stringify({
            path: `${ROOT}/理解.html`,
            text: "<!doctype html><p>理解</p>",
            truncated: false,
            writable: true,
            bytes: 2 * 1024 * 1024,
          }),
          { status: 200 },
        ),
    );
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/理解.html`} />);

    expect(await screen.findByTestId("file-frame")).toBeInTheDocument();
    expect(screen.queryByTestId("file-editor")).toBeNull();
    // 断り書きも出ない。**説明することが無い**（重くないので）
    expect(screen.queryByTestId("file-heavy")).toBeNull();
  });

  it("HTML が読めなかったら、箱を出さずに理由だけを出す", async () => {
    record(() => new Response("その場所は見つかりません", { status: 404 }));
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/無い.html`} />);

    expect(await screen.findByTestId("file-error")).toHaveTextContent(
      "その場所は見つかりません",
    );
    expect(screen.queryByTestId("file-frame")).toBeNull();
  });

  it("SVG も同じ箱に入る（img へ落ちない）", async () => {
    record(
      () =>
        new Response(
          JSON.stringify({
            path: `${ROOT}/図.svg`,
            text: "<svg></svg>",
            truncated: false,
            writable: true,
            bytes: 11,
          }),
          { status: 200 },
        ),
    );
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/図.svg`} />);

    expect(await screen.findByTestId("file-frame")).toHaveAttribute(
      "sandbox",
      "allow-scripts",
    );
    expect(screen.queryByTestId("file-image")).toBeNull();
  });

  it("箱は出自を名乗れない——allow-same-origin を書かない", async () => {
    record(
      () =>
        new Response(
          JSON.stringify({
            path: `${ROOT}/理解.html`,
            text: "<!doctype html><p>理解</p>",
            truncated: false,
            writable: true,
            bytes: 26,
          }),
          { status: 200 },
        ),
    );
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/理解.html`} />);

    // **両方付くと隔離が実質消える。** 箱がダッシュボードと同じ出自を名乗れて、
    // script が自分で `sandbox` を外せる（設計§4-2）。**ここが崩れても画面は普通に
    // 動く**ので、字で見るしかない
    const sandbox = (await screen.findByTestId("file-frame")).getAttribute(
      "sandbox",
    );
    expect(sandbox).not.toContain("allow-same-origin");
    // 足していない許可も名指しで見る。**黙って増えないこと**が要点（設計§4-3）
    for (const 足していない of [
      "allow-popups",
      "allow-modals",
      "allow-forms",
      "allow-top-navigation",
    ]) {
      expect(sandbox).not.toContain(足していない);
    }
  });

  it("HTML でもエディタへ行き来できる", async () => {
    record(
      () =>
        new Response(
          JSON.stringify({
            path: `${ROOT}/理解.html`,
            text: "<!doctype html><p>理解</p>",
            truncated: false,
            writable: true,
            bytes: 26,
          }),
          { status: 200 },
        ),
    );
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/理解.html`} />);
    await screen.findByTestId("file-frame");

    await userEvent.click(screen.getByTestId("file-toggle-mode"));

    expect(screen.getByTestId("file-editor")).toHaveValue(
      "<!doctype html><p>理解</p>",
    );
    expect(screen.queryByTestId("file-frame")).toBeNull();
  });
});

/** Ctrl+F を画面全体へ撃つ。**奪ったかどうかは `defaultPrevented` で言える** */
function CtrlF(): boolean {
  const event = new KeyboardEvent("keydown", {
    key: "f",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  globalThis.dispatchEvent(event);
  return event.defaultPrevented;
}

/**
 * 中を探す（`ファイルビュアの中を Ctrl+F で探せるようにする` テスト計画フェーズ3）。
 *
 * **探せるのはテキストとして出している2つだけで、これは選択ではなく制約である。**
 * 画像は文字を持たず、HTML ／ SVG の箱は外から中身に触れない——**触れないのは隔離が
 * 効いている証拠**であって、直すべき不具合ではない。
 */
describe("外で書き換わったとき", () => {
  function 画像を並べる(版: Uint8Array[]) {
    let 何回目 = 0;
    const fetcher = vi.fn(async () => {
      const bytes = 版[Math.min(何回目, 版.length - 1)]!;
      何回目 += 1;
      return new Response(bytes.slice().buffer as ArrayBuffer, {
        headers: { "content-type": "image/png" },
      });
    });
    vi.stubGlobal("fetch", fetcher);
    return fetcher;
  }

  function 画像URLを記録する() {
    made.length = 0;
    revoked.length = 0;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn((blob: Blob) => {
        const url = `blob:偽物/${made.length}`;
        made.push({ url, size: blob.size });
        return url;
      }),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn((url: string) => {
        revoked.push(url);
      }),
    });
    vi.stubGlobal("crypto", webcrypto);
  }

  function 版を並べる(版: { text: string; stamp: string }[]) {
    let 何回目 = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const いま = 版[Math.min(何回目, 版.length - 1)]!;
        何回目 += 1;
        return new Response(JSON.stringify({ path: `${ROOT}/src/app.py`, text: いま.text, truncated: false, bytes: いま.text.length, writable: true, stamp: いま.stamp }));
      }),
    );
  }

  beforeEach(() => {
    globalThis.localStorage.clear();
    画像URLを記録する();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.localStorage.clear();
  });

  it("画像が外で書き換わったら、新しい絵に差し替えて知らせる", async () => {
    const fetcher = 画像を並べる([
      new Uint8Array([1, 2, 3]),
      new Uint8Array([1, 2, 4]),
    ]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = render(<Viewer host="local" root={ROOT} path={`${ROOT}/撮った.png`} />);
    const image = await screen.findByTestId("file-image");
    expect(image).toHaveAttribute("src", "blob:偽物/0");

    Object.defineProperty(image, "naturalWidth", { configurable: true, value: 640 });
    Object.defineProperty(image, "naturalHeight", { configurable: true, value: 480 });
    fireEvent.load(image);
    await waitFor(() => expect(screen.getByTestId("file-meta")).toHaveTextContent("640 × 480 px"));
    await userEvent.click(screen.getByTestId("file-image-fit"));
    expect(image).toHaveAttribute("data-fit", "natural");

    await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
    await waitFor(() => expect(screen.getByTestId("file-image")).toHaveAttribute("src", "blob:偽物/1"));
    expect(screen.getByTestId("file-external-reload")).toHaveTextContent("外で書き換わったので、読み直しました");
    expect(screen.getByTestId("file-image")).toHaveAttribute("data-fit", "contain");
    expect(screen.getByTestId("file-image")).not.toHaveAttribute("data-measured");
    expect(screen.getByTestId("file-meta")).not.toHaveTextContent("640 × 480 px");
    expect(revoked).toContain("blob:偽物/0");
    expect(fetcher).toHaveBeenCalledTimes(2);

    Object.defineProperty(image, "naturalWidth", { configurable: true, value: 320 });
    Object.defineProperty(image, "naturalHeight", { configurable: true, value: 240 });
    fireEvent.load(image);
    await waitFor(() => expect(screen.getByTestId("file-meta")).toHaveTextContent("320 × 240 px"));
    view.unmount();
    expect(revoked).toEqual(["blob:偽物/0", "blob:偽物/1"]);
  });

  it("同じ画像なら URL を変えず、知らせず、新しく作った URL を捨てる", async () => {
    const fetcher = 画像を並べる([
      new Uint8Array([1, 2, 3]),
      new Uint8Array([1, 2, 3]),
    ]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show(`${ROOT}/撮った.png`);
    const image = await screen.findByTestId("file-image");
    await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
    await waitFor(() => expect(revoked).toEqual(["blob:偽物/1"]));

    expect(image).toHaveAttribute("src", "blob:偽物/0");
    expect(screen.queryByTestId("file-external-reload")).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("2 MiB を超える画像は定期的に取り直さない", async () => {
    const fetcher = 画像を並べる([
      new Uint8Array(2 * 1024 * 1024 + 1),
    ]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show(`${ROOT}/大きい.png`);
    await screen.findByTestId("file-image");
    await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("file-external-reload")).toBeNull();
  });

  it("書きかけが無ければ、見に行った時に新しい中身へ差し替えて知らせる", async () => {
    版を並べる([{ text: "古い\n", stamp: "s1" }, { text: "新しい\n", stamp: "s2" }]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show(`${ROOT}/src/app.py`);
    const 欄 = await screen.findByTestId("file-editor");
    await waitFor(() => expect(欄).toHaveValue("古い\n"));
    await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
    await waitFor(() => expect(欄).toHaveValue("新しい\n"));
    expect(screen.getByTestId("file-external-reload")).toHaveTextContent("外で書き換わったので、読み直しました");
    expect(screen.queryByTestId("file-conflict-choice")).toBeNull();
  });

  it("書いて元に戻した（中身が同じ）ときは、書きかけ扱いにせず差し替える", async () => {
    版を並べる([{ text: "古い\n", stamp: "s1" }, { text: "新しい\n", stamp: "s2" }]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show(`${ROOT}/src/app.py`);
    const 欄 = await screen.findByTestId("file-editor");
    await waitFor(() => expect(欄).toHaveValue("古い\n"));
    fireEvent.change(欄, { target: { value: "古い\nあ" } });
    fireEvent.change(欄, { target: { value: "古い\n" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
    await waitFor(() => expect(欄).toHaveValue("新しい\n"));
    expect(screen.queryByTestId("file-conflict-choice")).toBeNull();
    expect(screen.getByTestId("file-external-reload")).toBeInTheDocument();
  });

  it("書きかけがあれば差し替えず、競合の道を出す", async () => {
    版を並べる([{ text: "古い\n", stamp: "s1" }, { text: "新しい\n", stamp: "s2" }]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show(`${ROOT}/src/app.py`);
    const 欄 = await screen.findByTestId("file-editor");
    await waitFor(() => expect(欄).toHaveValue("古い\n"));
    fireEvent.change(欄, { target: { value: "古い\n書きかけ" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
    await waitFor(() => expect(screen.getByTestId("file-conflict-choice")).toBeInTheDocument());
    expect(欄).toHaveValue("古い\n書きかけ");
    expect(screen.getByTestId("file-save-error")).not.toHaveTextContent("保存できませんでした");
    expect(screen.queryByTestId("file-external-reload")).toBeNull();
  });
});

describe("テキストでないファイル", () => {
  it("赤い誤りではなく、表示できない理由とブラウザで開く道を出す", async () => {
    serve({ error: "/home/me/dev/app/data.bin はテキストではありません" }, 415);
    show(`${ROOT}/data.bin`);
    const 案内 = await screen.findByTestId("file-unsupported");
    expect(案内).toHaveTextContent("テキストではないので、ここでは中身を表示できません。");
    expect(screen.queryByTestId("file-error")).toBeNull();
    expect(screen.getByTestId("file-zoom")).not.toBeVisible();
    expect(案内.querySelector("a")).toHaveAttribute("href", rawUrl("local", `${ROOT}/data.bin`));
  });
});

describe("文書の中のリンク", () => {
  function 読むだけで開く(text: string) {
    serve({ ...content(text), writable: false });
    const onOpenFile = vi.fn();
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/docs/計画.md`} onOpenFile={onOpenFile} />);
    return onOpenFile;
  }

  it("読むだけの文書で、PJT の中の相対リンクはファイルのタブで開く", async () => {
    const onOpenFile = 読むだけで開く("[設計](設計/概要.md#目的) と [上](../README.md)");
    const 設計 = await screen.findByRole("link", { name: "設計" });
    expect(fireEvent.click(設計)).toBe(false);
    expect(onOpenFile).toHaveBeenLastCalledWith(`${ROOT}/docs/設計/概要.md`);
    fireEvent.click(screen.getByRole("link", { name: "上" }));
    expect(onOpenFile).toHaveBeenLastCalledWith(`${ROOT}/README.md`);
  });

  it("PJT の外を指す相対リンクは、画面を離れずに何もしない", async () => {
    const onOpenFile = 読むだけで開く("[外](../../外.md)");
    const 外 = await screen.findByRole("link", { name: "外" });
    expect(fireEvent.click(外)).toBe(false);
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("外部の URL は新しいタブで開き、ダッシュボードを離れない", async () => {
    const onOpenFile = 読むだけで開く("[外部](https://example.com/a)");
    const 外部 = await screen.findByRole("link", { name: "外部" });
    expect(外部).toHaveAttribute("target", "_blank");
    expect(外部).toHaveAttribute("rel", "noopener noreferrer");
    expect(fireEvent.click(外部)).toBe(true);
    expect(onOpenFile).not.toHaveBeenCalled();
  });
});

describe("中を探す", () => {
  it("整形した Markdown では入口が出る", async () => {
    serve(content("# 計画"));
    show();
    expect(await screen.findByTestId("file-find-open")).toBeInTheDocument();
  });

  it("エディタで見ているときも出る", async () => {
    serve(content("# 計画"));
    show();
    await userEvent.click(await screen.findByTestId("file-toggle-mode"));
    expect(screen.getByTestId("file-find-open")).toBeInTheDocument();
  });

  it("エディタで探して Enter で送っても、焦点は探す欄に残り本文を書き換えない", async () => {
    serve(content("total = 0\ntotal += 1\nreturn total\n"));
    show(`${ROOT}/src/app.py`);
    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.click(await screen.findByTestId("file-find-open"));
    const 入力 = screen.getByTestId("file-find-input");
    await userEvent.type(入力, "total");
    await waitFor(() => expect(screen.getByTestId("file-find-count")).toHaveTextContent("1 / 3"));
    await userEvent.keyboard("{Enter}{Enter}{Shift>}{Enter}{/Shift}");
    expect(入力).toHaveFocus();
    expect(欄).toHaveValue("total = 0\ntotal += 1\nreturn total\n");
    expect(screen.getByTestId("file-find-count")).toHaveTextContent("2 / 3");
    const 印 = screen.getByTestId("file-editor-marks").querySelectorAll("mark");
    expect(印).toHaveLength(3);
    expect([...印].map((m) => m.hasAttribute("data-current"))).toEqual([false, true, false]);
  });

  it("探す欄を閉じると印が消え、本文へ戻った焦点は当たりを選んでいる", async () => {
    serve(content("abc total\n"));
    show(`${ROOT}/src/app.py`);
    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.click(await screen.findByTestId("file-find-open"));
    await userEvent.type(screen.getByTestId("file-find-input"), "total");
    await waitFor(() => expect(screen.getByTestId("file-editor-marks")).toBeInTheDocument());
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("file-editor-marks")).toBeNull();
    await waitFor(() => expect(欄).toHaveFocus());
    expect([(欄 as HTMLTextAreaElement).selectionStart, (欄 as HTMLTextAreaElement).selectionEnd]).toEqual([4, 9]);
  });

  it("画像のときは出ない", async () => {
    // **押せるのに何も起きないものは、壊れているのと見分けが付かない**
    serve(content("なにか"));
    show(`${ROOT}/撮った.png`);
    await waitFor(() => {
      expect(screen.queryByTestId("file-find-open")).toBeNull();
    });
  });

  it("プレビュー（HTML）でも入口は出る", async () => {
    /*
      **2026-09-08 に覆った。** 箱の中は外から触れないので入口を出していなかったが、
      **利用者から見ると「探せない道具」に見えていた**。いまは**押したら生テキストへ
      連れていく**——同じ中身の別の見せ方であり、元から用意してある逃げ道でもある。
    */
    serve(content("<p>あ</p>"));
    show(`${ROOT}/理解.html`);
    await screen.findByTestId("file-frame");
    expect(screen.getByTestId("file-find-open")).toBeInTheDocument();
  });

  it("プレビュー（HTML）は、見ている姿のまま探せる", async () => {
    /*
      **2026-09-08 に覆った。** 前は「押したら生テキストへ切り替えて、そこで探す」に
      していたが、**求められていたのは回避ではなく本体だった**——プレビューで読んで
      いるのは**整形された姿**なので、生テキストへ変わった瞬間に**探す目的そのものが
      半分消える**。

      **隔離は1段も緩めていない。** 親から中へ手を伸ばす（`allow-same-origin`）のでは
      なく、**中に置いた係へ便りで頼む**（サーバの `FINDER_JS`）。
    */
    serve(content("<p>あか</p>"));
    show(`${ROOT}/理解.html`);
    await userEvent.click(await screen.findByTestId("file-find-open"));

    // **箱のまま**。生テキストへは変わっていない
    expect(screen.getByTestId("file-frame")).toBeInTheDocument();
    expect(screen.queryByTestId("file-raw")).toBeNull();
    expect(screen.getByTestId("file-find")).toBeInTheDocument();
    expect(screen.queryByTestId("file-find-switched")).toBeNull();
    expect(screen.queryByTestId("file-find-confirm")).toBeNull();
  });

  it("外で書き換わったら、プレビューの箱は新しい版の宛先で取り直す", async () => {
    // **宛先が同じ文字列のままだと `<iframe>` は読み込み直さない**（利用者の報告・2026-12-19）
    let 何回目 = 0;
    const 版 = [
      { text: "<p>古い</p>", stamp: "s1" },
      { text: "<p>新しい</p>", stamp: "s2" },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const いま = 版[Math.min(何回目, 版.length - 1)]!;
        何回目 += 1;
        return new Response(JSON.stringify({ path: `${ROOT}/理解.html`, text: いま.text, truncated: false, bytes: いま.text.length, writable: true, stamp: いま.stamp }));
      }),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      show(`${ROOT}/理解.html`);
      const 箱 = await screen.findByTestId("file-frame");
      await waitFor(() => expect(箱).toHaveAttribute("src", previewUrl("local", `${ROOT}/理解.html`, "s1")));
      await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
      await waitFor(() => expect(screen.getByTestId("file-frame")).toHaveAttribute("src", previewUrl("local", `${ROOT}/理解.html`, "s2")));
      expect(screen.getByTestId("file-external-reload")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("プレビューの宛先には、探す係が足された姿を頼む", async () => {
    // **「ブラウザで開く」には1バイトも足さない。** あちらは `as=raw` のまま
    serve(content("<p>あ</p>"));
    show(`${ROOT}/理解.html`);

    const 箱 = await screen.findByTestId("file-frame");
    expect(箱).toHaveAttribute("src", previewUrl("local", `${ROOT}/理解.html`));
    expect(screen.getByTestId("file-open-tab")).toHaveAttribute(
      "href",
      rawUrl("local", `${ROOT}/理解.html`),
    );
    // 隔離は緩めていない（`allow-same-origin` を書かない）
    expect(箱).toHaveAttribute("sandbox", "allow-scripts");
  });

  it("SVG では、切り替えてよいかを先に尋ねる", async () => {
    /*
      **`</svg>` の外に要素を置けない**ので、SVG には係を足せない。探すには生テキストへ
      移るしかないが、**黙って移らない**——押した結果、読んでいたものが消えるのが
      いちばん効く。
    */
    serve(content("<svg><text>あか</text></svg>"));
    show(`${ROOT}/図.svg`);
    await userEvent.click(await screen.findByTestId("file-find-open"));

    expect(screen.getByTestId("file-find-confirm")).toBeInTheDocument();
    expect(screen.getByTestId("file-frame")).toBeInTheDocument();
    expect(screen.queryByTestId("file-find")).toBeNull();
  });

  it("SVG で「切り替えて探す」を押すと、そこで初めて切り替わる", async () => {
    serve(content("<svg><text>あか</text></svg>"));
    show(`${ROOT}/図.svg`);
    await userEvent.click(await screen.findByTestId("file-find-open"));

    await userEvent.click(screen.getByTestId("file-find-confirm-go"));

    expect(await screen.findByTestId("file-editor")).toBeInTheDocument();
    expect(screen.getByTestId("file-find")).toBeInTheDocument();
    expect(screen.getByTestId("file-find-switched")).toBeInTheDocument();
  });

  it("SVG で「やめる」を押すと、何も変わらない", async () => {
    serve(content("<svg><text>あか</text></svg>"));
    show(`${ROOT}/図.svg`);
    await userEvent.click(await screen.findByTestId("file-find-open"));

    await userEvent.click(screen.getByTestId("file-find-confirm-cancel"));

    expect(screen.queryByTestId("file-find-confirm")).toBeNull();
    expect(screen.getByTestId("file-frame")).toBeInTheDocument();
    expect(screen.queryByTestId("file-find")).toBeNull();
  });
  it("自分で見せ方を戻したら、切り替えの断りは消える", async () => {
    // そこから先は押した人が選んだ見せ方であって、こちらが切り替えた結果ではない
    serve(content("<svg><text>あか</text></svg>"));
    show(`${ROOT}/図.svg`);
    await userEvent.click(await screen.findByTestId("file-find-open"));
    await userEvent.click(screen.getByTestId("file-find-confirm-go"));
    expect(screen.getByTestId("file-find-switched")).toBeInTheDocument();

    await userEvent.click(screen.getByTestId("file-toggle-mode"));
    expect(screen.queryByTestId("file-find-switched")).toBeNull();
  });
  it("入口を押すと窓が出て、すぐ打てる", async () => {
    serve(content("# 計画"));
    show();
    await userEvent.click(await screen.findByTestId("file-find-open"));
    expect(screen.getByTestId("file-find")).toBeInTheDocument();
    expect(screen.getByTestId("file-find-input")).toHaveFocus();
  });

  it("探せるときの Ctrl+F は、ブラウザから奪う", async () => {
    /*
      **奪わないと成立しない。** ブラウザの探索は画面全体が対象で、この画面には
      セッションの区画・履歴・入力欄・サイドバーのファイル名が同居している。
    */
    serve(content("# 計画"));
    show();
    await screen.findByTestId("file-find-open");

    expect(CtrlF()).toBe(true);
    // **画面の外から撃った合図なので、反映を待つ**（React の更新は同期しない）
    expect(await screen.findByTestId("file-find")).toBeInTheDocument();
  });

  it("プレビューでも Ctrl+F を奪い、その場で探し始める", async () => {
    // **奪っておいて何もしないのが、いちばん悪い形。** 奪ったうえで、その場で探す
    serve(content("<p>あか</p>"));
    show(`${ROOT}/理解.html`);
    await screen.findByTestId("file-frame");

    expect(CtrlF()).toBe(true);
    expect(await screen.findByTestId("file-find")).toBeInTheDocument();
    // **見ている姿は変わらない**
    expect(screen.getByTestId("file-frame")).toBeInTheDocument();
  });
  it("大きい SVG では、切り替えに時間がかかることも断りに出る", async () => {
    /*
      生テキストは `<pre>` なので、上限いっぱいの中身がそのまま描画へ流れる
      （重さの分岐は Markdown だけ）。**押すかどうかを決められるように、大きさを言う。**
    */
    const 大きい = "<svg><text>あ</text></svg>".padEnd(300 * 1024, "あ");
    serve(content(大きい));
    show(`${ROOT}/図.svg`);
    await userEvent.click(await screen.findByTestId("file-find-open"));

    expect(screen.getByTestId("file-find-confirm")).toHaveTextContent(
      "大きいので時間がかかります",
    );
  });
  it("切り替えの断りは、押されるまで出さない", async () => {
    // 開くたびに書いてあると、探すつもりの無い人には雑音でしかない
    serve(content("<svg><text>あ</text></svg>"));
    show(`${ROOT}/図.svg`);
    await screen.findByTestId("file-frame");
    expect(screen.queryByTestId("file-find-confirm")).toBeNull();
    expect(screen.queryByTestId("file-find-switched")).toBeNull();
  });
  it("Ctrl+G でも開く", async () => {
    serve(content("# 計画"));
    show();
    await screen.findByTestId("file-find-open");

    const event = new KeyboardEvent("keydown", {
      key: "g",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    globalThis.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(await screen.findByTestId("file-find")).toBeInTheDocument();
  });

  it("画像のときは Ctrl+F を奪わない", async () => {
    // **連れていく先が無い。** 文字を持たないので、生テキストにしても読めない
    serve(content("なにか"));
    show(`${ROOT}/撮った.png`);
    await waitFor(() => {
      expect(screen.queryByTestId("file-find-open")).toBeNull();
    });
    expect(CtrlF()).toBe(false);
  });

  it("探す窓は、遡る箱の中に入っていない", async () => {
    /*
      **`position: absolute` の子は、スクロールする箱の中に置くと中身と一緒に流れる。**
      少し送っただけで窓が画面の外へ消えるので、基準は**箱を包む流れない段**でなければ
      ならない。**中に入れ直すとこの1本だけが落ちる。**
    */
    serve(content("# 計画"));
    show();
    await userEvent.click(await screen.findByTestId("file-find-open"));

    const 窓 = screen.getByTestId("file-find");
    const 箱 = screen.getByTestId("file-body");
    expect(箱.contains(窓)).toBe(false);
    // それでも同じ段に居る（浮かせる基準が共通の親であること）
    expect(窓.parentElement).toBe(箱.parentElement);
    expect(窓.parentElement?.className).toContain("relative");
  });

  it("ファイルを切り替えると、窓は畳まれる", async () => {
    // 前のファイルで打った語が残ると、当たりの数だけが別の文書のものに見える
    serve(content("# 計画"));
    const { rerender } = render(
      <Viewer host="local" root={ROOT} path={`${ROOT}/a.md`} />,
    );
    await userEvent.click(await screen.findByTestId("file-find-open"));
    expect(screen.getByTestId("file-find")).toBeInTheDocument();

    rerender(<Viewer host="local" root={ROOT} path={`${ROOT}/b.md`} />);

    await waitFor(() => {
      expect(screen.queryByTestId("file-find")).toBeNull();
    });
  });
});

/**
 * 文字の大きさ（`ファイルビュアの文字を小さめに始め…` テスト計画フェーズ2・3）。
 *
 * **jsdom は CSS を当てないので、実際に何ピクセルで出るかは見られない。** ここで
 * 確かめるのは**器が倍率を持ち、本文が直書きを持たないこと**まで。
 */
describe("文字の大きさ", () => {
  it("帯に「−」「＋」と倍率が出る", async () => {
    serve(content("# 計画"));
    show();
    await screen.findByTestId("file-zoom");
    expect(screen.getByTestId("file-zoom-out")).toBeInTheDocument();
    expect(screen.getByTestId("file-zoom-in")).toBeInTheDocument();
    expect(screen.getByTestId("file-zoom-reset")).toHaveTextContent("100%");
  });

  it("押すと段で動く", async () => {
    serve(content("# 計画"));
    show();
    await userEvent.click(await screen.findByTestId("file-zoom-in"));
    expect(screen.getByTestId("file-zoom-reset")).toHaveTextContent("110%");
    await userEvent.click(screen.getByTestId("file-zoom-out"));
    expect(screen.getByTestId("file-zoom-reset")).toHaveTextContent("100%");
  });

  it("倍率を押すと既定へ戻る", async () => {
    // **ボタンを1つ増やさずに済み、いまどの段に居るかが常に見える**
    serve(content("# 計画"));
    show();
    await userEvent.click(await screen.findByTestId("file-zoom-in"));
    await userEvent.click(screen.getByTestId("file-zoom-in"));
    expect(screen.getByTestId("file-zoom-reset")).toHaveTextContent("125%");

    await userEvent.click(screen.getByTestId("file-zoom-reset"));
    expect(screen.getByTestId("file-zoom-reset")).toHaveTextContent("100%");
  });

  it("上限・下限では押せない", async () => {
    // **押せるのに何も起きないものは、壊れているのと見分けが付かない**
    globalThis.localStorage.setItem("agentdashboard.file-zoom", "200");
    serve(content("# 計画"));
    show();
    await screen.findByTestId("file-zoom");
    expect(screen.getByTestId("file-zoom-in")).toBeDisabled();
    expect(screen.getByTestId("file-zoom-out")).not.toBeDisabled();

    globalThis.localStorage.setItem("agentdashboard.file-zoom", "80");
  });

  it("器が倍率を持ち、本文は直書きを持たない", async () => {
    /*
      **要素へ直接効くユーティリティに、器の側の変数は勝てない。** 直書きを外す
      ところまでが1組である（`index.css` の `.prose-body` が同じ理由で同じ形）。
    */
    globalThis.localStorage.setItem("agentdashboard.file-zoom", "100");
    serve(content("# 計画"));
    show();

    const 器 = await screen.findByTestId("file-view");
    expect(器.className).toContain("file-zoom");
    expect(器.getAttribute("style")).toContain("--file-zoom: 1");

    const 本文 = screen.getByTestId("file-markdown");
    expect(本文.className).toContain("file-prose");
    expect(本文.className).not.toContain("text-sm");
    expect(本文.className).not.toContain("leading-relaxed");
  });

  it("エディタにも直書きが残っていない", async () => {
    /*
      **次のフェーズで色付きの `<pre>` を重ねるとき、同じ変数を同じ経路で読ませる。**
      片方だけ器に繋ぐと、**ずれがカーソル位置に出る**（設計§6-2）。
    */
    serve(content("# 計画"));
    show();
    await userEvent.click(await screen.findByTestId("file-toggle-mode"));
    const 素 = screen.getByTestId("file-editor");
    expect(素.className).toContain("file-editor");
    expect(素.className).not.toContain("text-xs");
  });

  it("プレビューの箱が、倍率を読むクラスを持っている", async () => {
    // **jsdom は CSS を当てない。** 実際に何倍で出るかは実機で見る（フェーズ5）
    serve(content("<p>あ</p>"));
    show(`${ROOT}/理解.html`);
    const 箱 = await screen.findByTestId("file-frame");
    expect(箱.className).toContain("file-frame");
    expect(箱.parentElement?.className).toContain("file-frame-box");
    // 倍率は器（`file-view`）が持ち、箱がそれを読む
    expect(screen.getByTestId("file-view").getAttribute("style")).toContain(
      "--file-zoom",
    );
  });

  it("画像や箱を開いていても、大きさの操作は消えない", async () => {
    // **中身が変わらないだけで、操作は消えない**（帯の並びが窓の中身で動かない）
    serve(content("<p>あ</p>"));
    show(`${ROOT}/理解.html`);
    await screen.findByTestId("file-frame");
    expect(screen.getByTestId("file-zoom")).toBeInTheDocument();
  });
});

/**
 * ヘッダが1行に収まること（3つの要件がどれも完了条件に挙げている）。
 *
 * **実際に折り返すかは実機でしか言えない**（jsdom に幅が無い）。ここで固定するのは
 * **折り返さない綴りであること**と、**右の群が縮まないこと**まで。
 */
describe("ヘッダは1行", () => {
  it("折り返しを許さない", async () => {
    serve(content("# 計画"));
    show();
    await screen.findByTestId("file-tabs");
    const 帯 = screen.getByTestId("file-view").querySelector("header");
    expect(帯?.className).not.toContain("flex-wrap");
  });

  it("右の群は縮まない", async () => {
    // **`file-close` は閉じる手を渡したときだけ出る**（列を持たない場面では出さない）
    serve(content("# 計画"));
    render(
      <Viewer
        host="local"
        root={ROOT}
        path={`${ROOT}/計画.md`}
        onClose={() => {}}
      />,
    );
    const 群 = (await screen.findByTestId("file-close")).parentElement;
    expect(群?.className).toContain("shrink-0");
  });

  it("「編集する」は印だけで、言葉は aria-label と吹き出しに残る", async () => {
    /*
      **折り返しを禁じたぶん、いちばん広い部品が入らなくなる**（約120px）。
      `DESIGN.md` §39.6 のターミナルトグルが同じことをしている。

      **どの幅でも印だけにした。** もとは狭い窓でだけ印に落としていたが、
      両隣（探す・外で開く・閉じる）がどれも印なので、ここだけ文字だと揃わない。
      **言葉は `aria-label` と `data-tip` に残る。**
    */
    serve(content("# 計画"));
    show();
    const 切替 = await screen.findByTestId("file-toggle-mode");
    expect(切替).toHaveAttribute("aria-label", "Markdownソースに切り替える");
    expect(切替).toHaveAttribute("data-tip", "Markdownソースに切り替える");
    // **見える文字は持たない**
    expect(切替.textContent).toBe("");
    expect(切替.querySelector("svg")).not.toBeNull();
  });

  /**
   * どの印が出ているか。
   *
   * **印は `glyphs.tsx` の手書き SVG なので、`path` の形で見分ける**——
   * `FolderBrowser.test.tsx` が山形の向きを同じやり方で見ている。
   */
  function 印の名前(ボタン: HTMLElement) {
    const svg = ボタン.querySelector("svg");
    if (svg === null) return "無い";
    // **目だけが瞳の丸を持つ**
    if (svg.querySelector("circle") !== null) return "目";
    const d = svg.querySelector("path")?.getAttribute("d") ?? "";
    if (d.startsWith("M16.5")) return "ペン";
    if (d.startsWith("m9 7")) return "山形";
    return "不明";
  }

  it("トグルの印は、行き先ごとに変わる", async () => {
    /*
      **3状態それぞれに印を持たせる**（`DESIGN.md` §39.6）。文字を落としておきながら
      絵を片方にしか置かないと、**押すまで行き先が読めない**——§39.6 が
      ターミナルトグルで一度踏んで訂正した穴で、ここも直前まで**狭い窓では
      3状態とも同じ山形**を出していた。
    */
    serve(content("# 計画"));
    show();
    const 切替 = await screen.findByTestId("file-toggle-mode");

    expect(切替).toHaveAttribute("aria-label", "Markdownソースに切り替える");
    expect(印の名前(切替)).toBe("山形");

    await userEvent.click(切替);
    expect(切替).toHaveAttribute("aria-label", "ブロック編集に切り替える");
    expect(印の名前(切替)).toBe("目");
  });

  it("書けないファイルの印は、ペンにしない", async () => {
    /*
      **保存できないのにペンを出すと嘘になる**——`切替の言葉` が「編集する」と
      言わないのと同じ理由である。
    */
    serve({ ...content("# 計画"), writable: false });
    show();
    const 切替 = await screen.findByTestId("file-toggle-mode");
    expect(切替).toHaveAttribute("aria-label", "生テキスト");
    expect(印の名前(切替)).toBe("山形");
  });
});

/**
 * 編集して保存する（`ファイルビュアにエディタ機能を追加` 設計§7・§8）。
 *
 * **この段のエディタは素の `textarea`** で、色付けも行番号も入っていない。
 * それでも**「編集して保存できる」状態として単独で成立している**ことを、ここで固定する。
 */
describe("編集と保存", () => {
  const コード = `${ROOT}/src/index.ts`;

  /** 読む口と書く口の両方に答える。**書く側は `PUT` で来る** */
  function 読み書き(text: string, 書いた?: () => Response) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "PUT") {
          return 書いた
            ? 書いた()
            : new Response(
                JSON.stringify({ path: コード, bytes: 3, stamp: "あと" }),
                { status: 200 },
              );
        }
        return new Response(
          JSON.stringify({
            path: コード,
            text,
            truncated: false,
            bytes: text.length,
            stamp: "まえ",
            // **書ける場所のファイルとして返す**（設計§8）。製品側は付いていなければ
            // 「書けない」に倒れる——この束は「編集して保存する」話なので、書ける側で置く
            writable: true,
          }),
          { status: 200 },
        );
      }),
    );
  }

  beforeEach(() => {
    globalThis.localStorage.clear();
  });

  it("打った中身が保存でき、書きかけは消える", async () => {
    読み書き("あ");
    render(<Viewer host="local" root={ROOT} path={コード} />);

    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.clear(欄);
    await userEvent.type(欄, "いろは");

    await userEvent.click(screen.getByTestId("file-save"));

    await waitFor(() => {
      expect(screen.getByTestId("file-save")).toBeDisabled();
    });
    // **成功したときだけ捨てる**（設計§7-3）
    await waitFor(() => {
      expect(readEdit("local", コード, null)).toBeNull();
    });
  });

  /**
   * 探した直後に保存しても壊れない（`ファイルビュアにエディタ機能を追加` テスト計画 7-3）。
   *
   * **当たりは `setSelectionRange` で示している**ので、保存の瞬間に選択が動いても
   * **保存そのものには関わらない**——保存が読むのは値であって選択ではない。
   */
  it("探した直後でも、保存は効く", async () => {
    読み書き("あかあお");
    render(<Viewer host="local" root={ROOT} path={コード} />);

    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.type(欄, "あか");

    // 探して当たりを選択させる
    await userEvent.click(screen.getByTestId("file-find-open"));
    await userEvent.type(screen.getByTestId("file-find-input"), "あか");
    await waitFor(() => {
      expect(screen.getByTestId("file-find-count")).toHaveTextContent("1 / 2");
    });

    await userEvent.click(screen.getByTestId("file-save"));

    await waitFor(() => {
      expect(screen.getByTestId("file-save")).toBeDisabled();
    });
    await waitFor(() => {
      expect(readEdit("local", コード, null)).toBeNull();
    });
  });

  it("保存が断られても、書きかけは捨てない", async () => {
    /*
      **捨てると、断られた瞬間に打った文が消える**（設計§8-4）——直せるはずのものが
      直せなくなる。「許可されていない場所」も「他所で書き換えられていた」も、
      **人が次の手を打てる**種類の断りである。
    */
    読み書き("あ", () => new Response("許可されていない場所です", { status: 403 }));
    render(<Viewer host="local" root={ROOT} path={コード} />);

    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.type(欄, "い");
    await userEvent.click(screen.getByTestId("file-save"));

    expect(await screen.findByTestId("file-save-error")).toHaveTextContent(
      "許可されていない場所です",
    );
    // **打った文はそのまま残っている**
    expect(screen.getByTestId("file-editor")).toHaveValue("あい");
  });

  it("前の書きかけが残っていたら、そう言って捨てる道を出す", async () => {
    // **黙って戻さない**（設計§7-4）。ディスクの中身と違うものを見ていると気づけない
    putEdit("local", コード, "前の続き", null);
    読み書き("ディスクの中身");
    render(<Viewer host="local" root={ROOT} path={コード} />);

    expect(await screen.findByTestId("file-unsaved")).toBeInTheDocument();
    expect(screen.getByTestId("file-editor")).toHaveValue("前の続き");

    await userEvent.click(screen.getByTestId("file-discard"));

    expect(screen.getByTestId("file-editor")).toHaveValue("ディスクの中身");
    expect(screen.queryByTestId("file-unsaved")).toBeNull();
    expect(readEdit("local", コード, null)).toBeNull();
  });

  it("触っていなければ保存は押せない", async () => {
    読み書き("あ");
    render(<Viewer host="local" root={ROOT} path={コード} />);
    await screen.findByTestId("file-editor");

    expect(screen.getByTestId("file-save")).toBeDisabled();
  });

  /*
    ここから下は、**書きかけが消える9本の経路**（設計§7-3）を確かめる。

    **9本は同じ1つの根から来ている**——「まとめて書く」と決めたのに、**まとめた途中で
    離れるときに確定させていない**こと。だから**代表1本で全部を覆える**。
    タブの ✕ ／ 列ごと ✕ ／ 読めなかったタブの除去 ／ PJT を移る ／ 別ファイルを選ぶ ／
    タブ帯で別タブ ／ `path` 変化での state リセット ／ 版の切替による読み直し——
    **どれも「この器が消える」か「鍵が変わる」のどちらか**である。

    9本目（ブラウザのタブを閉じる）だけは器が消えないので、`pagehide` で別に確かめる。
  */

  it("窓の内側で離れても、打ったぶんは残る", async () => {
    読み書き("あ");
    const { unmount } = render(<Viewer host="local" root={ROOT} path={コード} />);

    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.type(欄, "い");
    // **まとめる窓（300ms）の内側で消える。** 確定させていなければ、ここで失われる
    unmount();

    expect(readEdit("local", コード, null)).toBe("あい");
  });

  it("ブラウザのタブを閉じるときも、打ったぶんは残る", async () => {
    // **`beforeunload` ではなく `pagehide`**——前者はモバイルで発火しないことがある
    読み書き("あ");
    render(<Viewer host="local" root={ROOT} path={コード} />);

    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.type(欄, "い");
    act(() => {
      globalThis.dispatchEvent(new Event("pagehide"));
    });

    expect(readEdit("local", コード, null)).toBe("あい");
  });

  it("別のファイルへ移るとき、古いほうの鍵へ確定する", async () => {
    /*
      **新しい鍵へ書くと、別のファイルの書きかけとして現れる**——最も気づきにくい
      壊れ方である。確定は「離れる側」の鍵で行わなければならない。
    */
    const ほか = `${ROOT}/src/other.ts`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const 相手 = new URL(url, "http://x").searchParams.get("path") ?? "";
        const text = 相手 === コード ? "あ" : "ほか";
        return new Response(
          JSON.stringify({
            path: 相手,
            text,
            truncated: false,
            bytes: text.length,
            stamp: "まえ",
            writable: true,
          }),
          { status: 200 },
        );
      }),
    );
    const { rerender } = render(<Viewer host="local" root={ROOT} path={コード} />);

    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.type(欄, "い");
    rerender(<Viewer host="local" root={ROOT} path={ほか} />);
    await waitFor(() => {
      expect(screen.getByTestId("file-editor")).toHaveValue("ほか");
    });

    expect(readEdit("local", コード, null)).toBe("あい");
    // **移った先を汚していない**
    expect(readEdit("local", ほか, null)).toBeNull();
  });

  it("保存に成功したあと、窓に残っていたぶんが書き戻らない", async () => {
    /*
      写す予定を取り消さないと、**窓の内側で保存したときに直後の書き出しが走り、
      捨てたはずの書きかけが復活する。** 次に開いた人は「未保存の変更があります」を
      見るが、中身はディスクと同じ——**戻す意味の無い復元**になる。
    */
    読み書き("あ");
    render(<Viewer host="local" root={ROOT} path={コード} />);

    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.type(欄, "い");
    await userEvent.click(screen.getByTestId("file-save"));
    await waitFor(() => {
      expect(screen.getByTestId("file-save")).toBeDisabled();
    });

    // まとめる窓を跨いでも、書き戻っていない
    await new Promise((resolve) => setTimeout(resolve, WRITE_DEBOUNCE_MS + 60));
    expect(readEdit("local", コード, null)).toBeNull();
  });

  it("切れている中身は編集面に出さず、保存の入口も出さない", async () => {
    /*
      **一部しか読んでいないものを書くと、ファイルを切り詰めて上書きする**（設計§9）。

      **仕様変更（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§10-2）。**
      一括で読む線（3 MB）を超えたファイルは、サーバが先頭の窓だけを `truncated: true` で
      返すようになった。前は「編集面は出るが保存が押せない」を見ていたが、いまは
      **窓で読む面（読むだけ）に出て、編集面も保存の入口も出さない**——書き戻させない
      という狙いは強くなる。`writable: true` を渡しても（古いサーバの答えを真似ても）同じ。
    */
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              path: コード,
              text: "先頭だけ",
              truncated: true,
              writable: true,
              bytes: 9999,
              stamp: "まえ",
            }),
            { status: 200 },
          ),
      ),
    );
    render(<Viewer host="local" root={ROOT} path={コード} />);

    expect(await screen.findByTestId("file-window-text")).toHaveTextContent("先頭だけ");
    expect(screen.queryByTestId("file-editor")).toBeNull();
    expect(screen.queryByTestId("file-save")).toBeNull();
  });

  it("印が無ければ保存させない", async () => {
    /*
      **古い PC は印を付けてこない**（設計§8-3）。省いたまま書けると、
      **他所の書き換えを黙って踏み潰す道**が残る。
    */
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              path: コード,
              text: "あ",
              truncated: false,
              writable: true,
              bytes: 1,
            }),
            { status: 200 },
          ),
      ),
    );
    render(<Viewer host="local" root={ROOT} path={コード} />);

    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.type(欄, "い");

    expect(screen.getByTestId("file-save")).toBeDisabled();
  });

  it("ブロック編集にも保存を出し、未変更なら無効にする", async () => {
    読み書き("# 計画");
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/計画.md`} />);
    await waitFor(() => {
      expect(screen.queryByRole("alert")?.textContent).toBeUndefined();
      expect(screen.getByTestId("file-markdown-editor")).toBeInTheDocument();
    });
    expect(screen.getByTestId("file-save")).toBeDisabled();
  });

  it("HTMLプレビューには保存を出さない", async () => {
    読み書き("<h1>計画</h1>");
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/計画.html`} />);
    await screen.findByTestId("file-frame");
    expect(screen.queryByTestId("file-save")).toBeNull();
  });
});

/**
 * 失敗と競合の見せ方（`ファイルビュアにエディタ機能を追加` 設計§8）。
 *
 * **断って終わりにしない。** 競合したときに選べないと、利用者は編集を手で写すしかない。
 */
describe("失敗と競合の見せ方", () => {
  const コード = `${ROOT}/src/index.ts`;

  /**
   * 読む口と書く口に答える。**読むたびに違う中身を返せる**——競合は
   * 「読んでから保存するまでにディスクが変わった」場面なので、
   * **変わらない材料では作れない。**
   */
  function 競合する(order: { 読み: string[]; 書き: Response[] }) {
    let 読んだ = 0;
    let 書いた = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "PUT") {
          const r = order.書き[Math.min(書いた, order.書き.length - 1)];
          書いた += 1;
          return r.clone();
        }
        const text = order.読み[Math.min(読んだ, order.読み.length - 1)] ?? "";
        読んだ += 1;
        return new Response(
          JSON.stringify({
            path: コード,
            text,
            truncated: false,
            bytes: text.length,
            stamp: `印${読んだ}`,
            writable: true,
          }),
          { status: 200 },
        );
      }),
    );
  }

  const 断る = (status: number, 文: string) => new Response(文, { status });
  const 書けた = () =>
    new Response(JSON.stringify({ path: コード, bytes: 4, stamp: "あと" }), {
      status: 200,
    });

  beforeEach(() => {
    globalThis.localStorage.clear();
  });

  async function 打って保存() {
    render(<Viewer host="local" root={ROOT} path={コード} />);
    const 欄 = await screen.findByTestId("file-editor");
    await userEvent.type(欄, "い");
    await userEvent.click(screen.getByTestId("file-save"));
    return 欄;
  }

  it("競合したら、読み直すと上書きするの2つが出る", async () => {
    競合する({ 読み: ["あ"], 書き: [断る(409, "他所で書き換えられています")] });
    await 打って保存();

    expect(await screen.findByTestId("file-conflict-choice")).toBeInTheDocument();
    expect(screen.getByTestId("file-reload")).toBeInTheDocument();
    expect(screen.getByTestId("file-overwrite")).toBeInTheDocument();
  });

  it("競合でない断りでは、2つの道を出さない", async () => {
    /*
      **押せて何も起きないものを置かない。** 許可の外や権限では、読み直しても
      上書きしても通らない——出すと「壊れている」と見分けが付かなくなる。
    */
    競合する({ 読み: ["あ"], 書き: [断る(403, "保存を許可した場所の外です")] });
    await 打って保存();

    expect(await screen.findByTestId("file-save-error")).toBeInTheDocument();
    expect(screen.queryByTestId("file-conflict-choice")).toBeNull();
  });

  it("読み直すと、ディスクの中身に戻って書きかけが消える", async () => {
    競合する({
      読み: ["あ", "ほかの人が書いた"],
      書き: [断る(409, "他所で書き換えられています")],
    });
    await 打って保存();
    await userEvent.click(await screen.findByTestId("file-reload"));

    await waitFor(() => {
      expect(screen.getByTestId("file-editor")).toHaveValue("ほかの人が書いた");
    });
    expect(screen.queryByTestId("file-conflict-choice")).toBeNull();
    expect(readEdit("local", コード, null)).toBeNull();
  });

  it("上書きすると、印を取り直して書きかけがディスクへ入る", async () => {
    /*
      **中身は書きかけのまま、印だけ新しくする**（設計§8-3）。読み直しを経由して
      書きかけを消すと、直そうとした文が消える。
    */
    競合する({
      読み: ["あ", "ほかの人が書いた"],
      書き: [断る(409, "他所で書き換えられています"), 書けた()],
    });
    await 打って保存();
    await userEvent.click(await screen.findByTestId("file-overwrite"));

    await waitFor(() => {
      expect(screen.queryByTestId("file-conflict-choice")).toBeNull();
    });
    // **打った文がそのまま入る**（読み直した中身に置き換わらない）
    expect(screen.getByTestId("file-editor")).toHaveValue("あい");
    expect(readEdit("local", コード, null)).toBeNull();
  });

  it("上書きしている間にまた変わっていたら、また断られる", async () => {
    /*
      **黙って通さない。** 印を取り直す間にも他所が書きうるので、
      2度目の断りを飲み込むと「上書きすると必ず勝つ」になる。
    */
    競合する({
      読み: ["あ", "1回目", "2回目"],
      書き: [
        断る(409, "他所で書き換えられています"),
        断る(409, "また書き換えられています"),
      ],
    });
    await 打って保存();
    await userEvent.click(await screen.findByTestId("file-overwrite"));

    await waitFor(() => {
      expect(screen.getByTestId("file-save-error")).toHaveTextContent(
        "また書き換えられています",
      );
    });
    // **道は出たままである**（もう一度選べる）
    expect(screen.getByTestId("file-conflict-choice")).toBeInTheDocument();
    // **書きかけは消えていない**（設計§8-4）
    expect(screen.getByTestId("file-editor")).toHaveValue("あい");
  });

  it("断り文の改行が、表示でも保たれる", async () => {
    /*
      **サーバは「どこなら書けるか」「どう足すか」を改行で3段に分けて返す。**
      HTML の既定では改行が空白に潰れるので、**決めた効き目が表示で失われる。**

      **「文字列が含まれる」だけの検査にしない**——潰れていても通ってしまう。
      **器が改行を保つ指定を持っていること**まで見る。
    */
    const 断り = "x は、保存を許可した場所の外です。\n\nいま許可されている場所：\n  /dev/app";
    競合する({ 読み: ["あ"], 書き: [断る403(断り)] });
    await 打って保存();

    const 欄 = await screen.findByTestId("file-save-error");
    expect(欄).toHaveClass("whitespace-pre-line");
    // 改行そのものが本文に残っている（潰す指定なら、見た目だけでなく意味も失う）
    expect(欄.textContent).toContain("\n");
  });

  function 断る403(文: string) {
    return new Response(文, { status: 403 });
  }

  it("書けない場所のファイルは、打てる姿で出さない", async () => {
    /*
      **打てるのに保存できないのは「押せて何も起きない」と同じ形**である
      （`DESIGN.md` の原則）。**読み取り専用の生テキスト**で出す。
    */
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              path: コード,
              text: "よそのファイル",
              truncated: false,
              bytes: 7,
              stamp: "まえ",
              writable: false,
            }),
            { status: 200 },
          ),
      ),
    );
    render(<Viewer host="local" root={ROOT} path={コード} />);

    expect(await screen.findByTestId("file-raw")).toHaveTextContent(
      "よそのファイル",
    );
    expect(screen.queryByTestId("file-editor")).toBeNull();
    expect(screen.queryByTestId("file-save")).toBeNull();
  });

  it("書けなくても、ソースは読める", async () => {
    /*
      **トグルを消さない。** 消すと、このイシュー以前にできていた
      「整形を外して中を見る」を取り上げることになる。**行き先が読み取り専用になるだけ。**
    */
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              path: `${ROOT}/計画.md`,
              text: "# 計画",
              truncated: false,
              bytes: 6,
              stamp: "まえ",
              writable: false,
            }),
            { status: 200 },
          ),
      ),
    );
    render(<Viewer host="local" root={ROOT} path={`${ROOT}/計画.md`} />);

    const 切替 = await screen.findByTestId("file-toggle-mode");
    // **「編集する」とは言わない**（嘘になる）
    expect(切替).toHaveAttribute("aria-label", "生テキスト");
    await userEvent.click(切替);

    expect(await screen.findByTestId("file-raw")).toHaveTextContent("# 計画");
    expect(screen.queryByTestId("file-editor")).toBeNull();
  });
});

/**
 * 大きいファイル（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§10-2）。
 *
 * サーバは一括で読む線（3 MB）を超えたファイルに**先頭の窓だけ**を `truncated: true` で返し、
 * 設定の上限を超えたものは 413 で断る。ここでは、画面がその答えを**どの面に出すか**と、
 * **断られたときにどこを押せばよいかまで言うか**を見る。
 */
describe("大きいファイル（窓で読む面と上限の導線）", () => {
  const MIB = 1024 * 1024;
  const 元の設定 = useSettingsStore.getState().settings;
  const 元の読み込み中 = useSettingsStore.getState().loading;

  /**
   * 上限の一式を置く。**読み込み中ではない状態にする**——大きい HTML ／ SVG は設定が
   * 届くまで描き分けを決めない（コードレビュー対応 2026-11-23 対応6）ので、置かないと
   * 「読み込み中…」のままになる
   */
  function 上限を置く(overrides: Partial<FileViewSettings> = {}, loading = false) {
    useSettingsStore.setState({
      settings: { ...settingsFixture(), file_view: fileViewFixture(overrides) },
      loading,
    });
  }

  beforeEach(() => {
    上限を置く();
  });

  afterEach(() => {
    useSettingsStore.setState({ settings: 元の設定, loading: 元の読み込み中 });
  });

  const encoder = new TextEncoder();
  const バイト数 = (text: string) => encoder.encode(text).length;

  /**
   * 先頭の窓だけを返すサーバ。窓読み（`as=range`）は、末尾の窓（`tail`）を頼まれたらそれを、
   * それ以外は「テキストではない」（415）で断る——**読み足しが止まる**ので、並びが決まる。
   */
  function 大きいのを出す(path: string, opts: { bytes: number; head?: string; tail?: string; status?: number; body?: string }) {
    const head = opts.head ?? "先頭の行\n";
    const tail = opts.tail ?? "末尾の行\n";
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input, "http://test");
        calls.push(url.pathname + url.search);
        if (url.pathname === "/api/settings") {
          return new Response(JSON.stringify(useSettingsStore.getState().settings), { status: 200 });
        }
        if (opts.status !== undefined) {
          return new Response(opts.body ?? "断りました", { status: opts.status });
        }
        if (url.searchParams.get("as") === "range") {
          const offset = Number(url.searchParams.get("offset"));
          const 窓 = useSettingsStore.getState().settings.file_view.window_bytes;
          if (offset >= opts.bytes - 窓) {
            const start = opts.bytes - バイト数(tail);
            return new Response(
              JSON.stringify({ path, start, end: opts.bytes, bytes: opts.bytes, text: tail, stamp: "s", at_line_start: true }),
              { status: 200 },
            );
          }
          return new Response(`${path} の ${offset} バイト目からはテキストではありません`, { status: 415 });
        }
        return new Response(
          JSON.stringify({ path, text: head, truncated: true, bytes: opts.bytes, writable: false, stamp: "s" }),
          { status: 200 },
        );
      }),
    );
    return calls;
  }

  describe("描き分け", () => {
    it("天井以下の大きい HTML は箱で描き、生テキストへ切り替えると窓で読む面になる", async () => {
      const path = `${ROOT}/まとめ.html`;
      大きいのを出す(path, { bytes: 5 * MIB });
      show(path);

      expect(await screen.findByTestId("file-frame")).toHaveAttribute("src", previewUrl("local", path, "s"));
      // **描いた形は全部届いているので「途中まで」とは言わない**
      expect(screen.queryByTestId("file-truncated")).toBeNull();
      const 切替 = screen.getByTestId("file-toggle-mode");
      expect(切替).toHaveAttribute("aria-label", "生テキストで見る");
      expect(screen.getByTestId("file-open-tab")).toBeInTheDocument();

      await userEvent.click(切替);
      expect(await screen.findByTestId("file-window-text")).toHaveTextContent("先頭の行");
      expect(screen.getByTestId("file-toggle-mode")).toHaveAttribute("aria-label", "描いた形で見る");
      expect(screen.getByTestId("file-truncated")).toBeInTheDocument();
    });

    it("設定の読み込み中に天井以下の大きい HTML が届いても、どちらの面も出さずに待つ", async () => {
      // コードレビュー対応 2026-11-23 対応6。暫定の天井で決めると、一瞬だけ窓で読む面が出る。
      // 読み込み中の天井は本物と同じ暫定の値（ストアの FALLBACK と同じ 3 MiB）にする——
      // 見本の 32 MiB のままだと、待たなくても箱で描けてしまい、待つ守りを確かめられない
      上限を置く({ preview_max_bytes: 3 * MIB }, true);
      const path = `${ROOT}/まとめ.html`;
      大きいのを出す(path, { bytes: 5 * MIB });
      show(path);

      expect(await screen.findByTestId("file-settings-wait")).toHaveTextContent("読み込み中…");
      expect(screen.queryByTestId("file-frame")).toBeNull();
      expect(screen.queryByTestId("file-window")).toBeNull();
      expect(screen.queryByTestId("file-toggle-mode")).toBeNull();
      expect(screen.queryByTestId("file-open-tab")).toBeNull();
      // 「生テキストで少しずつ読んでいます」はまだ言わない（箱で描くかが決まっていない）
      expect(screen.queryByTestId("file-truncated")).toBeNull();
    });

    it("設定が届いたら箱で描き、窓で読む面を一度も出さない", async () => {
      上限を置く({}, true);
      const path = `${ROOT}/まとめ.html`;
      大きいのを出す(path, { bytes: 5 * MIB });
      let 窓で読む面が出た = false;
      const observer = new MutationObserver(() => {
        if (document.querySelector('[data-testid="file-window"]') !== null) {
          窓で読む面が出た = true;
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      try {
        show(path);
        await screen.findByTestId("file-settings-wait");
        act(() => {
          useSettingsStore.setState({ loading: false });
        });
        expect(await screen.findByTestId("file-frame")).toBeInTheDocument();
        expect(screen.queryByTestId("file-settings-wait")).toBeNull();
        expect(窓で読む面が出た).toBe(false);
      } finally {
        observer.disconnect();
      }
    });

    it("設定の読み込みに失敗したら既定の値で描き分ける", async () => {
      // 失敗しても `loading` は false になり、暫定の値（天井 3 MB）で決める。待ち続けない
      上限を置く({ preview_max_bytes: 3 * MIB });
      const path = `${ROOT}/まとめ.html`;
      大きいのを出す(path, { bytes: 5 * MIB });
      show(path);

      expect(await screen.findByTestId("file-window-text")).toHaveTextContent("先頭の行");
      expect(screen.queryByTestId("file-settings-wait")).toBeNull();
    });

    it("HTML でない大きいファイルは設定を待たない", async () => {
      上限を置く({}, true);
      const path = `${ROOT}/計画.md`;
      大きいのを出す(path, { bytes: 4 * MIB });
      show(path);

      expect(await screen.findByTestId("file-window-text")).toHaveTextContent("先頭の行");
      expect(screen.queryByTestId("file-settings-wait")).toBeNull();
    });

    it("天井を超えた HTML は窓で読む面だけで、切替もブラウザで開くも出さない", async () => {
      const path = `${ROOT}/まとめ.html`;
      大きいのを出す(path, { bytes: 40 * MIB });
      show(path);

      expect(await screen.findByTestId("file-window-text")).toHaveTextContent("先頭の行");
      expect(screen.queryByTestId("file-frame")).toBeNull();
      // **押して何も変わらないもの・押せて断られるだけのものを置かない**
      expect(screen.queryByTestId("file-toggle-mode")).toBeNull();
      expect(screen.queryByTestId("file-open-tab")).toBeNull();
    });

    it.each([
      ["Markdown", "計画.md"],
      ["テキスト", "app.log"],
    ])("大きい%sは窓で読む面に出し、整形・編集・保存を出さない", async (_label, name) => {
      const path = `${ROOT}/${name}`;
      大きいのを出す(path, { bytes: 4 * MIB });
      show(path);

      expect(await screen.findByTestId("file-window-text")).toHaveTextContent("先頭の行");
      expect(screen.queryByTestId("file-toggle-mode")).toBeNull();
      expect(screen.queryByTestId("file-save")).toBeNull();
      expect(screen.queryByTestId("file-heavy")).toBeNull();
      expect(screen.queryByTestId("file-markdown")).toBeNull();
      expect(screen.queryByTestId("file-editor")).toBeNull();
      expect(screen.getByTestId("file-truncated")).toHaveTextContent(
        "このファイルは大きいので（4.0 MB）、生テキストで少しずつ読んでいます。整形と編集はできません。",
      );
      // 天井（32 MB）以下なら「ブラウザで開く」は押せる
      expect(screen.getByTestId("file-open-tab")).toBeInTheDocument();
    });
  });

  describe("上限で断られたときの導線", () => {
    it("変えてよい人には、いまの上限と設定のカードへの導線を出し、設定を読み直す", async () => {
      const path = `${ROOT}/大きい.log`;
      const calls = 大きいのを出す(path, { bytes: 0, status: 413, body: "大きい.log は 6.0 GB で、上限の 5.0 GB を超えています" });
      show(path);

      expect(await screen.findByTestId("file-error")).toHaveTextContent("上限の 5.0 GB を超えています");
      expect(screen.getByTestId("file-limit-hint")).toHaveTextContent("設定の『ファイル閲覧の上限』から変えられます（いま 5 GB）。");
      expect(screen.getByTestId("file-limit-open-settings")).toHaveAttribute("href", "/settings#file-view-limit");
      // **「いま {上限}」を古い値で出さない**——413 を受けたら設定を1回読み直す
      await waitFor(() => expect(calls.filter((c) => c === "/api/settings")).toHaveLength(1));
    });

    it("サーバモードで管理者でない人には、誰が決めているかを言い、導線を出さない", async () => {
      上限を置く({ editable: false, via_server: true, max_bytes: 3 * MIB });
      const path = `${ROOT}/大きい.log`;
      大きいのを出す(path, { bytes: 0, status: 413 });
      show(path);

      expect(await screen.findByTestId("file-limit-hint")).toHaveTextContent(
        "上限はサーバの管理者が決めています（いま 3 MB）。管理者に上げてもらってください。",
      );
      expect(screen.queryByTestId("file-limit-open-settings")).toBeNull();
    });

    it("ローカルで変えられない人（LAN の向こう）には、この PC のブラウザからだけと言う", async () => {
      上限を置く({ editable: false, via_server: false });
      const path = `${ROOT}/大きい.log`;
      大きいのを出す(path, { bytes: 0, status: 413 });
      show(path);

      expect(await screen.findByTestId("file-limit-hint")).toHaveTextContent(
        "上限はこの PC のブラウザ（127.0.0.1）からだけ変えられます（いま 5 GB）。",
      );
      expect(screen.queryByTestId("file-limit-open-settings")).toBeNull();
    });

    it("設定がまだ読めていなければ（古いサーバ）、導線だけを出す", async () => {
      上限を置く({ choices: [] });
      const path = `${ROOT}/大きい.log`;
      大きいのを出す(path, { bytes: 0, status: 413 });
      show(path);

      expect(await screen.findByTestId("file-limit-hint")).toHaveTextContent("設定の『ファイル閲覧の上限』から変えられます。");
      expect(screen.getByTestId("file-limit-open-settings")).toBeInTheDocument();
    });

    it("古い PC の断り（501）には、導線を出さない", async () => {
      const path = `${ROOT}/大きい.log`;
      大きいのを出す(path, { bytes: 0, status: 501, body: "この PC のセッションホストは版が古いので、3.0 MB より大きいファイルは開けません" });
      show(path);

      expect(await screen.findByTestId("file-error")).toHaveTextContent("版が古いので");
      expect(screen.queryByTestId("file-limit-hint")).toBeNull();
    });

    it("画像の断り（413）には、導線を出さない（画像は別の上限で、この設定では変わらない）", async () => {
      const path = `${ROOT}/大きい.png`;
      const calls = 大きいのを出す(path, { bytes: 0, status: 413, body: "画像が大きすぎます" });
      show(path);

      expect(await screen.findByTestId("file-error")).toHaveTextContent("画像が大きすぎます");
      expect(screen.queryByTestId("file-limit-hint")).toBeNull();
      expect(calls.filter((c) => c === "/api/settings")).toHaveLength(0);
    });
  });

  describe("探す", () => {
    it("読み込んだ範囲だけを探し、窓が入れ替わったら探し直す。帯の字は当たりに数えない", async () => {
      const path = `${ROOT}/大きい.log`;
      大きいのを出す(path, { bytes: 4 * MIB, tail: "末尾にだけある語\n" });
      show(path);
      await screen.findByTestId("file-window-text");

      await userEvent.click(await screen.findByTestId("file-find-open"));
      const 入力 = screen.getByTestId("file-find-input");
      await userEvent.type(入力, "末尾にだけ");
      await waitFor(() => expect(screen.getByTestId("file-find-count")).toHaveTextContent("見つかりません"));

      await userEvent.click(screen.getByTestId("file-window-end"));
      expect(await screen.findByTestId("file-window-text")).toHaveTextContent("末尾にだけある語");
      // **窓の世代が変わったので探し直した**（探す窓は打ち直していない）
      await waitFor(() => expect(screen.getByTestId("file-find-count")).toHaveTextContent("1 / 1"));

      // 帯の字（`data-file-find-skip`）は当たりに数えない
      await userEvent.clear(入力);
      await userEvent.type(入力, "末尾へ");
      await waitFor(() => expect(screen.getByTestId("file-find-count")).toHaveTextContent("見つかりません"));
    });
  });
});
