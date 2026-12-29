/**
 * 一覧のコピー（設計「フォルダとファイル一覧のコピーボタンが効かない」§5）。
 *
 * **写せなかったときの側を見る。** 写せたときは既存の2本
 * （`useFilesParts.test.tsx` ／ `ProjectAdd.test.tsx`）が見ているが、
 * **写せなかったときは単体も E2E も1本も無かった**——それがこのイシューの症状
 * そのもので、スマホでは値を手に入れる手段が1つも残らなかった。
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FolderBrowser, コピー表示を畳むまで } from "@/components/FolderBrowser/FolderBrowser";
import { FolderTree } from "@/components/FolderBrowser/FolderTree";
import { NameInput } from "@/components/FolderBrowser/parts";
import {
  putListing,
  readListing,
  resetListings,
} from "@/lib/folderListings";
import { 一覧を引き直す間隔 } from "@/lib/poll";
import { TOAST_LIFE_MS } from "@/stores/appNotices";

const ROOT = "/home/me/dev/app";

function listing(path: string, names: string[]) {
  return {
    path,
    entries: names.map((name) => ({
      name,
      kind: name.includes(".") ? ("file" as const) : ("dir" as const),
      is_project: false,
    })),
    truncated: false,
  };
}

beforeEach(() => {
  /**
   * **安全でないオリジンを、そのまま写した形。**
   *
   * `navigator.clipboard` は**存在しない**——「呼ぶと失敗する」のではなく居ない。
   * そして jsdom は `document.execCommand` も持たないので、**三層のうち①②が
   * どちらも使えず、逃げ道まで落ちる**。スマホで踏んでいるのと同じ形になる。
   */
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: undefined,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify(listing(ROOT, ["MyDocs", "計画.md"])), {
          status: 200,
        }),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function 置く() {
  render(<FolderBrowser host="local" start={ROOT} root={ROOT} />);
}

async function 行たち() {
  return await screen.findAllByTestId("folder-copy");
}

/**
 * その行のコピーの答え。**押す前は `null`**。
 *
 * ボタンは絵になったので（要件23・設計§8-3）、**押す前は字を1つも持たない**。
 * 「コピー」という字が出ているかで押す前かどうかを見ていた形は、ここで成立しなくなった
 * ——答えの有無で見る。**絵にしたのはボタンだけで、結果は字のまま**である。
 */
function 答え(ボタン: HTMLElement): string | null {
  return (
    ボタン.querySelector('[data-testid="folder-copy-state"]')?.textContent ??
    null
  );
}

/**
 * 結果が出るまで進める。**描画を1つ挟むのが肝**（項目5-b）。
 *
 * `copy` は `then` の中でさらに `requestAnimationFrame` を1つ挟んでいる——
 * **押し直しを目に見せるため**に、いったん消えた状態を1度描いてから出し直す。
 * マイクロタスクだけ流しても、まだ答えは出ていない。
 *
 * **`requestAnimationFrame` は偽物にしない。** 下のテストが偽物にするのは
 * `setTimeout` だけで、フレームは本物のまま待つ。
 */
async function 答えが出るまで() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>((done) => requestAnimationFrame(() => done()));
  });
}

/**
 * 出したものが引っ込むまで（項目5）。
 *
 * **`setTimeout` だけを偽物にする。** 一覧の読み込みは実タイマーで進むので、
 * 行を掴むところまでは本物のまま済ませ、**押す直前に切り替える**。
 */
describe("出したものが引っ込む", () => {
  it("成功は 4 秒で消える。その手前では、まだ出ている", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    });
    置く();
    const 行 = await 行たち();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(行[0]);
      await 答えが出るまで();
      expect(答え(行[0])).toBe("コピーしました");

      /*
        **手前と当日の両方を見る**（2026-09-08）。ここまで上（消えること）しか見て
        いなかったので、**うっかり 100ms にしても緑のまま**だった——短すぎる側は
        「押したのに何も出ない」に見えるので、症状としてはむしろ重い。
      */
      act(() => vi.advanceTimersByTime(コピー表示を畳むまで - 1));
      expect(答え(行[0])).toBe("コピーしました");

      act(() => vi.advanceTimersByTime(1));
      expect(答え(行[0])).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * **値そのものを見る。** 他のテストは定数を import して期待値に使うので、
   * **定数を書き換えると期待値ごと動いて緑のまま通る**。ここだけが数字を留める。
   *
   * トーストの7秒とは別物であることも同時に留める——揃えようとして戻されると、
   * 利用者の指定（4秒・2026-09-08）が黙って消える。
   */
  it("長さは 4 秒で、トーストの寿命とは別物である", () => {
    expect(コピー表示を畳むまで).toBe(4000);
    expect(コピー表示を畳むまで).toBeLessThan(TOAST_LIFE_MS);
  });

  it("失敗は時間では消えない——消えると逃げ道として使えない", async () => {
    // 既定の stub は写せない（`navigator.clipboard` が居ない）
    置く();
    const 行 = await 行たち();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(行[0]);
      await 答えが出るまで();
      expect(screen.getByTestId("folder-copy-failed")).toBeInTheDocument();

      // 成功と同じだけ待っても、**まだ在る**
      act(() => vi.advanceTimersByTime(コピー表示を畳むまで * 3));
      expect(screen.getByTestId("folder-copy-failed")).toBeInTheDocument();
      expect(screen.getByTestId("folder-copy-fallback")).toBeInTheDocument();

      // 消すのは人の手だけ
      fireEvent.click(screen.getByTestId("folder-copy-failed-dismiss"));
      expect(screen.queryByTestId("folder-copy-failed")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("同じ行を続けて押すと、いったん消えてから出直す", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    });
    置く();
    const 行 = await 行たち();

    fireEvent.click(行[0]);
    await 答えが出るまで();
    expect(答え(行[0])).toBe("コピーしました");

    // **押した瞬間に消える。** ここが消えないと、2回目が起きたことが目に見えない
    fireEvent.click(行[0]);
    expect(答え(行[0])).toBeNull();

    // そして出直す
    await 答えが出るまで();
    expect(答え(行[0])).toBe("コピーしました");
  });

  it("別の行を押すと、前のタイマーは新しい表示を消しに来ない", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    });
    置く();
    const 行 = await 行たち();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(行[0]);
      await 答えが出るまで();

      // 消える手前まで進めてから、別の行を押す
      act(() => vi.advanceTimersByTime(コピー表示を畳むまで - 1_000));
      fireEvent.click(行[1]);
      await 答えが出るまで();
      expect(答え(行[1])).toBe("コピーしました");

      // **前の行の期限を跨いでも、新しい表示は生きている**
      act(() => vi.advanceTimersByTime(2_000));
      expect(答え(行[1])).toBe("コピーしました");
    } finally {
      vi.useRealTimers();
    }
  });

  it("畳んでもタイマーは残らない", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    });
    const 画面 = render(<FolderBrowser host="local" start={ROOT} root={ROOT} />);
    const 行 = await screen.findAllByTestId("folder-copy");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(行[0]);
      await 答えが出るまで();
      画面.unmount();

      // **消えた画面へ向けて発火しない。** 落とし忘れるとここで警告か例外になる
      expect(() => act(() => vi.advanceTimersByTime(コピー表示を畳むまで * 2))).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("写せなかったとき", () => {
  it("値がパネルの上に出て、そこから取れる", async () => {
    置く();
    await userEvent.click((await 行たち())[0]);

    await waitFor(() =>
      expect(screen.getByTestId("folder-copy-failed")).toHaveTextContent(
        "コピーできません",
      ),
    );
    // **フォルダは末尾に `/`。** 逃げ道から取った値も、押して入る値と同じでなければ意味が無い
    expect(screen.getByTestId("folder-copy-fallback")).toHaveTextContent(
      "MyDocs/",
    );
  });

  it("値は選べる形で出る（指でなぞれば全体が取れる）", async () => {
    // **字で「選べます」と書くのではなく、選べる指定そのものを見る。**
    // スマホには `data-tip` を読む操作が無いので、ここが唯一の受け皿になる
    置く();
    await userEvent.click((await 行たち())[0]);

    await waitFor(() =>
      expect(screen.getByTestId("folder-copy-fallback")).toHaveClass(
        "select-all",
      ),
    );
  });

  it("押した行のボタンにも「コピーできません」と出る", async () => {
    置く();
    const 行 = await 行たち();
    await userEvent.click(行[0]);

    await waitFor(() => expect(答え(行[0])).toBe("コピーできません"));
    // 押していない行は手つかずのまま
    expect(答え(行[1])).toBeNull();
    // **絵は消えない。** 答えが出るのは押した行だけで、押す道は全部の行に在り続ける
    expect(行[1].querySelector("svg")).not.toBeNull();
  });

  it("別の行を押すと、前の行の答えは消える", async () => {
    // **答えは1組しか持たない**（設計§5）。覚え続けると上に何行も並び、
    // どれが最後に押したものか分からなくなる
    置く();
    const 行 = await 行たち();

    await userEvent.click(行[0]);
    await waitFor(() =>
      expect(screen.getByTestId("folder-copy-fallback")).toHaveTextContent(
        "MyDocs/",
      ),
    );

    await userEvent.click(行[1]);
    await waitFor(() =>
      expect(screen.getByTestId("folder-copy-fallback")).toHaveTextContent(
        "計画.md",
      ),
    );
    // 逃げ道は1つだけ。**前のぶんが残らない**
    expect(screen.getAllByTestId("folder-copy-fallback")).toHaveLength(1);
    expect(行[0]).not.toHaveTextContent("コピーできません");
  });

  it("次の行を押した瞬間に、前の答えは消える（返ってくるのを待たない）", async () => {
    // **待つと、押したのに前の行の値が出たままになる。**「1組だけ持つ」の意味は
    // 「最後に押したものだけが答え」なので、**押した瞬間**に前のぶんは無効になる。
    //
    // 答えが返るまでを自分で握らないと、この差は見えない——`waitFor` で待つと、
    // 消してから入れ直したのか、入れ替わっただけなのかが区別できない
    // 入れ物へ入れて渡す。素の変数だと、TS が「コールバックの中の代入」を
    // 見てくれず `null` のまま絞り込む
    const 待ち: { 返す?: () => void } = {};
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(
          () =>
            new Promise<void>((done) => {
              待ち.返す = done;
            }),
        ),
      },
    });

    置く();
    const 行 = await 行たち();

    await userEvent.click(行[0]);
    待ち.返す?.();
    await waitFor(() => expect(答え(行[0])).toBe("コピーしました"));

    // 2行目を押す。**まだ答えは返していない**
    await userEvent.click(行[1]);
    expect(答え(行[0])).toBeNull();
    expect(答え(行[1])).toBeNull();
  });

  it("押すまでは、逃げ道を出さない", async () => {
    置く();
    await 行たち();

    expect(screen.queryByTestId("folder-copy-failed")).toBeNull();
  });

  it("押しても階層は動かない", async () => {
    // 開く的とコピーの的は分けてある（設計§13）。逃げ道を足しても崩れていないこと
    置く();
    await userEvent.click((await 行たち())[0]);

    await waitFor(() =>
      expect(screen.getByTestId("folder-copy-failed")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("folder-browser")).toHaveAttribute(
      "data-path",
      ROOT,
    );
  });
});

describe("写せたとき", () => {
  it("逃げ道は出さず、押した行だけが「コピーしました」になる", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    });

    置く();
    const 行 = await 行たち();
    await userEvent.click(行[0]);

    await waitFor(() => expect(答え(行[0])).toBe("コピーしました"));
    // **写せたのに逃げ道が出ると、押せていないように見える**
    expect(screen.queryByTestId("folder-copy-failed")).toBeNull();
    expect(答え(行[1])).toBeNull();
  });
});

/**
 * 1つ上へ出る道（要件3・細かい修正 設計§8-2）。
 *
 * **既存の設計と正面から衝突する項目だった。** `ファイル設計§15` は「左パネルは
 * その枠のパスから始まり、**上へは出られない**——相対パスの基準が壊れるため」と
 * 決めている。**ルートで押せなくすれば基準は壊れない**ので、設計を覆さずに両立する。
 */
describe("1つ上へ", () => {
  it("パンくずの左に居て、起点では押せない", async () => {
    置く();
    await 行たち();

    const 上 = screen.getByTestId("folder-up");
    // **起点＝ルートなので、これより上へは出られない**
    expect(上).toBeDisabled();
    expect(上).toHaveAttribute("aria-label", "1つ上のフォルダへ");
    // 押せない理由を、押す前に読める形で出す
    // 押せないボタンはマウスの出来事を受けないので、理由は外側の箱が持つ
    expect(上.parentElement).toHaveAttribute("data-tip", "これより上へは出られません");
  });

  it("中へ入ると押せるようになり、押すと1つ上へ戻る", async () => {
    /*
      **既定のモックは、頼んだパスによらず起点を返す**（写せなかったときを見るための
      作りなので、階層は動かなくてよかった）。ここは階層が動くことそのものを見るので、
      **頼まれたパスをそのまま返す**形へ差し替える。
    */
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const 頼まれた =
          new URL(url, "http://x").searchParams.get("path") ?? ROOT;
        return new Response(
          JSON.stringify(listing(頼まれた, ["MyDocs", "計画.md"])),
          { status: 200 },
        );
      }),
    );
    置く();
    // `MyDocs` を開く（`folder-entry` の1つ目がフォルダ）
    const 行 = await screen.findAllByTestId("folder-entry");
    await userEvent.click(行[0]);

    await waitFor(() =>
      expect(screen.getByTestId("folder-browser")).toHaveAttribute(
        "data-path",
        `${ROOT}/MyDocs`,
      ),
    );

    const 上 = screen.getByTestId("folder-up");
    expect(上).not.toBeDisabled();
    // 行き先が押す前に読める（パンくずの末尾から2番目）
    expect(上.parentElement).toHaveAttribute("data-tip", "1つ上のフォルダへ");

    await userEvent.click(上);
    await waitFor(() =>
      expect(screen.getByTestId("folder-browser")).toHaveAttribute(
        "data-path",
        ROOT,
      ),
    );
  });

  it("印は文字ではなく図形で描いてある", async () => {
    置く();
    await 行たち();

    expect(screen.getByTestId("folder-up").querySelector("svg")).not.toBeNull();
    expect(screen.getByTestId("folder-up").textContent).toBe("");
  });

  it("パスの文字に紛れない太さで、軸のある矢印になっている", async () => {
    // **細い山形（`^`）は、パスの区切りや文字と見分けが付かなかった**（2026-09-05 の指定）。
    // ここはパンくずという**文字が並ぶ場所**なので、印の側が文字より強くないと読めない。
    //
    // 太さ3は `DESIGN.md` §18.2 の**記号型の下限**（グリッドの 1/8＝24 なら 3px）。
    置く();
    await 行たち();

    const svg = screen.getByTestId("folder-up").querySelector("svg");
    expect(svg?.getAttribute("stroke-width")).toBe("3");
    // **軸を必ず描く。** 矢じりだけにすると山形へ戻り、区別が消える
    const 線 = [...(svg?.querySelectorAll("path") ?? [])].map((p) =>
      p.getAttribute("d"),
    );
    expect(線).toHaveLength(2);
    expect(線.some((d) => d?.includes("V"))).toBe(true);
  });

  it("枠を持っていて、押せるものだと分かる", async () => {
    // 絵を強くするだけでは、**文字の隣に置いたときに「押せる」までは伝わらない**。
    // 既存の `outline` を使う——自前で枠を書くと、他のボタンと反応が揃わなくなる
    置く();
    await 行たち();

    // **`border` だけを見ないこと。** 基底が `border border-transparent` を持っているので、
    // どの variant でも当たってしまう（実際にこれで空振りした）。
    // `outline` だけが持つ `border-border` を見る
    expect(screen.getByTestId("folder-up").className).toContain("border-border");
  });
});

/**
 * コピーは絵になった（要件23・設計§8-3）。
 *
 * **絵にしたのはボタンだけで、結果ではない。** 結果まで絵にすると、成功と失敗が
 * 見分けられなくなる。
 */
describe("コピーの見た目", () => {
  it("押す前は絵だけで、字を持たない", async () => {
    置く();
    const 行 = await 行たち();

    expect(行[0].querySelector("svg")).not.toBeNull();
    expect(行[0].textContent).toBe("");
  });

  it("読み上げ名に、何をコピーするのかと基準が入っている", async () => {
    置く();
    const 行 = await 行たち();

    /*
      **絵だけになると、読み上げでは何をコピーするのか分からなくなる**（設計§8-3）。
      `data-tip` は指で触る画面では読めないので、**両方に持たせる**。
    */
    const 名前 = 行[0].getAttribute("aria-label") ?? "";
    expect(名前).toContain("パスをコピー");
    expect(名前).toContain("MyDocs/");
    expect(名前).toContain(`${ROOT} からの相対パス`);
  });
});

/**
 * 右クリックのメニュー（要件27・設計§8-4）。
 *
 * 中身はまず「絶対パスをコピー」だけ。**押した結果は行のコピーと同じ道を通す**ので、
 * 写せない環境の逃げ道（`folder-copy-fallback`）が右クリック経由でも出る。
 */
describe("右クリックのメニュー", () => {
  it("右クリックで開き、絶対パスをコピーできる", async () => {
    const 写した: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async (v: string) => void 写した.push(v)) },
    });

    置く();
    const 行 = await screen.findAllByTestId("folder-entry");
    expect(screen.queryByTestId("folder-menu")).toBeNull();

    await userEvent.pointer({ keys: "[MouseRight]", target: 行[0] });
    await userEvent.click(await screen.findByTestId("folder-menu-copy-abs"));

    // **絶対パス**（行のコピーは相対パスなので、値が違うことに意味がある）
    await waitFor(() => expect(写した).toEqual([`${ROOT}/MyDocs`]));
  });

  it("写せない環境でも、右クリック経由で逃げ道が出る", async () => {
    // 別の道を作ると、ここだけ逃げ道が出なくなる
    置く();
    const 行 = await screen.findAllByTestId("folder-entry");

    await userEvent.pointer({ keys: "[MouseRight]", target: 行[0] });
    await userEvent.click(await screen.findByTestId("folder-menu-copy-abs"));

    await waitFor(() =>
      expect(screen.getByTestId("folder-copy-fallback")).toHaveTextContent(
        `${ROOT}/MyDocs`,
      ),
    );
  });
});

/**
 * 名前が見切れたときに、全体を読む道（イシュー「ファイル一覧で名前に
 * マウスオーバーしたら全体を出す」）。
 *
 * # 道が2本あるのは、片方が指では効かないから
 *
 * 乗せたら出す指定はマウスのある環境でしか効かない。ところが**幅が狭くていちばん
 * 見切れるのはスマホ**なので、それだけだと**困っている側が救われない**。
 * だから**同じ名前を、長押しで開くメニューの見出しにも出している**。
 *
 * **ここで確かめられないこと**：乗せたときに実際に吹き出しが出るのはブラウザの既定の
 * 動作で、jsdom には無い。見張れるのは**指定が付いていて中身が正しいこと**まで。
 * 本物は実機で踏む（テスト計画フェーズ2）。
 */
describe("名前の全体を読む道", () => {
  it("名前に、全体が読める指定が付く", async () => {
    置く();
    const 行たち = await screen.findAllByTestId("folder-entry");

    // フォルダもファイルも。**見切れるのは種別を問わない**
    expect(行たち[0].querySelector('[data-tip-cut="MyDocs"]')).not.toBeNull();
    expect(行たち[1].querySelector('[data-tip-cut="計画.md"]')).not.toBeNull();
  });

  it("出すのは名前だけで、パスではない", async () => {
    // フルパスは同じ行のコピーが担っているので、役割を重ねない
    置く();
    const 行 = (await screen.findAllByTestId("folder-entry"))[0];
    const 名前 = 行.querySelector('[data-tip-cut="MyDocs"]');

    expect(名前).toHaveTextContent("MyDocs");
    expect(名前?.getAttribute("data-tip-cut")).not.toContain(ROOT);
  });

  it("長押し（右クリック）のメニューに、名前の全体が見出しとして出る", async () => {
    置く();
    const 行 = (await screen.findAllByTestId("folder-entry"))[0];

    await userEvent.pointer({ keys: "[MouseRight]", target: 行 });

    expect(await screen.findByTestId("folder-name-full")).toHaveTextContent(
      "MyDocs",
    );
  });

  it("見出しは押せない（選択肢に混ざっていない）", async () => {
    置く();
    await userEvent.pointer({
      keys: "[MouseRight]",
      target: (await screen.findAllByTestId("folder-entry"))[0],
    });

    const 見出し = await screen.findByTestId("folder-name-full");
    const 中身 = await screen.findByTestId("folder-menu");
    const 押せるもの = Array.from(中身.querySelectorAll('[role="menuitem"]'));

    // **見出しが押せるものの中に居ないこと**を、実際の並びで見る。
    // `role` を直接見るだけだと、空のときも通ってしまい何も見張れない
    expect(押せるもの).not.toContain(見出し);
    // フォルダの行なので、押せるのは「絶対パスをコピー」と「フォルダ名をコピー」の2つだけ。
    // `Label` を `Item` に取り替えると、ここが3つになって落ちる
    expect(押せるもの).toHaveLength(2);
  });

  it("見出しを足しても、コピーの道は今までどおり効く", async () => {
    置く();
    await userEvent.pointer({
      keys: "[MouseRight]",
      target: (await screen.findAllByTestId("folder-entry"))[0],
    });

    await userEvent.click(await screen.findByTestId("folder-menu-copy-abs"));

    await waitFor(() =>
      expect(screen.getByTestId("folder-copy-fallback")).toHaveTextContent(
        `${ROOT}/MyDocs`,
      ),
    );
  });
});

describe("ファイルの行は、ブラウザの新しいタブへ開けるリンク", () => {
  describe("姿", () => {
    it("onPickFile を渡さないと、ファイルの行はボタンで disabled のまま", async () => {
      置く();
      const 行 = (await screen.findAllByTestId("folder-entry"))[1];

      expect(行.tagName).toBe("BUTTON");
      expect(行).toBeDisabled();
    });
  });

  describe("周りを壊していない", () => {
    it("onPickFile が渡らない場面では出さない（ファイルを見る画面ではない）", async () => {
      置く();
      /*
        **狙うのはボタンではなく行そのもの。** `onPickFile` が無いファイルの行は
        `disabled` で `pointer-events: none` なので、ボタンを狙っても合図が1つも
        届かない（**メニューが開かず、何も確かめないまま通る**）。メニューを
        掛けてあるのは `li` のほうで、利用者が押す相手もそちらである。
      */
      const 行 = (await screen.findAllByTestId("folder-entry"))[1];
      const 器 = 行.closest("li");
      expect(器).not.toBeNull();

      await userEvent.pointer({ keys: "[MouseRight]", target: 器! });

      await screen.findByTestId("folder-menu-copy-abs");
      expect(screen.queryByTestId("folder-menu-open-tab")).toBeNull();
    });
  });
});

/**
 * リロードせずに新しくする（`サイドバーの一覧を、リロードせずに新しくする`）。
 *
 * **この一覧は「動くもの」を映している。** 渡す相手は claude で、こちらが見て
 * いる間にファイルを作り、名前を変え、消す。ところが作りは「開いた瞬間に1回
 * 引いて、あとは触らない」だったので、**いちばん変わってほしい場面で、いちばん
 * 古い**状態だった。
 */
describe("リロードせずに新しくする", () => {
  /** 呼ばれるたびに違う一覧を返す fetch。**外でファイルが増えた**を作る */
  function 順に返す(...並びたち: string[][]) {
    let 回数 = 0;
    const 呼ばれた = { count: 0 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const 今回 = 並びたち[Math.min(回数, 並びたち.length - 1)];
        回数 += 1;
        呼ばれた.count = 回数;
        return new Response(JSON.stringify(listing(ROOT, 今回)), {
          status: 200,
        });
      }),
    );
    return 呼ばれた;
  }

  /** 初回の引きを流し切る。**`act` で包む**——包まないと React が警告を出す */
  async function 落ち着かせる() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function 十秒進める() {
    await act(async () => {
      vi.advanceTimersByTime(一覧を引き直す間隔);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("外で増えたファイルが、リロードせずに並ぶ", async () => {
    順に返す(["MyDocs", "計画.md"], ["MyDocs", "計画.md", "新しい.md"]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      置く();
      await 落ち着かせる();
      expect(screen.getByText("計画.md")).toBeTruthy();
      expect(screen.queryByText("新しい.md")).toBeNull();

      await 十秒進める();

      expect(screen.getByText("新しい.md")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("引き直しの間、一覧が「読み込み中…」へ落ちない", async () => {
    順に返す(["MyDocs", "計画.md"]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      置く();
      await 落ち着かせる();
      expect(screen.getByText("計画.md")).toBeTruthy();

      await 十秒進める();

      // **10秒おきに点滅させない。** 一覧は出たまま
      expect(screen.queryByText("読み込み中…")).toBeNull();
      expect(screen.getByText("計画.md")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("引き直しが失敗しても、前の一覧が残り、断り文も出ない", async () => {
    let 回数 = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        回数 += 1;
        if (回数 === 1) {
          return new Response(
            JSON.stringify(listing(ROOT, ["MyDocs", "計画.md"])),
            { status: 200 },
          );
        }
        // 2回目以降は PC が寝た
        return new Response("PC が応じません", { status: 504 });
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      置く();
      await 落ち着かせる();
      expect(screen.getByText("計画.md")).toBeTruthy();

      await 十秒進める();

      // **いま読めていたものまで失わない**（要件4）
      expect(screen.getByText("計画.md")).toBeTruthy();
      // **押した操作ではないので、押したときと同じ強さで理由を出さない**（要件5）
      expect(screen.queryByText("PC が応じません")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * **引き直しが、利用者の操作を追い越さない**（`サイドバーの一覧を、リロードせずに
 * 新しくする` 要件6）。
 *
 * ここがこの工事でいちばん危ない。既存の `go` は問いのたびに `asked` を増やし、
 * **最後に投げたものの答えだけを採る**。引き直しも同じように増やすと、**押した
 * 直後に時報が来たとき、時報が番号を進めて押した先の答えを捨てる**——
 * **押しても開かない**、という壊れ方になる。
 *
 * だから引き直しは番号を増やさず、**始めた時点の番号を覚えて、返ったときに
 * 変わっていなければ採る**。両方向を1本ずつ固定する。
 */
describe("引き直しと、人の操作がぶつかったとき", () => {
  /** 返す時機をこちらで決める fetch。**順番を作るために手で解く** */
  function 手で解く() {
    const 解く: Array<(r: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            解く.push(resolve);
          }),
      ),
    );
    return 解く;
  }

  function 一覧を返す(解く: (r: Response) => void, path: string, names: string[]) {
    解く(new Response(JSON.stringify(listing(path, names)), { status: 200 }));
  }

  async function 流す() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("引き直しの最中に人が動いたら、押した先が勝つ", async () => {
    const 解く = 手で解く();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      置く();
      一覧を返す(解く[0], ROOT, ["MyDocs"]);
      await 流す();
      expect(screen.getByText("MyDocs")).toBeTruthy();

      // 時報。**引き直しが始まるが、まだ返さない**
      await act(async () => {
        vi.advanceTimersByTime(一覧を引き直す間隔);
        await Promise.resolve();
      });
      expect(解く.length).toBe(2);

      // その最中に、人がフォルダへ入る
      // **同期で取る。** 偽タイマーの下では `findAllBy*` が進まず止まる
      const 行 = screen.getAllByTestId("folder-entry")[0];
      await act(async () => {
        fireEvent.click(行);
        await Promise.resolve();
      });
      一覧を返す(解く[2], `${ROOT}/MyDocs`, ["奥.md"]);
      await 流す();
      expect(screen.getByText("奥.md")).toBeTruthy();

      // **遅れて引き直しが返る。** 中身は「押す前の場所」のもの
      一覧を返す(解く[1], ROOT, ["MyDocs", "後から.md"]);
      await 流す();

      // **押した先が残っている。** 古い引き直しに上書きされない
      expect(screen.getByText("奥.md")).toBeTruthy();
      expect(screen.queryByText("後から.md")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("人の操作の最中に時報が来ても、押した先の答えは捨てられない", async () => {
    const 解く = 手で解く();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      置く();
      一覧を返す(解く[0], ROOT, ["MyDocs"]);
      await 流す();

      // 人がフォルダへ入る（まだ返さない）
      // **同期で取る。** 偽タイマーの下では `findAllBy*` が進まず止まる
      const 行 = screen.getAllByTestId("folder-entry")[0];
      await act(async () => {
        fireEvent.click(行);
        await Promise.resolve();
      });
      expect(解く.length).toBe(2);

      // **その最中に時報。** ここで番号を進めると、下の答えが捨てられる
      await act(async () => {
        vi.advanceTimersByTime(一覧を引き直す間隔);
        await Promise.resolve();
      });

      /*
        **時報は引きを始めない。** 人の操作が飛んでいる間に始めると、引き直しが
        「上がったあとの番号」を覚えてしまい、**遅れて返った古い階層の一覧が
        「新しい」と判定されて押した先を上書きする**。ここが 2 のままであることが、
        その順序を作らせない唯一の担保である。
      */
      expect(解く.length).toBe(2);

      // 押した先が返る
      一覧を返す(解く[1], `${ROOT}/MyDocs`, ["奥.md"]);
      await 流す();

      // **押した先が出ている**（時報に追い越されていない）
      expect(screen.getByText("奥.md")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * **断り文が出ている間は、引き直しが割り込まない**（自己レビューで見つけた穴）。
 *
 * `go` は失敗すると理由を出して一覧を空にする。そこへ時報が成功を持ち込むと
 * **断り文の下に一覧が生える**——押した操作の失敗が画面に残ったまま中身だけが
 * 埋まる、という読めない状態になる。
 */
describe("断り文が出ている間", () => {
  it("引き直しが割り込まず、断り文の下に一覧が生えない", async () => {
    let 回数 = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        回数 += 1;
        if (回数 === 1) {
          // 最初の1回だけ失敗させる（起点が読めない）
          return new Response("権限がありません", { status: 403 });
        }
        return new Response(
          JSON.stringify(listing(ROOT, ["MyDocs", "計画.md"])),
          { status: 200 },
        );
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      置く();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("folder-error").textContent).toContain(
        "権限がありません",
      );

      await act(async () => {
        vi.advanceTimersByTime(一覧を引き直す間隔);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // **断り文は残り、下に一覧は生えない**
      expect(screen.getByTestId("folder-error")).toBeTruthy();
      expect(screen.queryByText("計画.md")).toBeNull();
      // 引き直しそのものが飛んでいない（fetch は初回の1回きり）
      expect(回数).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * **押した先が、古い階層で上書きされない**（レビュー指摘・実害）。
 *
 * 番号を「始めた時点のもの」にするだけでは足りない順序がある。**人が押して
 * `go` が番号を上げた直後**に時報が来ると、引き直しは上がったあとの番号を
 * 覚えてしまう。押した先が先に返って画面が変わり、**遅れて返った古い階層の
 * 一覧が「新しい」と判定されて上書きする**——行の中身とパンくずが食い違い、
 * 行を押すと別の階層へ飛ぶ。
 *
 * 塞ぎ方は「人の操作が飛んでいる間は、そもそも引き始めない」。
 */
describe("押した先が、古い階層で上書きされない", () => {
  it("navigation の飛行中に時報が来ても、引きが始まらない", async () => {
    const 解く: Array<(r: Response) => void> = [];
    const 問うた: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (url: string) =>
          new Promise<Response>((resolve) => {
            問うた.push(url);
            解く.push(resolve);
          }),
      ),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      置く();
      解く[0](
        new Response(JSON.stringify(listing(ROOT, ["MyDocs"])), { status: 200 }),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("MyDocs")).toBeTruthy();

      // 人が押す（まだ返さない＝飛行中）
      await act(async () => {
        fireEvent.click(screen.getAllByTestId("folder-entry")[0]);
        await Promise.resolve();
      });
      expect(解く.length).toBe(2);

      // **その最中に時報。** 引きが始まってはいけない
      await act(async () => {
        vi.advanceTimersByTime(一覧を引き直す間隔);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(解く.length).toBe(2);

      // 押した先が返る
      解く[1](
        new Response(
          JSON.stringify(listing(`${ROOT}/MyDocs`, ["奥.md"])),
          { status: 200 },
        ),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      /*
        **押した先が、そのまま残っている。**

        見るのは**行**であって字ではない——`MyDocs` はパンくずとして正しく残る
        （そこへ入ったのだから）。上書きされていれば、行のほうに親の中身
        （`MyDocs`）が並ぶ。
      */
      const 行たち = screen
        .getAllByTestId("folder-entry")
        .map((e) => e.textContent ?? "");
      expect(行たち.some((t) => t.includes("奥.md"))).toBe(true);
      expect(行たち.some((t) => t.includes("MyDocs"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("パンくずの右クリック（追加の要望 2026-11-23）", () => {
  function 頼まれた場所を返す() {
    const 問い = vi.fn(async (url: string) => {
      const 頼まれた =
        new URL(url, "http://x").searchParams.get("path") ?? ROOT;
      return new Response(
        JSON.stringify(listing(頼まれた, ["MyDocs", "計画.md"])),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", 問い);
    return 問い;
  }

  function 写したものを控える() {
    const 写した: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async (v: string) => void 写した.push(v)) },
    });
    return 写した;
  }

  function パンくず(名前: string) {
    const 段 = screen
      .getAllByTestId("folder-crumb")
      .find((e) => e.textContent === 名前);
    if (段 === undefined) {
      throw new Error(`パンくず ${名前} が無い`);
    }
    return 段;
  }

  function 横の答え(段: HTMLElement) {
    return (
      段.parentElement?.querySelector('[data-testid="folder-crumb-copy-state"]')
        ?.textContent ?? null
    );
  }

  async function MyDocsへ入る() {
    await userEvent.click((await screen.findAllByTestId("folder-entry"))[0]);
    await waitFor(() =>
      expect(screen.getByTestId("folder-browser")).toHaveAttribute(
        "data-path",
        `${ROOT}/MyDocs`,
      ),
    );
  }

  it("フォルダ名を右クリックすると、そのフォルダを相手にメニューが出て、絶対パスをコピーでき、横に「コピーしました」と出る", async () => {
    頼まれた場所を返す();
    const 写した = 写したものを控える();
    置く();
    await MyDocsへ入る();

    const 段 = パンくず("app");
    await userEvent.pointer({ keys: "[MouseRight]", target: 段 });
    expect(screen.getAllByTestId("folder-menu")).toHaveLength(1);
    expect(await screen.findByTestId("folder-name-full")).toHaveTextContent(
      "app",
    );
    await userEvent.click(await screen.findByTestId("folder-menu-copy-abs"));

    await waitFor(() => expect(写した).toEqual([ROOT]));
    await waitFor(() => expect(横の答え(段)).toBe("コピーしました"));
    expect(screen.getAllByTestId("folder-crumb-copy-state")).toHaveLength(1);
    expect(横の答え(パンくず("MyDocs"))).toBeNull();
    expect(screen.queryAllByTestId("folder-copy-state")).toHaveLength(0);
    expect(screen.getByTestId("folder-browser")).toHaveAttribute(
      "data-path",
      `${ROOT}/MyDocs`,
    );
  });

  it("写せない環境では、パンくずには札を出さず、一覧の上の逃げ道に値が出る", async () => {
    頼まれた場所を返す();
    置く();
    await 行たち();

    const 段 = パンくず("app");
    await userEvent.pointer({ keys: "[MouseRight]", target: 段 });
    await userEvent.click(await screen.findByTestId("folder-menu-copy-abs"));

    await waitFor(() =>
      expect(screen.getByTestId("folder-copy-fallback")).toHaveTextContent(ROOT),
    );
    expect(横の答え(段)).toBeNull();
  });

  it("パンくずの答えは行へ漏れず、行の答えはパンくずへ漏れない（同じフォルダを指していても）", async () => {
    頼まれた場所を返す();
    置く();
    await MyDocsへ入る();

    await userEvent.pointer({
      keys: "[MouseRight]",
      target: パンくず("MyDocs"),
    });
    await userEvent.click(await screen.findByTestId("folder-menu-copy-abs"));
    await waitFor(() =>
      expect(screen.getByTestId("folder-copy-fallback")).toBeInTheDocument(),
    );
    expect(横の答え(パンくず("MyDocs"))).toBeNull();

    await userEvent.click(パンくず("app"));
    await waitFor(() =>
      expect(screen.getByTestId("folder-browser")).toHaveAttribute(
        "data-path",
        ROOT,
      ),
    );
    expect(await 行たち()).toHaveLength(2);
    expect(screen.queryAllByTestId("folder-copy-state")).toHaveLength(0);

    const 行 = await 行たち();
    await userEvent.click(行[0]);
    await waitFor(() => expect(答え(行[0])).toBe("コピーできません"));
    await MyDocsへ入る();
    expect(screen.queryAllByTestId("folder-crumb-copy-state")).toHaveLength(0);
  });

  it("「…」は押しても移動せず、右クリックすると起点より上のフォルダを相手にメニューが出る", async () => {
    const 問い = 頼まれた場所を返す();
    const 写した = 写したものを控える();
    置く();
    await 行たち();

    const 点 = screen.getAllByTestId("folder-crumb")[0];
    expect(点).toHaveTextContent("…");
    expect(点).toBeDisabled();
    const 的 = 点.parentElement as HTMLElement;
    expect(的).toHaveAttribute("data-tip", "/home/me/dev");

    await userEvent.click(的);
    await new Promise((done) => setTimeout(done, 30));
    const 問うた場所 = 問い.mock.calls.map(([url]) =>
      new URL(url, "http://x").searchParams.get("path"),
    );
    expect(問うた場所).not.toContain("/home/me/dev");
    expect(screen.getByTestId("folder-browser")).toHaveAttribute(
      "data-path",
      ROOT,
    );

    await userEvent.pointer({ keys: "[MouseRight]", target: 的 });
    expect(await screen.findByTestId("folder-name-full")).toHaveTextContent(
      "dev",
    );
    await userEvent.click(await screen.findByTestId("folder-menu-copy-abs"));
    await waitFor(() => expect(写した).toEqual(["/home/me/dev"]));
    await waitFor(() => expect(横の答え(点)).toBe("コピーしました"));
    expect(screen.getByTestId("folder-crumbs").textContent).toBe(
      "…コピーしました/app",
    );
  });

  it("ルートの段（/）では、見出しもコピーする値も「/」になる", async () => {
    頼まれた場所を返す();
    const 写した = 写したものを控える();
    render(<FolderBrowser host="local" start="/home/me" />);
    await 行たち();

    await userEvent.pointer({ keys: "[MouseRight]", target: パンくず("/") });
    expect(await screen.findByTestId("folder-name-full")).toHaveTextContent(
      /^\/$/,
    );
    await userEvent.click(await screen.findByTestId("folder-menu-copy-abs"));
    await waitFor(() => expect(写した).toEqual(["/"]));
  });

  it("1つ上へのボタンにはメニューを付けない", async () => {
    頼まれた場所を返す();
    置く();
    await MyDocsへ入る();
    const 上 = screen.getByTestId("folder-up");
    expect(上).toBeEnabled();

    await userEvent.pointer({ keys: "[MouseRight]", target: 上 });
    await new Promise((done) => setTimeout(done, 30));
    expect(screen.queryByTestId("folder-menu")).toBeNull();
  });
});

describe("一覧の余白の右クリック（追加の要望 2026-11-23）", () => {
  function 頼まれた場所を返す(names = ["MyDocs", "計画.md"]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const 頼まれた =
          new URL(url, "http://x").searchParams.get("path") ?? ROOT;
        return new Response(JSON.stringify(listing(頼まれた, names)), {
          status: 200,
        });
      }),
    );
  }

  function 返さない() {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
  }

  function 写したものを控える() {
    const 写した: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async (v: string) => void 写した.push(v)) },
    });
    return 写した;
  }

  async function 長押し(target: HTMLElement) {
    await userEvent.pointer({ keys: "[TouchA>]", target });
    await new Promise((done) => setTimeout(done, 900));
    await userEvent.pointer({ keys: "[/TouchA]", target });
  }

  it("余白は一覧の最後の行の後ろに1つだけあり、読み上げには出さない", async () => {
    置く();
    await 行たち();

    const 余白 = screen.getByTestId("folder-blank");
    const 一覧 = 余白.parentElement as HTMLElement;
    expect(一覧.tagName).toBe("UL");
    expect(一覧.lastElementChild).toBe(余白);
    expect(screen.getAllByTestId("folder-blank")).toHaveLength(1);
    expect(余白).toHaveAttribute("aria-hidden", "true");
    expect(余白.textContent).toBe("");
  });

  it("余白を右クリックすると、いまのフォルダを相手にメニューが出て、コピーの答えはパンくずの末尾の横に出る", async () => {
    頼まれた場所を返す();
    const 写した = 写したものを控える();
    置く();
    await userEvent.click((await screen.findAllByTestId("folder-entry"))[0]);
    await waitFor(() =>
      expect(screen.getByTestId("folder-browser")).toHaveAttribute(
        "data-path",
        `${ROOT}/MyDocs`,
      ),
    );
    await screen.findAllByTestId("folder-entry");

    await userEvent.pointer({
      keys: "[MouseRight]",
      target: screen.getByTestId("folder-blank"),
    });
    expect(screen.getAllByTestId("folder-menu")).toHaveLength(1);
    expect(await screen.findByTestId("folder-name-full")).toHaveTextContent(
      "MyDocs",
    );
    await userEvent.click(await screen.findByTestId("folder-menu-copy-abs"));

    await waitFor(() => expect(写した).toEqual([`${ROOT}/MyDocs`]));
    const 末尾 = screen.getAllByTestId("folder-crumb").at(-1) as HTMLElement;
    expect(末尾).toHaveTextContent("MyDocs");
    await waitFor(() =>
      expect(
        末尾.parentElement?.querySelector(
          '[data-testid="folder-crumb-copy-state"]',
        ),
      ).toHaveTextContent("コピーしました"),
    );
    expect(screen.getAllByTestId("folder-crumb-copy-state")).toHaveLength(1);
    expect(screen.queryAllByTestId("folder-copy-state")).toHaveLength(0);
  });

  it("空のフォルダでも、余白からいまのフォルダのメニューが出る", async () => {
    頼まれた場所を返す([]);
    置く();
    expect(await screen.findByText("このフォルダは空です")).toBeInTheDocument();

    await userEvent.pointer({
      keys: "[MouseRight]",
      target: screen.getByTestId("folder-blank"),
    });
    expect(await screen.findByTestId("folder-name-full")).toHaveTextContent(
      "app",
    );
  });

  it("読み込み中でも、余白からいまのフォルダのメニューが出る", async () => {
    返さない();
    置く();
    expect(await screen.findByText("読み込み中…")).toBeInTheDocument();

    await userEvent.pointer({
      keys: "[MouseRight]",
      target: screen.getByTestId("folder-blank"),
    });
    expect(await screen.findByTestId("folder-name-full")).toHaveTextContent(
      "app",
    );
  });

  it("どこを見ているかまだ分からない間（起点を省いた最初の読み込み）は、余白にメニューを掛けない", async () => {
    返さない();
    render(<FolderBrowser host="local" />);
    expect(await screen.findByText("読み込み中…")).toBeInTheDocument();

    await userEvent.pointer({
      keys: "[MouseRight]",
      target: screen.getByTestId("folder-blank"),
    });
    await new Promise((done) => setTimeout(done, 30));
    expect(screen.queryByTestId("folder-menu")).toBeNull();
  });

  it("行を右クリックすると、行のメニューが1つだけ開く（余白のメニューは重ならない）", async () => {
    置く();
    const 行 = (await screen.findAllByTestId("folder-entry"))[0];

    await userEvent.pointer({ keys: "[MouseRight]", target: 行 });

    expect(await screen.findByTestId("folder-name-full")).toHaveTextContent(
      "MyDocs",
    );
    expect(screen.getAllByTestId("folder-menu")).toHaveLength(1);
  });

  it("行を長押ししても、行のメニューが1つだけ開く（余白のメニューは重ならない）", async () => {
    置く();
    const 行 = (await screen.findAllByTestId("folder-entry"))[0];

    await 長押し(行);

    expect(await screen.findByTestId("folder-name-full")).toHaveTextContent(
      "MyDocs",
    );
    expect(screen.getAllByTestId("folder-menu")).toHaveLength(1);
  });
});

describe("名前をコピー（追加の要望 2026-11-23）", () => {
  function 頼まれた場所を返す(
    entries: { name: string; kind: "dir" | "file" | "symlink" }[] = [
      { name: "MyDocs", kind: "dir" },
      { name: "計画.md", kind: "file" },
    ],
  ) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const 頼まれた =
          new URL(url, "http://x").searchParams.get("path") ?? ROOT;
        return new Response(
          JSON.stringify({
            path: 頼まれた,
            entries: entries.map((e) => ({ ...e, is_project: false })),
            truncated: false,
          }),
          { status: 200 },
        );
      }),
    );
  }

  function 写したものを控える() {
    const 写した: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async (v: string) => void 写した.push(v)) },
    });
    return 写した;
  }

  async function 名前をコピーする(target: HTMLElement, 文字: string) {
    await userEvent.pointer({ keys: "[MouseRight]", target });
    const 項目 = await screen.findByTestId("folder-menu-copy-name");
    expect(項目).toHaveTextContent(文字);
    await userEvent.click(項目);
  }

  function パンくず(名前: string) {
    const 段 = screen
      .getAllByTestId("folder-crumb")
      .find((e) => e.textContent === 名前);
    if (段 === undefined) {
      throw new Error(`パンくず ${名前} が無い`);
    }
    return 段;
  }

  it("フォルダの行では「フォルダ名をコピー」で名前だけが写り、行の横に「コピーしました」と出る", async () => {
    頼まれた場所を返す();
    const 写した = 写したものを控える();
    置く();
    const 行 = (await screen.findAllByTestId("folder-entry"))[0];

    await 名前をコピーする(行, "フォルダ名をコピー");

    await waitFor(() => expect(写した).toEqual(["MyDocs"]));
    const ボタン = (await 行たち())[0];
    await waitFor(() => expect(答え(ボタン)).toBe("コピーしました"));
    expect(screen.queryAllByTestId("folder-crumb-copy-state")).toHaveLength(0);
  });

  it("リンク（symlink）の行は、指す先が分からないので「名前をコピー」", async () => {
    頼まれた場所を返す([{ name: "近道", kind: "symlink" }]);
    const 写した = 写したものを控える();
    置く();
    const 行 = (await screen.findAllByTestId("folder-entry"))[0];

    await 名前をコピーする(行.closest("li") as HTMLElement, "名前をコピー");

    await waitFor(() => expect(写した).toEqual(["近道"]));
  });

  it("パンくずのフォルダ名・「…」・ルートでは、その段の名前が写り、横に「コピーしました」と出る", async () => {
    頼まれた場所を返す();
    const 写した = 写したものを控える();
    置く();
    await 行たち();

    await 名前をコピーする(パンくず("app"), "フォルダ名をコピー");
    await waitFor(() => expect(写した).toEqual(["app"]));
    await waitFor(() =>
      expect(
        パンくず("app").parentElement?.querySelector(
          '[data-testid="folder-crumb-copy-state"]',
        ),
      ).toHaveTextContent("コピーしました"),
    );

    await 名前をコピーする(
      パンくず("…").parentElement as HTMLElement,
      "フォルダ名をコピー",
    );
    await waitFor(() => expect(写した).toEqual(["app", "dev"]));
    await waitFor(() =>
      expect(
        パンくず("…").parentElement?.querySelector(
          '[data-testid="folder-crumb-copy-state"]',
        ),
      ).toHaveTextContent("コピーしました"),
    );
    expect(screen.getAllByTestId("folder-crumb-copy-state")).toHaveLength(1);
  });

  it("ルートの段では「/」が写る", async () => {
    頼まれた場所を返す();
    const 写した = 写したものを控える();
    render(<FolderBrowser host="local" start="/home/me" />);
    await 行たち();

    await 名前をコピーする(パンくず("/"), "フォルダ名をコピー");

    await waitFor(() => expect(写した).toEqual(["/"]));
  });

  it("余白では、いまのフォルダの名前が写り、パンくずの末尾の横に「コピーしました」と出る", async () => {
    頼まれた場所を返す();
    const 写した = 写したものを控える();
    置く();
    await userEvent.click((await screen.findAllByTestId("folder-entry"))[0]);
    await waitFor(() =>
      expect(screen.getByTestId("folder-browser")).toHaveAttribute(
        "data-path",
        `${ROOT}/MyDocs`,
      ),
    );
    await screen.findAllByTestId("folder-entry");

    await 名前をコピーする(screen.getByTestId("folder-blank"), "フォルダ名をコピー");

    await waitFor(() => expect(写した).toEqual(["MyDocs"]));
    await waitFor(() =>
      expect(
        パンくず("MyDocs").parentElement?.querySelector(
          '[data-testid="folder-crumb-copy-state"]',
        ),
      ).toHaveTextContent("コピーしました"),
    );
  });

  it("写せない環境では、名前の値が逃げ道に出る", async () => {
    頼まれた場所を返す();
    置く();
    const 行 = (await screen.findAllByTestId("folder-entry"))[0];

    await 名前をコピーする(行, "フォルダ名をコピー");

    await waitFor(() =>
      expect(screen.getByTestId("folder-copy-fallback").textContent).toBe(
        "MyDocs",
      ),
    );
  });
});

describe("フォルダとファイルを作る・名前を変える（設計§8-4〜§8-6）", () => {
  type 項目 = {
    name: string;
    kind: "dir" | "file" | "symlink";
    writable?: boolean;
  };

  let 問い: { url: string; method: string }[] = [];
  let 作る応答: { status: number; body: string } | null = null;
  let 変える応答: { status: number; body: string } | null = null;
  let 消す応答: { status: number; body: string } | null = null;
  let 移す応答: { status: number; body: string } | null = null;

  function 口(entries: 項目[], 根の書けるか = true, 子: Record<string, 項目[]> = {}) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = new URL(url, "http://x");
        const method = init?.method ?? "GET";
        問い.push({ url, method });
        if (url.includes("/entry/rename")) {
          if (変える応答 !== null) {
            return new Response(変える応答.body, { status: 変える応答.status });
          }
          const 元 = u.searchParams.get("path") ?? "";
          const 名前 = u.searchParams.get("name") ?? "";
          const 後 = 元.slice(0, 元.lastIndexOf("/") + 1) + 名前;
          return new Response(JSON.stringify({ path: 後, kind: "file" }), {
            status: 200,
          });
        }
        if (url.includes("/entry/move")) {
          if (移す応答 !== null) {
            return new Response(移す応答.body, { status: 移す応答.status });
          }
          const 元 = u.searchParams.get("path") ?? "";
          const 先 = u.searchParams.get("to") ?? "";
          const 名 = 元.slice(元.lastIndexOf("/") + 1);
          return new Response(JSON.stringify({ path: `${先}/${名}`, kind: "file" }), {
            status: 200,
          });
        }
        if (u.pathname.endsWith("/entry") && method === "DELETE") {
          if (消す応答 !== null) {
            return new Response(消す応答.body, { status: 消す応答.status });
          }
          return new Response(
            JSON.stringify({ path: u.searchParams.get("path") ?? "", kind: "file" }),
            { status: 200 },
          );
        }
        if (u.pathname.endsWith("/entry")) {
          if (作る応答 !== null) {
            return new Response(作る応答.body, { status: 作る応答.status });
          }
          const 親 = u.searchParams.get("path") ?? "";
          const 名前 = u.searchParams.get("name") ?? "";
          return new Response(
            JSON.stringify({
              path: `${親}/${名前}`,
              kind: u.searchParams.get("kind") ?? "dir",
            }),
            { status: 200 },
          );
        }
        const at = u.searchParams.get("path") ?? ROOT;
        const 出す = at === ROOT ? entries : (子[at] ?? []);
        return new Response(
          JSON.stringify({
            path: at,
            entries: 出す.map((e) => ({ is_project: false, ...e })),
            truncated: false,
            writable: at === ROOT ? 根の書けるか : 子[at] !== undefined,
          }),
          { status: 200 },
        );
      }),
    );
  }

  function 置く(
    onDeleted?: (path: string) => void,
    onPickFile?: (path: string) => void,
  ) {
    // **作る・名前を変える・消すのはツリー（サイドバー）の機能。** `FolderBrowser` は
    // PJT を足すときのフォルダ選びで、作成・削除の対象外である（設計§8-5）
    render(
      <FolderTree
        host="local"
        root={ROOT}
        loadExpanded={() => []}
        onExpandedChange={() => {}}
        onPickFile={onPickFile ?? (() => {})}
        onDeleted={onDeleted}
      />,
    );
  }

  function ツリーを置く(onRenamed?: (from: string, to: string) => void) {
    render(
      <FolderTree
        host="local"
        root={ROOT}
        loadExpanded={() => []}
        onExpandedChange={() => {}}
        onPickFile={() => {}}
        onRenamed={onRenamed}
      />,
    );
  }

  async function 行の名(name: string) {
    const 行 = (await screen.findAllByTestId("folder-entry")).find(
      (each) => each.dataset.name === name,
    );
    if (行 === undefined) throw new Error(`行が無い：${name}`);
    return 行;
  }

  async function メニューを開く(target: HTMLElement) {
    await userEvent.pointer({ keys: "[MouseRight]", target });
    return await screen.findByTestId("folder-menu");
  }

  /** jsdom には DragEvent が無いので、運ぶ側と受け取る側で同じ入れ物を渡す */
  function データ転送() {
    const 中身 = new Map<string, string>();
    return {
      effectAllowed: "",
      dropEffect: "",
      types: ["text/plain"],
      files: [],
      setData: (kind: string, value: string) => {
        中身.set(kind, value);
      },
      getData: (kind: string) => 中身.get(kind) ?? "",
    };
  }

  async function 運んで落とす(元: HTMLElement, 先: HTMLElement) {
    const 入れ物 = データ転送();
    // パンくずの段は `li` の中に無いので、その要素自身を的にする
    const 元の行 = 元.closest("li") ?? 元;
    const 先の行 = 先.closest("li") ?? 先;
    fireEvent.dragStart(元の行, { dataTransfer: 入れ物 });
    fireEvent.dragOver(先の行, { dataTransfer: 入れ物 });
    fireEvent.drop(先の行, { dataTransfer: 入れ物 });
  }

  function 項目の並び(): (string | undefined)[] {
    return screen.getAllByRole("menuitem").map((each) => each.dataset.testid);
  }

  beforeEach(() => {
    問い = [];
    作る応答 = null;
    変える応答 = null;
    消す応答 = null;
    移す応答 = null;
    resetListings();
    globalThis.localStorage.clear();
  });

  describe("メニューの項目（TP4-1）", () => {
    it("フォルダの行に「新しいフォルダ」「新しいファイル」「名前を変更」が、既存の項目より上に並ぶ", async () => {
      口([
        { name: "MyDocs", kind: "dir", writable: true },
        { name: "計画.md", kind: "file", writable: true },
      ]);
      置く();

      await メニューを開く(await 行の名("MyDocs"));

      expect(screen.getByTestId("folder-menu-new-dir")).toBeInTheDocument();
      expect(screen.getByTestId("folder-menu-new-file")).toBeInTheDocument();
      expect(screen.getByTestId("folder-menu-rename")).toBeInTheDocument();
      const 並び = 項目の並び();
      const 位置 = (id: string) => 並び.indexOf(id);
      expect(位置("folder-menu-new-dir")).toBeLessThan(
        位置("folder-menu-new-file"),
      );
      expect(位置("folder-menu-new-file")).toBeLessThan(
        位置("folder-menu-rename"),
      );
      expect(位置("folder-menu-rename")).toBeLessThan(
        位置("folder-menu-copy-abs"),
      );
    });

    it("ファイルの行には「名前を変更」だけ（中に入れ子は作れない）", async () => {
      口([
        { name: "MyDocs", kind: "dir", writable: true },
        { name: "計画.md", kind: "file", writable: true },
      ]);
      置く();

      await メニューを開く(await 行の名("計画.md"));

      expect(screen.getByTestId("folder-menu-rename")).toBeInTheDocument();
      expect(screen.queryByTestId("folder-menu-new-dir")).toBeNull();
      expect(screen.queryByTestId("folder-menu-new-file")).toBeNull();
    });

    it("書けるとサーバが言っていなければ、3項目とも出ない（根の外・古い PC）", async () => {
      口(
        [
          { name: "MyDocs", kind: "dir" },
          { name: "計画.md", kind: "file" },
        ],
        false,
      );
      置く();

      await メニューを開く(await 行の名("MyDocs"));

      expect(screen.queryByTestId("folder-menu-new-dir")).toBeNull();
      expect(screen.queryByTestId("folder-menu-new-file")).toBeNull();
      expect(screen.queryByTestId("folder-menu-rename")).toBeNull();
      // **既存の項目は消さない**（見た目を1pxも変えない）
      expect(screen.getByTestId("folder-menu-copy-abs")).toBeInTheDocument();
    });

    it("リンク（symlink）の行には、作るも名前を変えるも出ない", async () => {
      口([{ name: "近道", kind: "symlink", writable: true }]);
      置く();

      // **リンクの行は押せない（`disabled`）**ので、指の右クリックは届かない。
      // メニュー自体はツリーのどこででも開く（押せない行でも、名前は読めるべき）
      fireEvent.contextMenu(await 行の名("近道"));
      await screen.findByTestId("folder-menu");

      expect(screen.queryByTestId("folder-menu-new-dir")).toBeNull();
      expect(screen.queryByTestId("folder-menu-rename")).toBeNull();
    });
  });

  describe("作る（TP4-2）", () => {
    it("「新しいフォルダ」で入力行が出て、Enter でそのフォルダの中に作られ、一覧が引き直される", async () => {
      口([{ name: "MyDocs", kind: "dir", writable: true }]);
      置く();

      await メニューを開く(await 行の名("MyDocs"));
      await userEvent.click(screen.getByTestId("folder-menu-new-dir"));

      const 入力 = (await screen.findByTestId(
        "folder-name-input",
      )) as HTMLInputElement;
      await userEvent.type(入力, "新しいフォルダ{Enter}");

      const 作成 = 問い.find((each) => each.method === "POST");
      expect(作成).toBeDefined();
      const u = new URL(作成!.url, "http://x");
      expect(u.pathname).toBe("/api/hosts/local/entry");
      expect(u.searchParams.get("path")).toBe(`${ROOT}/MyDocs`);
      expect(u.searchParams.get("name")).toBe("新しいフォルダ");
      expect(u.searchParams.get("kind")).toBe("dir");

      await waitFor(() =>
        expect(screen.queryByTestId("folder-name-input")).toBeNull(),
      );
      // **作った後に、そのフォルダの一覧を引き直す**（10秒待たない）
      const 引き直し = 問い.filter(
        (each) =>
          each.method === "GET" &&
          new URL(each.url, "http://x").searchParams.get("path") ===
            `${ROOT}/MyDocs`,
      );
      expect(引き直し.length).toBeGreaterThan(1);
    });

    it("空のまま Enter すると、何も作らずに入力行が消える", async () => {
      口([{ name: "MyDocs", kind: "dir", writable: true }]);
      置く();

      await メニューを開く(await 行の名("MyDocs"));
      await userEvent.click(screen.getByTestId("folder-menu-new-file"));
      const 入力 = await screen.findByTestId("folder-name-input");
      await userEvent.type(入力, "{Enter}");

      expect(問い.some((each) => each.method === "POST")).toBe(false);
      await waitFor(() =>
        expect(screen.queryByTestId("folder-name-input")).toBeNull(),
      );
    });

    it("Esc で取り消すと、何も作らずに入力行が消える", async () => {
      口([{ name: "MyDocs", kind: "dir", writable: true }]);
      置く();

      await メニューを開く(await 行の名("MyDocs"));
      await userEvent.click(screen.getByTestId("folder-menu-new-dir"));
      const 入力 = await screen.findByTestId("folder-name-input");
      await userEvent.type(入力, "やめる{Escape}");

      expect(問い.some((each) => each.method === "POST")).toBe(false);
      await waitFor(() =>
        expect(screen.queryByTestId("folder-name-input")).toBeNull(),
      );
    });

    it("打ちかけで欄を離れたら、その名前で作る。空のまま離れたら、何も作らずに消える", async () => {
      口([{ name: "MyDocs", kind: "dir", writable: true }]);
      置く();
      const 作成の数 = () => 問い.filter((each) => each.method === "POST").length;

      await メニューを開く(await 行の名("MyDocs"));
      await userEvent.click(screen.getByTestId("folder-menu-new-dir"));
      fireEvent.blur(await screen.findByTestId("folder-name-input"));
      await waitFor(() =>
        expect(screen.queryByTestId("folder-name-input")).toBeNull(),
      );
      expect(作成の数()).toBe(0);

      await メニューを開く(await 行の名("MyDocs"));
      await userEvent.click(screen.getByTestId("folder-menu-new-dir"));
      const 入力 = await screen.findByTestId("folder-name-input");
      await userEvent.type(入力, "打ちかけ");
      fireEvent.blur(入力);
      await waitFor(() => expect(作成の数()).toBe(1));
      const 送った = 問い.find((each) => each.method === "POST");
      expect(new URL(送った!.url, "http://x").searchParams.get("name")).toBe("打ちかけ");
    });

    it("余白から作るときは、見えている最後の行のフォルダの中に作る（利用者の指摘 2026-12-01）", async () => {
      口([{ name: "docs", kind: "dir", writable: true }], true, {
        [`${ROOT}/docs`]: [{ name: "a.md", kind: "file", writable: true }],
      });
      置く();

      await userEvent.click(await 行の名("docs"));
      await screen.findByText("a.md");

      await userEvent.pointer({
        keys: "[MouseRight]",
        target: screen.getByTestId("folder-blank"),
      });
      await screen.findByTestId("folder-menu");
      await userEvent.click(screen.getByTestId("folder-menu-new-file"));
      const 入力 = await screen.findByTestId("folder-name-input");
      await userEvent.type(入力, "b.md{Enter}");

      const 作る = 問い.find((each) => each.method === "POST" && each.url.includes("/entry?"));
      expect(new URL(作る!.url, "http://x").searchParams.get("path")).toBe(`${ROOT}/docs`);
    });

    it("空のフォルダを開いているときは、そのフォルダの中に作る（利用者の指摘 2026-12-02）", async () => {
      // **一覧の末尾に根の直下のファイルを置く。** 最後の行から辿る形だけだと、
      // そのファイルの親（根）へ落ちてしまう並びにする
      口(
        [
          { name: "docs", kind: "dir", writable: true },
          { name: "z.md", kind: "file", writable: true },
        ],
        true,
        {
          [`${ROOT}/docs`]: [{ name: "sub", kind: "dir", writable: true }],
          [`${ROOT}/docs/sub`]: [],
        },
      );
      置く();

      await userEvent.click(await 行の名("docs"));
      await userEvent.click(await 行の名("sub"));
      await screen.findByText("空のフォルダ");

      await userEvent.pointer({
        keys: "[MouseRight]",
        target: screen.getByTestId("folder-branch-empty"),
      });
      await screen.findByTestId("folder-menu");
      await userEvent.click(screen.getByTestId("folder-menu-new-file"));
      const 入力 = await screen.findByTestId("folder-name-input");
      await userEvent.type(入力, "b.md{Enter}");

      const 作る = 問い.find((each) => each.method === "POST" && each.url.includes("/entry?"));
      expect(new URL(作る!.url, "http://x").searchParams.get("path")).toBe(`${ROOT}/docs/sub`);
    });

    it("空のフォルダを開いたまま大きな余白を押しても、そのフォルダの中に作る（レビュー 2026-12-02）", async () => {
      // 一覧の末尾は、残りの高さを埋める空の行（root の ul の直下）。行としては
      // 開いた空フォルダが最後になるので、そのフォルダ自身を相手にする
      口([{ name: "docs", kind: "dir", writable: true }], true, {
        [`${ROOT}/docs`]: [],
      });
      置く();

      await userEvent.click(await 行の名("docs"));
      await screen.findByText("空のフォルダ");

      await userEvent.pointer({
        keys: "[MouseRight]",
        target: screen.getByTestId("folder-blank"),
      });
      await screen.findByTestId("folder-menu");
      await userEvent.click(screen.getByTestId("folder-menu-new-file"));
      const 入力 = await screen.findByTestId("folder-name-input");
      await userEvent.type(入力, "b.md{Enter}");

      const 作る = 問い.find((each) => each.method === "POST" && each.url.includes("/entry?"));
      expect(new URL(作る!.url, "http://x").searchParams.get("path")).toBe(`${ROOT}/docs`);
    });

    it("余白の下に行が無い（根の行が最後）ときは、従来どおり根の中に作る", async () => {
      口([{ name: "a.md", kind: "file", writable: true }]);
      置く();

      await userEvent.pointer({
        keys: "[MouseRight]",
        target: screen.getByTestId("folder-blank"),
      });
      await screen.findByTestId("folder-menu");
      await userEvent.click(screen.getByTestId("folder-menu-new-file"));
      const 入力 = await screen.findByTestId("folder-name-input");
      await userEvent.type(入力, "b.md{Enter}");

      const 作る = 問い.find((each) => each.method === "POST" && each.url.includes("/entry?"));
      expect(new URL(作る!.url, "http://x").searchParams.get("path")).toBe(ROOT);
    });

    it("書ける行には「削除」が出て、押すと確認、やめるで戻る（追記 2026-12-01）", async () => {
      口([{ name: "a.md", kind: "file", writable: true }]);
      置く();

      await メニューを開く(await 行の名("a.md"));
      await userEvent.click(screen.getByTestId("folder-menu-delete"));

      // **名前に鍵括弧を付けない**（利用者の指摘 2026-12-02）
      expect(screen.getByTestId("folder-menu-delete-ask")).toHaveTextContent("a.md を消しますか？");
      expect(screen.getByTestId("folder-menu-delete-ask").textContent).not.toContain("「");
      expect(screen.getByTestId("folder-menu-delete-confirm")).toHaveTextContent("削除する");
      // **確認は赤系の面で囲み、問いを赤い字にする**（利用者の指摘 2026-12-02。
      // 同じ見た目の項目に紛れると、押す項目を読み飛ばす）
      const 確認の面 = screen.getByTestId("folder-menu-delete-box");
      expect(確認の面).toContainElement(screen.getByTestId("folder-menu-delete-ask"));
      expect(確認の面).toContainElement(screen.getByTestId("folder-menu-delete-confirm"));
      expect(screen.getByTestId("folder-menu-delete-ask").className).toContain("text-destructive");
      expect(確認の面.className).toContain("bg-destructive");
      expect(確認の面.className).toContain("border-destructive");
      await userEvent.click(screen.getByTestId("folder-menu-delete-cancel"));
      expect(screen.queryByTestId("folder-menu-delete-confirm")).toBeNull();
      expect(問い.some((each) => each.method === "DELETE")).toBe(false);
    });

    it("削除の確認は、メニューを閉じたら戻る（レビュー 2026-12-01）", async () => {
      口([{ name: "a.md", kind: "file", writable: true }]);
      置く();

      await メニューを開く(await 行の名("a.md"));
      await userEvent.click(screen.getByTestId("folder-menu-delete"));
      expect(screen.getByTestId("folder-menu-delete-confirm")).not.toBeNull();

      // Esc でメニューを閉じる
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByTestId("folder-menu")).toBeNull());

      // 開き直したら、確認ではなく通常の項目から始まる
      await メニューを開く(await 行の名("a.md"));
      expect(screen.queryByTestId("folder-menu-delete-confirm")).toBeNull();
      expect(screen.getByTestId("folder-menu-delete")).toBeTruthy();
    });

    it("消した直後に別の行を右クリックしても、確認から始まらない（利用者の指摘 2026-12-02）", async () => {
      口([
        { name: "a.md", kind: "file", writable: true },
        { name: "b.md", kind: "file", writable: true },
      ]);
      置く();

      await メニューを開く(await 行の名("a.md"));
      await userEvent.click(screen.getByTestId("folder-menu-delete"));
      await userEvent.click(screen.getByTestId("folder-menu-delete-confirm"));
      await waitFor(() => expect(screen.queryByTestId("folder-menu")).toBeNull());

      // **確認ではなく「削除」から始まる。** メニューは閉じても消えない1つの部品
      // なので、確認の状態を閉じる道で戻さないと、次に開いた行の確認が出てしまう
      await メニューを開く(await 行の名("b.md"));
      expect(screen.queryByTestId("folder-menu-delete-confirm")).toBeNull();
      expect(screen.queryByTestId("folder-menu-delete-ask")).toBeNull();
      expect(screen.getByTestId("folder-menu-delete")).toBeTruthy();
    });

    it("確認で「削除する」を押すと DELETE を出し、親を引き直す", async () => {
      口([{ name: "a.md", kind: "file", writable: true }]);
      置く();

      await メニューを開く(await 行の名("a.md"));
      await userEvent.click(screen.getByTestId("folder-menu-delete"));
      await userEvent.click(screen.getByTestId("folder-menu-delete-confirm"));

      await waitFor(() =>
        expect(
          問い.some(
            (each) =>
              each.method === "DELETE" &&
              new URL(each.url, "http://x").searchParams.get("path") === `${ROOT}/a.md`,
          ),
        ).toBe(true),
      );
      await waitFor(() => {
        const 引き直し = 問い.filter(
          (each) =>
            each.method === "GET" &&
            new URL(each.url, "http://x").searchParams.get("path") === ROOT,
        );
        expect(引き直し.length).toBeGreaterThan(1);
      });
    });

    it("消せなかったときは、サーバの断り文をそのまま出し、タブは閉じさせない", async () => {
      口([{ name: "docs", kind: "dir", writable: true }]);
      消す応答 = { status: 409, body: "フォルダの中が空ではありません" };
      const 閉じた: string[] = [];
      置く((path) => 閉じた.push(path));

      await メニューを開く(await 行の名("docs"));
      await userEvent.click(screen.getByTestId("folder-menu-delete"));
      await userEvent.click(screen.getByTestId("folder-menu-delete-confirm"));

      expect(await screen.findByTestId("folder-delete-error")).toHaveTextContent(
        "フォルダの中が空ではありません",
      );
      expect(閉じた).toEqual([]);
    });

    it("消せたときは、消したパスを受け取った側へ渡す（開いているタブを閉じるのは受け取った側）", async () => {
      口([{ name: "a.md", kind: "file", writable: true }]);
      const 閉じた: string[] = [];
      置く((path) => 閉じた.push(path));

      await メニューを開く(await 行の名("a.md"));
      await userEvent.click(screen.getByTestId("folder-menu-delete"));
      await userEvent.click(screen.getByTestId("folder-menu-delete-confirm"));

      await waitFor(() => expect(閉じた).toEqual([`${ROOT}/a.md`]));
    });

    it("ファイルをフォルダの行へ運ぶと、そのフォルダへ移す（利用者の要望 2026-12-03）", async () => {
      口(
        [
          { name: "a.md", kind: "file", writable: true },
          { name: "docs", kind: "dir", writable: true },
        ],
        true,
        { [`${ROOT}/docs`]: [] },
      );
      置く();

      await 運んで落とす(await 行の名("a.md"), await 行の名("docs"));

      await waitFor(() => {
        const 動き = 問い.find(
          (each) => each.method === "POST" && each.url.includes("/entry/move"),
        );
        expect(動き).toBeTruthy();
        const url = new URL(動き!.url, "http://x");
        expect(url.searchParams.get("path")).toBe(`${ROOT}/a.md`);
        expect(url.searchParams.get("to")).toBe(`${ROOT}/docs`);
      });
    });

    it("ファイルの行に落としても、その行が入っているフォルダへ移す", async () => {
      口(
        [
          { name: "b.md", kind: "file", writable: true },
          { name: "docs", kind: "dir", writable: true },
        ],
        true,
        { [`${ROOT}/docs`]: [{ name: "a.md", kind: "file", writable: true }] },
      );
      置く();
      await userEvent.click(await 行の名("docs"));
      await 行の名("a.md");

      await 運んで落とす(await 行の名("b.md"), await 行の名("a.md"));

      await waitFor(() => {
        const 動き = 問い.find(
          (each) => each.method === "POST" && each.url.includes("/entry/move"),
        );
        expect(動き).toBeTruthy();
        expect(new URL(動き!.url, "http://x").searchParams.get("to")).toBe(`${ROOT}/docs`);
      });
    });

    it("パンくずの根の段へ落としても、PJT の直下へ移せる", async () => {
      口([{ name: "docs", kind: "dir", writable: true }], true, {
        [`${ROOT}/docs`]: [{ name: "a.md", kind: "file", writable: true }],
      });
      置く();
      await userEvent.click(await 行の名("docs"));
      await 行の名("a.md");

      await 運んで落とす(await 行の名("a.md"), document.querySelector<HTMLElement>(`[data-tip="${ROOT}"]`)!);

      await waitFor(() => {
        const 動き = 問い.find(
          (each) => each.method === "POST" && each.url.includes("/entry/move"),
        );
        expect(動き).toBeTruthy();
        const url = new URL(動き!.url, "http://x");
        expect(url.searchParams.get("path")).toBe(`${ROOT}/docs/a.md`);
        expect(url.searchParams.get("to")).toBe(ROOT);
      });
    });

    it("移動先を選んでいる間に根の段を押すと、PJT の直下へ移る", async () => {
      口([{ name: "docs", kind: "dir", writable: true }], true, {
        [`${ROOT}/docs`]: [{ name: "a.md", kind: "file", writable: true }],
      });
      置く();
      await userEvent.click(await 行の名("docs"));
      await メニューを開く(await 行の名("a.md"));
      await userEvent.click(screen.getByTestId("folder-menu-move"));
      await screen.findByTestId("folder-move-hint");

      await userEvent.click(document.querySelector<HTMLElement>(`[data-tip="${ROOT}"]`)!);

      await waitFor(() => {
        const 動き = 問い.find(
          (each) => each.method === "POST" && each.url.includes("/entry/move"),
        );
        expect(動き).toBeTruthy();
        expect(new URL(動き!.url, "http://x").searchParams.get("to")).toBe(ROOT);
      });
    });

    it("フォルダを自分の中へは落とせない", async () => {
      口([{ name: "docs", kind: "dir", writable: true }], true, {
        [`${ROOT}/docs`]: [{ name: "sub", kind: "dir", writable: true }],
        [`${ROOT}/docs/sub`]: [],
      });
      置く();
      await userEvent.click(await 行の名("docs"));
      await 行の名("sub");

      await 運んで落とす(await 行の名("docs"), await 行の名("sub"));

      expect(問い.some((each) => each.method === "POST" && each.url.includes("/entry/move"))).toBe(
        false,
      );
    });

    it("メニューの「移動」から、押したフォルダへ移せる（指で触る画面の道）", async () => {
      口(
        [
          { name: "a.md", kind: "file", writable: true },
          { name: "docs", kind: "dir", writable: true },
        ],
        true,
        { [`${ROOT}/docs`]: [] },
      );
      置く();

      await メニューを開く(await 行の名("a.md"));
      await userEvent.click(screen.getByTestId("folder-menu-move"));
      expect(await screen.findByTestId("folder-move-hint")).toHaveTextContent("a.md");

      await userEvent.click(await 行の名("docs"));

      await waitFor(() => {
        const 動き = 問い.find(
          (each) => each.method === "POST" && each.url.includes("/entry/move"),
        );
        expect(動き).toBeTruthy();
        expect(new URL(動き!.url, "http://x").searchParams.get("to")).toBe(`${ROOT}/docs`);
      });
      expect(screen.queryByTestId("folder-move-hint")).toBeNull();
    });

    it("移動先を選んでいる間に Esc を押すと、やめて何もしない", async () => {
      口([{ name: "a.md", kind: "file", writable: true }]);
      置く();

      await メニューを開く(await 行の名("a.md"));
      await userEvent.click(screen.getByTestId("folder-menu-move"));
      await screen.findByTestId("folder-move-hint");

      await userEvent.keyboard("{Escape}");

      expect(screen.queryByTestId("folder-move-hint")).toBeNull();
      expect(問い.some((each) => each.method === "POST" && each.url.includes("/entry/move"))).toBe(
        false,
      );
    });

    it("移動先を選んでいる間は、ファイルの行を押しても開かない（レビュー 2026-12-03）", async () => {
      口([
        { name: "a.md", kind: "file", writable: true },
        { name: "b.md", kind: "file", writable: true },
      ]);
      const 開いた: string[] = [];
      置く(undefined, (path) => 開いた.push(path));

      await メニューを開く(await 行の名("a.md"));
      await userEvent.click(screen.getByTestId("folder-menu-move"));
      await screen.findByTestId("folder-move-hint");

      // **狙いが外れて別のファイルを押しても、ビューアは開かない**（移動の知らせも残る）
      await userEvent.click(await 行の名("b.md"));
      expect(開いた).toEqual([]);
      expect(screen.getByTestId("folder-move-hint")).toBeTruthy();
    });

    it("移せなかったときは、サーバの断り文をその場に出す", async () => {
      口(
        [
          { name: "a.md", kind: "file", writable: true },
          { name: "docs", kind: "dir", writable: true },
        ],
        true,
        { [`${ROOT}/docs`]: [] },
      );
      移す応答 = { status: 409, body: "既にあります" };
      置く();

      await 運んで落とす(await 行の名("a.md"), await 行の名("docs"));

      expect(await screen.findByTestId("folder-move-error")).toHaveTextContent("既にあります");
    });

    it("一覧の外の余白を右クリックしても、ツリーのメニューが出る（利用者の指摘 2026-12-03）", async () => {
      口([{ name: "a.md", kind: "file", writable: true }]);
      置く();
      await 行の名("a.md");

      fireEvent.contextMenu(screen.getByTestId("folder-browser"));

      expect(await screen.findByTestId("folder-menu")).toBeTruthy();
    });

    it("書けない行には「削除」を出さない", async () => {
      口([{ name: "a.md", kind: "file", writable: false }], false);
      置く();

      await メニューを開く(await 行の名("a.md"));
      expect(screen.queryByTestId("folder-menu-delete")).toBeNull();
    });

    it("サーバが断ったら、入力は残したまま、断り文をそのまま出す", async () => {
      口([{ name: "MyDocs", kind: "dir", writable: true }]);
      作る応答 = { status: 409, body: "同じ名前が既にあります" };
      置く();

      await メニューを開く(await 行の名("MyDocs"));
      await userEvent.click(screen.getByTestId("folder-menu-new-dir"));
      const 入力 = await screen.findByTestId("folder-name-input");
      await userEvent.type(入力, "MyDocs{Enter}");

      expect(await screen.findByTestId("folder-name-error")).toHaveTextContent(
        "同じ名前が既にあります",
      );
      // **入力を残す**（やり直せる）
      expect(screen.getByTestId("folder-name-input")).toBeInTheDocument();
    });
  });

  describe("名前を変える（TP4-3）", () => {
    it("ファイルの名前を変えると、口を叩き、新しい名前を知らせる", async () => {
      口([
        { name: "MyDocs", kind: "dir", writable: true },
        { name: "計画.md", kind: "file", writable: true },
      ]);
      const 知らせ = vi.fn();
      ツリーを置く(知らせ);

      await メニューを開く(await 行の名("計画.md"));
      await userEvent.click(screen.getByTestId("folder-menu-rename"));
      const 入力 = (await screen.findByTestId(
        "folder-name-input",
      )) as HTMLInputElement;
      expect(入力.value).toBe("計画.md");
      await userEvent.clear(入力);
      await userEvent.type(入力, "新しい計画.md{Enter}");

      const 改名 = 問い.find((each) => each.url.includes("/entry/rename"));
      expect(改名).toBeDefined();
      const u = new URL(改名!.url, "http://x");
      expect(u.searchParams.get("path")).toBe(`${ROOT}/計画.md`);
      expect(u.searchParams.get("name")).toBe("新しい計画.md");
      await waitFor(() =>
        expect(知らせ).toHaveBeenCalledWith(
          `${ROOT}/計画.md`,
          `${ROOT}/新しい計画.md`,
        ),
      );
    });

    it("フォルダの名前を変えると、古い名前の下の控えを捨てる", async () => {
      口([{ name: "MyDocs", kind: "dir", writable: true }]);
      const 古い枝 = {
        path: `${ROOT}/MyDocs/deep`,
        entries: [],
        truncated: false,
      };
      putListing("local", `${ROOT}/MyDocs/deep`, 古い枝);
      ツリーを置く();

      await メニューを開く(await 行の名("MyDocs"));
      await userEvent.click(screen.getByTestId("folder-menu-rename"));
      const 入力 = (await screen.findByTestId(
        "folder-name-input",
      )) as HTMLInputElement;
      await userEvent.clear(入力);
      await userEvent.type(入力, "MyDev{Enter}");

      await waitFor(() =>
        expect(readListing("local", `${ROOT}/MyDocs/deep`)).toBeNull(),
      );
    });
  });

  describe("入力欄（TP4-6）", () => {
    it("IME の変換中の Enter では確定しない", () => {
      const 確定 = vi.fn();
      const 取り消し = vi.fn();
      render(
        <NameInput
          initial=""
          depth={0}
          onCommit={確定}
          onCancel={取り消し}
        />,
      );
      const 入力 = screen.getByTestId("folder-name-input") as HTMLInputElement;
      入力.value = "へんかん";

      const 合成中 = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
      });
      Object.defineProperty(合成中, "isComposing", { value: true });
      fireEvent(入力, 合成中);
      expect(確定).not.toHaveBeenCalled();

      // **古いブラウザは `keyCode 229` で来る**
      const 古い = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
      Object.defineProperty(古い, "keyCode", { value: 229 });
      fireEvent(入力, 古い);
      expect(確定).not.toHaveBeenCalled();

      // 変換が終わった Enter は、前後の空白を落として確定する
      入力.value = "  名前  ";
      fireEvent.keyDown(入力, { key: "Enter" });
      expect(確定).toHaveBeenCalledWith("名前");
    });

    it("変換中の Enter で取り消しは走らない", () => {
      const 取り消し = vi.fn();
      render(
        <NameInput
          initial=""
          depth={0}
          onCommit={() => {}}
          onCancel={取り消し}
        />,
      );
      const 入力 = screen.getByTestId("folder-name-input");
      const 合成中 = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
      });
      Object.defineProperty(合成中, "isComposing", { value: true });
      fireEvent(入力, 合成中);
      expect(取り消し).not.toHaveBeenCalled();
    });
  });
});
