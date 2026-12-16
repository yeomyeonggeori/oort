// @vitest-environment jsdom

import { act, createElement, createRef, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Channel } from "@momo/core/lib/api";
import { CONFIRM_ARM_MS } from "@/design/ui/confirm-dialog";
import { click, flush, mount, unmount, waitUntil } from "../memory/memoryTestKit";
import { ChannelGithubDialog } from "./ChannelGithubDialog";
import { GH_PUBLIC_CH, GH_WS, choose, overview, q } from "./githubTestKit";

const fetchGithubOverview = vi.hoisted(() => vi.fn());
const unsubscribeGithub = vi.hoisted(() => vi.fn());
const subscribeGithub = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/github/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/github/api")>();
  return {
    ...actual,
    fetchGithubOverview: (...a: unknown[]) => fetchGithubOverview(...a) as unknown,
    unsubscribeGithub: (...a: unknown[]) => unsubscribeGithub(...a) as unknown,
    subscribeGithub: (...a: unknown[]) => subscribeGithub(...a) as unknown,
  };
});

const CHANNEL: Channel = { id: GH_PUBLIC_CH, workspaceId: GH_WS, kind: "public", name: "마케팅", muted: false };
const mine = {
  id: "s-mine",
  channelId: GH_PUBLIC_CH,
  installationId: 4001,
  repository: "yeomyeonggeori/oort",
  repoId: 11,
  features: ["pulls", "issues", "releases"],
  active: true,
  privateConfirmed: true,
  needsReconfirm: false,
};

beforeEach(() => {
  fetchGithubOverview.mockReset();
  unsubscribeGithub.mockReset();
  subscribeGithub.mockReset();
  unsubscribeGithub.mockResolvedValue(undefined);
});
afterEach(() => {
  unmount();
  document.body.innerHTML = "";
});

async function render() {
  mount(
    createElement(ChannelGithubDialog, {
      workspaceId: GH_WS,
      channel: CHANNEL,
      channelTitle: "마케팅",
      open: true,
      onOpenChange: () => undefined,
      opener: createRef<HTMLElement>(),
    }),
    { role: "owner" }
  );
  await flush();
}

describe("채널 ⋮ › GitHub 알림 (네 상태와 막힘)", () => {
  it("읽는 동안은 높이를 지키는 막대가 선다", async () => {
    fetchGithubOverview.mockReturnValue(new Promise(() => undefined));
    await render();
    expect(q("channel-github-dialog")).not.toBeNull();
    expect(document.body.textContent).not.toContain("저장소 더하기");
  });

  it("이 채널의 구독만 보이고 다른 채널 것은 섞이지 않는다", async () => {
    fetchGithubOverview.mockResolvedValue(
      overview({
        subscriptions: [mine, { ...mine, id: "s-other", channelId: "00000000-0000-7000-8000-000000000202", repository: "yeomyeonggeori/billing-internal" }],
      })
    );
    await render();
    await waitUntil(() => q("github-subscriptions") !== null, "구독 목록");
    const rows = document.querySelectorAll('[data-testid="github-subscription-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("yeomyeonggeori/oort");
    expect(rows[0].textContent).toContain("PR, 이슈, 릴리스");
    expect(rows[0].textContent).toContain("비공개 확인함");
    expect(fetchGithubOverview).toHaveBeenCalledWith(GH_WS, GH_PUBLIC_CH);
  });

  it("구독이 없으면 빈 상태 한 줄과 폼이 같이 선다", async () => {
    fetchGithubOverview.mockResolvedValue(overview());
    await render();
    await waitUntil(() => q("github-subscribe-form") !== null, "폼");
    expect(q("channel-github-empty")).not.toBeNull();
  });

  it("해제는 두 단계다: 한 번 눌러서는 요청이 나가지 않는다", async () => {
    fetchGithubOverview.mockResolvedValue(overview({ subscriptions: [mine] }));
    await render();
    await waitUntil(() => q("github-subscription-remove") !== null, "해제 버튼");
    click(q("github-subscription-remove"));
    expect(unsubscribeGithub).toHaveBeenCalledTimes(0);
    const confirm = [...document.querySelectorAll("button")].find((button) => button.textContent === "해제하기");
    click(confirm ?? null);
    await flush();
    expect(unsubscribeGithub).toHaveBeenCalledWith(GH_WS, "s-mine");
  });

  it("다시 확인 필요 구독은 칩과 문장으로 보이고, 확인하면 confirmPrivate 로 다시 구독한다", async () => {
    const stale = { ...mine, needsReconfirm: true };
    fetchGithubOverview.mockResolvedValue(overview({ subscriptions: [stale] }));
    subscribeGithub.mockResolvedValue({ ...stale, needsReconfirm: false });
    await render();
    await waitUntil(() => q("github-subscription-reconfirm") !== null, "다시 확인 버튼");
    const row = q("github-subscription-row");
    expect(row?.textContent).toContain("다시 확인 필요");
    expect(row?.textContent).toContain("다시 확인하기 전까지 알림이 오지 않아요");
    // 한 번 눌러서는 요청이 나가지 않는다: 공개 채널에 비공개일 수 있는 저장소를 연결하는 일이다.
    click(q("github-subscription-reconfirm"));
    expect(subscribeGithub).toHaveBeenCalledTimes(0);
    expect(document.body.textContent).toContain("공개 채널이 됐어요");
    const confirm = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("확인했어요, 다시 구독")
    );
    click(confirm ?? null);
    await flush();
    expect(subscribeGithub).toHaveBeenCalledWith(GH_WS, {
      channelId: mine.channelId,
      installationId: mine.installationId,
      repository: mine.repository,
      features: mine.features,
      confirmPrivate: true,
    });
  });

  it("다시 확인이 필요 없는 구독에는 버튼이 없다", async () => {
    fetchGithubOverview.mockResolvedValue(overview({ subscriptions: [mine] }));
    await render();
    await waitUntil(() => q("github-subscription-remove") !== null, "해제 버튼");
    expect(q("github-subscription-reconfirm")).toBeNull();
    expect(document.body.textContent).not.toContain("다시 확인 필요");
  });

  it("소유자·관리자가 아니면(403) 누가 하는지 말하고 폼은 세우지 않는다", async () => {
    fetchGithubOverview.mockRejectedValue(new ApiError(403, "forbidden"));
    await render();
    await waitUntil(() => q("operator-notice") !== null, "권한 안내");
    expect(document.body.textContent).toContain("소유자와 관리자만");
    expect(q("github-subscriptions")).toBeNull();
    expect(q("channel-github-empty")).toBeNull();
    expect(q("github-subscribe-form")).toBeNull();
  });

  it("옛 서버(404)는 장애가 아니라 중립 문장과 대안으로 접힌다", async () => {
    fetchGithubOverview.mockRejectedValue(new ApiError(404, "not found"));
    await render();
    await waitUntil(() => q("channel-github-load-absent") !== null, "접힘");
    expect(document.body.textContent).toContain("이 서버는 아직 GitHub 알림을 받지 않아요");
    expect(document.body.textContent).not.toContain("다시 시도");
  });

  it("키가 없는 서버(503)는 운영자가 설정을 마쳐야 한다고 말한다", async () => {
    fetchGithubOverview.mockRejectedValue(new ApiError(503, "unavailable"));
    await render();
    await waitUntil(() => document.body.textContent?.includes("서버를 관리하는 분께 알려 주세요") === true, "503 문장");
    expect(q("github-subscribe-form")).toBeNull();
  });

  it("그 밖의 실패는 오류 문장과 다시 시도를 준다", async () => {
    fetchGithubOverview.mockRejectedValueOnce(new ApiError(500, "boom"));
    fetchGithubOverview.mockResolvedValue(overview());
    await render();
    await waitUntil(() => q("channel-github-load") !== null, "오류 배너");
    const retry = [...document.querySelectorAll("button")].find((button) => button.textContent === "다시 시도");
    click(retry ?? null);
    await waitUntil(() => q("github-subscribe-form") !== null, "다시 읽음");
  });

  it("앱이 없으면 운영자 안내와 설정으로 가는 길만 서고 폼은 없다", async () => {
    fetchGithubOverview.mockResolvedValue(overview({ appRegistered: false, installations: [] }));
    await render();
    await waitUntil(() => q("channel-github-no-app") !== null, "앱 없음");
    expect(q("github-subscribe-form")).toBeNull();
    expect(document.body.textContent).toContain("서버를 관리하는 분이 먼저 앱을 만들어야 해요");
  });

  it("연결된 계정이 없거나 모두 멈춰 있으면 연결하러 가는 길만 선다", async () => {
    fetchGithubOverview.mockResolvedValue(overview({ installations: [] }));
    await render();
    await waitUntil(() => q("channel-github-no-installation") !== null, "계정 없음");
    expect(q("github-subscribe-form")).toBeNull();
  });

  it("상위 창에서 비공개 확인 단계의 취소·Esc는 폼 제출 단추로 초점을 돌리고, 요청 중에는 Esc·바깥 누름·닫기가 모두 창을 유지해 요청 1회와 실패 표시를 지킨다 (#7487)", async () => {
    fetchGithubOverview.mockResolvedValue(overview());
    let rejectSub!: (error: unknown) => void;
    subscribeGithub.mockImplementationOnce(
      () => new Promise((_, reject) => {
        rejectSub = reject;
      })
    );

    const onClose = vi.fn();
    function ManagedDialogHost() {
      const [open, setOpen] = useState(true);
      const openerRef = useRef<HTMLButtonElement | null>(null);
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { ref: openerRef, type: "button", "data-testid": "opener", onClick: () => setOpen(true) },
          "열기"
        ),
        open
          ? createElement(ChannelGithubDialog, {
              workspaceId: GH_WS,
              channel: CHANNEL,
              channelTitle: "마케팅",
              open,
              onOpenChange: (next) => {
                setOpen(next);
                if (!next) onClose();
              },
              opener: openerRef,
            })
          : null
      );
    }

    mount(createElement(ManagedDialogHost), { role: "owner" });
    await waitUntil(() => q("github-subscribe-form") !== null, "구독 폼");

    choose(q<HTMLElement>("github-subscribe-repo"), "yeomyeonggeori/billing-internal");
    click(q("github-subscribe-submit"));
    await flush();

    // 확인 단계는 겹친 alertdialog 없이 열리고 취소에 첫 초점이 간다.
    expect(q("channel-github-dialog")).not.toBeNull();
    expect(q("github-private-confirm")).not.toBeNull();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(0);
    expect(document.activeElement).toBe(q("github-private-cancel"));

    // 취소는 상위 창을 닫지 않고 폼으로 돌아와 제출 단추에 초점을 준다.
    click(q("github-private-cancel"));
    await flush();
    expect(q("channel-github-dialog")).not.toBeNull();
    expect(q("github-private-confirm")).toBeNull();
    expect(document.activeElement).toBe(q("github-subscribe-submit"));
    expect(onClose).not.toHaveBeenCalled();

    // 다시 확인 단계에 들어가 Esc를 누르면 상위 창이 닫히지 않고 폼 제출 단추로 초점이 돌아온다.
    click(q("github-subscribe-submit"));
    await flush();
    expect(q("github-private-confirm")).not.toBeNull();
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(q("channel-github-dialog")).not.toBeNull();
    expect(q("github-private-confirm")).toBeNull();
    expect(document.activeElement).toBe(q("github-subscribe-submit"));
    expect(onClose).not.toHaveBeenCalled();
    expect(subscribeGithub).toHaveBeenCalledTimes(0);

    // 다시 확인 단계에서 500ms 보호가 끝난 뒤 확정해 응답을 보류한다.
    click(q("github-subscribe-submit"));
    await flush();
    await vi.waitFor(() => expect(q("github-private-accept")?.dataset.armed).toBe("true"), {
      timeout: CONFIRM_ARM_MS * 3,
    });
    click(q("github-private-accept"));
    await flush();
    expect(subscribeGithub).toHaveBeenCalledTimes(1);
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBe("true");
    expect(q("github-private-cancel")?.getAttribute("aria-disabled")).toBe("true");

    // 요청 중에는 Esc · 바깥 누름 · 닫기 · 취소 · 중복 확정이 모두 창을 유지하고 요청은 1회뿐이다.
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
    });
    click(q("channel-github-close"));
    click(q("github-private-cancel"));
    click(q("github-private-accept"));
    await flush();
    expect(q("channel-github-dialog")).not.toBeNull();
    expect(q("github-private-confirm")).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(subscribeGithub).toHaveBeenCalledTimes(1);

    // 보류된 요청이 실패하면 열려 있는 창 안의 확인 단계에 실패 문장이 그대로 보인다.
    act(() => {
      rejectSub(new ApiError(404, "server wording leaks", "repository_not_in_installation"));
    });
    await waitUntil(() => q("github-subscribe-error") !== null, "구독 실패 표시");
    expect(q("channel-github-dialog")).not.toBeNull();
    expect(q("github-private-confirm")).not.toBeNull();
    expect(q("github-subscribe-error")?.getAttribute("role")).toBe("alert");
    expect(q("github-subscribe-error")?.textContent).toContain("이 설치에서 볼 수 있는 저장소가 아니에요");
    expect(document.body.textContent).not.toContain("server wording leaks");
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBeNull();

    // 요청이 끝난 뒤에는 Esc로 폼에 돌아와 제출 단추에 초점을 받고, 평상시 바깥 누름·닫기·Esc로 창이 닫힌다.
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(q("channel-github-dialog")).not.toBeNull();
    expect(q("github-private-confirm")).toBeNull();
    expect(document.activeElement).toBe(q("github-subscribe-submit"));

    act(() => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(q("channel-github-dialog")).toBeNull();

    click(q("opener"));
    await waitUntil(() => q("channel-github-close") !== null, "재열림 닫기 단추");
    click(q("channel-github-close"));
    await flush();
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(q("channel-github-dialog")).toBeNull();

    click(q("opener"));
    await waitUntil(() => q("github-subscribe-form") !== null, "재열림 폼");
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(q("channel-github-dialog")).toBeNull();
  });

  it.each([
    "duplicate-confirm",
    "close-button",
    "cancel-button",
    "escape",
    "outside-pointerdown",
  ] as const)(
    "첫 확정 직후 화면 갱신 전(%s)에도 동기 잠금이 즉시 작동해 요청 1회·두 창 상태·실패 표시를 지킨다 (#7487)",
    async (racingInput) => {
      fetchGithubOverview.mockResolvedValue(overview());
      let rejectSub!: (error: unknown) => void;
      subscribeGithub.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSub = reject;
          })
      );

      const onClose = vi.fn();
      function ManagedDialogHost() {
        const [open, setOpen] = useState(true);
        const openerRef = useRef<HTMLButtonElement | null>(null);
        return createElement(
          "div",
          null,
          createElement("button", { ref: openerRef, type: "button", "data-testid": "opener" }, "열기"),
          open
            ? createElement(ChannelGithubDialog, {
                workspaceId: GH_WS,
                channel: CHANNEL,
                channelTitle: "마케팅",
                open,
                onOpenChange: (next) => {
                  setOpen(next);
                  if (!next) onClose();
                },
                opener: openerRef,
              })
            : null
        );
      }

      mount(createElement(ManagedDialogHost), { role: "owner" });
      await waitUntil(() => q("github-subscribe-form") !== null, "구독 폼");

      choose(q<HTMLElement>("github-subscribe-repo"), "yeomyeonggeori/billing-internal");
      click(q("github-subscribe-submit"));
      await flush();
      await vi.waitFor(() => expect(q("github-private-accept")?.dataset.armed).toBe("true"), {
        timeout: CONFIRM_ARM_MS * 3,
      });

      const accept = q<HTMLButtonElement>("github-private-accept")!;
      const cancel = q<HTMLButtonElement>("github-private-cancel")!;
      const closeBtn = q<HTMLButtonElement>("channel-github-close")!;

      const fireRacingInput = () => {
        if (racingInput === "duplicate-confirm") {
          accept.click();
        } else if (racingInput === "close-button") {
          closeBtn.click();
        } else if (racingInput === "cancel-button") {
          cancel.click();
        } else if (racingInput === "escape") {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        } else {
          document.body.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
        }
      };

      // 1) 첫 확정 직후 React 커밋도 일어나기 전 같은 틱 안에서 곧장 경합 입력을 보낸다.
      act(() => {
        accept.click();
        fireRacingInput();
      });

      // 2) flush()(setTimeout) 없이 마이크로태스크만 넘겨 첫 구독 함수가 1회 호출된 직후에도
      //    React Query 타이머 알림 전 시점에 같은 경합 입력을 한 번 더 확인한다.
      await Promise.resolve();
      await Promise.resolve();
      expect(subscribeGithub).toHaveBeenCalledTimes(1);
      act(() => {
        fireRacingInput();
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(subscribeGithub).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
      expect(q("channel-github-dialog")).not.toBeNull();
      expect(q("github-private-confirm")).not.toBeNull();
      expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBe("true");
      expect(q("github-private-cancel")?.getAttribute("aria-disabled")).toBe("true");

      // 보류된 요청이 실패하면 잠금이 풀리고 확인 단계에 실패 문장이 보인다.
      act(() => {
        rejectSub(new ApiError(404, "server wording leaks", "repository_not_in_installation"));
      });
      await waitUntil(() => q("github-subscribe-error") !== null, "구독 실패 표시");
      expect(q("channel-github-dialog")).not.toBeNull();
      expect(q("github-private-confirm")).not.toBeNull();
      expect(q("github-subscribe-error")?.getAttribute("role")).toBe("alert");
      expect(q("github-subscribe-error")?.textContent).toContain("이 설치에서 볼 수 있는 저장소가 아니에요");
      expect(document.body.textContent).not.toContain("server wording leaks");
      expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBeNull();

      // 실패 뒤 잠금이 풀렸으므로 닫기가 정상 동작한다.
      click(q("channel-github-close"));
      await flush();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(q("channel-github-dialog")).toBeNull();
    }
  );

  it("첫 확정 직후 동기 잠금이 성공 응답 뒤에도 풀려 상위 창을 닫을 수 있다 (#7487)", async () => {
    fetchGithubOverview.mockResolvedValue(overview());
    let resolveSub!: (value: typeof mine) => void;
    subscribeGithub.mockImplementationOnce(
      () =>
        new Promise<typeof mine>((resolve) => {
          resolveSub = resolve;
        })
    );

    const onClose = vi.fn();
    function ManagedDialogHost() {
      const [open, setOpen] = useState(true);
      const openerRef = useRef<HTMLButtonElement | null>(null);
      return createElement(
        "div",
        null,
        createElement("button", { ref: openerRef, type: "button", "data-testid": "opener" }, "열기"),
        open
          ? createElement(ChannelGithubDialog, {
              workspaceId: GH_WS,
              channel: CHANNEL,
              channelTitle: "마케팅",
              open,
              onOpenChange: (next) => {
                setOpen(next);
                if (!next) onClose();
              },
              opener: openerRef,
            })
          : null
      );
    }

    mount(createElement(ManagedDialogHost), { role: "owner" });
    await waitUntil(() => q("github-subscribe-form") !== null, "구독 폼");

    choose(q<HTMLElement>("github-subscribe-repo"), "yeomyeonggeori/billing-internal");
    click(q("github-subscribe-submit"));
    await flush();
    await vi.waitFor(() => expect(q("github-private-accept")?.dataset.armed).toBe("true"), {
      timeout: CONFIRM_ARM_MS * 3,
    });

    const accept = q<HTMLButtonElement>("github-private-accept")!;
    const closeBtn = q<HTMLButtonElement>("channel-github-close")!;
    act(() => {
      accept.click();
      accept.click();
      closeBtn.click();
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(subscribeGithub).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBe("true");

    act(() => {
      resolveSub({ ...mine, repository: "yeomyeonggeori/billing-internal" });
    });
    await waitUntil(() => q("github-subscribe-done") !== null, "구독 완료 표시");
    expect(q("github-private-confirm")).toBeNull();
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBeNull();

    click(q("channel-github-close"));
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(q("channel-github-dialog")).toBeNull();
  });

  it("구독 요청 중 별도 해제 뒤 목록 재조회가 실패해도 기존 폼·확인 단계·진행 잠금을 유지한다 (#7487)", async () => {
    fetchGithubOverview
      .mockResolvedValueOnce(overview({ subscriptions: [mine] }))
      .mockRejectedValueOnce(new ApiError(500, "refetch boom"));
    let rejectSub!: (error: unknown) => void;
    subscribeGithub.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSub = reject;
        })
    );

    const onClose = vi.fn();
    function ManagedDialogHost() {
      const [open, setOpen] = useState(true);
      const openerRef = useRef<HTMLButtonElement | null>(null);
      return createElement(
        "div",
        null,
        createElement("button", { ref: openerRef, type: "button", "data-testid": "opener" }, "열기"),
        open
          ? createElement(ChannelGithubDialog, {
              workspaceId: GH_WS,
              channel: CHANNEL,
              channelTitle: "마케팅",
              open,
              onOpenChange: (next) => {
                setOpen(next);
                if (!next) onClose();
              },
              opener: openerRef,
            })
          : null
      );
    }

    mount(createElement(ManagedDialogHost), { role: "owner" });
    await waitUntil(() => q("github-subscriptions") !== null && q("github-subscribe-form") !== null, "목록과 폼");

    choose(q<HTMLElement>("github-subscribe-repo"), "yeomyeonggeori/billing-internal");
    click(q("github-subscribe-submit"));
    await flush();
    await vi.waitFor(() => expect(q("github-private-accept")?.dataset.armed).toBe("true"), {
      timeout: CONFIRM_ARM_MS * 3,
    });

    // 구독 요청을 보류 상태로 둔 채, 위 목록에서 해제를 실행해 재조회 실패(500)를 일으킨다.
    click(q("github-private-accept"));
    await Promise.resolve();
    await Promise.resolve();
    expect(subscribeGithub).toHaveBeenCalledTimes(1);

    click(q("github-subscription-remove"));
    const removeConfirm = [...document.querySelectorAll("button")].find((button) => button.textContent === "해제하기");
    click(removeConfirm ?? null);
    await waitUntil(() => q("channel-github-load") !== null, "재조회 실패 배너");

    // 재조회 오류가 나도 기존 폼·확인 단계·잠금이 교체되거나 풀리지 않는다.
    expect(q("github-subscribe-form")).not.toBeNull();
    expect(q("github-private-confirm")).not.toBeNull();
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBe("true");
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
    });
    click(q("channel-github-close"));
    click(q("github-private-cancel"));
    click(q("github-private-accept"));
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(q("channel-github-dialog")).not.toBeNull();
    expect(q("github-private-confirm")).not.toBeNull();
    expect(subscribeGithub).toHaveBeenCalledTimes(1);

    // 보류된 구독이 실패로 끝나면 보존된 확인 단계에 오류 문장이 보이고 잠금이 풀린다.
    act(() => {
      rejectSub(new ApiError(404, "server wording leaks", "repository_not_in_installation"));
    });
    await waitUntil(() => q("github-subscribe-error") !== null, "보존된 확인 단계 오류");
    expect(q("github-subscribe-error")?.getAttribute("role")).toBe("alert");
    expect(q("github-subscribe-error")?.textContent).toContain("이 설치에서 볼 수 있는 저장소가 아니에요");
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBeNull();
  });

  it("이전 구독 데이터가 있는 상태에서 재조회가 403으로 거부되면 목록과 폼을 숨기고 권한 안내만 남긴다 (#7487)", async () => {
    fetchGithubOverview
      .mockResolvedValueOnce(overview({ subscriptions: [mine] }))
      .mockRejectedValueOnce(new ApiError(403, "forbidden"));
    await render();
    await waitUntil(() => q("github-subscriptions") !== null && q("github-subscribe-form") !== null, "목록과 폼");

    click(q("github-subscription-remove"));
    const removeConfirm = [...document.querySelectorAll("button")].find((button) => button.textContent === "해제하기");
    click(removeConfirm ?? null);
    await waitUntil(() => q("operator-notice") !== null, "재조회 권한 거부 안내");

    expect(document.body.textContent).toContain("소유자와 관리자만");
    expect(q("github-subscriptions")).toBeNull();
    expect(q("channel-github-empty")).toBeNull();
    expect(q("github-subscribe-form")).toBeNull();
    expect(q("github-subscribe-submit")).toBeNull();
    expect(document.body.textContent).not.toContain("yeomyeonggeori/oort");
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBeNull();
  });

  it("구독 요청이 진행 중일 때 재조회가 403으로 거부되면 목록과 폼은 숨기되 상위 창 잠금과 최종 결과 안내를 유지한다 (#7487)", async () => {
    fetchGithubOverview
      .mockResolvedValueOnce(overview({ subscriptions: [mine] }))
      .mockRejectedValueOnce(new ApiError(403, "forbidden"));
    let rejectSub!: (error: unknown) => void;
    subscribeGithub.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSub = reject;
        })
    );

    const onClose = vi.fn();
    function ManagedDialogHost() {
      const [open, setOpen] = useState(true);
      const openerRef = useRef<HTMLButtonElement | null>(null);
      return createElement(
        "div",
        null,
        createElement("button", { ref: openerRef, type: "button", "data-testid": "opener" }, "열기"),
        open
          ? createElement(ChannelGithubDialog, {
              workspaceId: GH_WS,
              channel: CHANNEL,
              channelTitle: "마케팅",
              open,
              onOpenChange: (next) => {
                setOpen(next);
                if (!next) onClose();
              },
              opener: openerRef,
            })
          : null
      );
    }

    mount(createElement(ManagedDialogHost), { role: "owner" });
    await waitUntil(() => q("github-subscriptions") !== null && q("github-subscribe-form") !== null, "목록과 폼");

    choose(q<HTMLElement>("github-subscribe-repo"), "yeomyeonggeori/billing-internal");
    click(q("github-subscribe-submit"));
    await flush();
    await vi.waitFor(() => expect(q("github-private-accept")?.dataset.armed).toBe("true"), {
      timeout: CONFIRM_ARM_MS * 3,
    });

    click(q("github-private-accept"));
    await Promise.resolve();
    await Promise.resolve();
    expect(subscribeGithub).toHaveBeenCalledTimes(1);

    click(q("github-subscription-remove"));
    const removeConfirm = [...document.querySelectorAll("button")].find((button) => button.textContent === "해제하기");
    click(removeConfirm ?? null);
    await waitUntil(() => q("operator-notice") !== null, "진행 중 권한 거부 안내");

    // 권한 거부 직후 이전 목록·폼·확인 단계는 즉시 숨기고, 상위 창 잠금만 유지한다.
    expect(document.body.textContent).toContain("소유자와 관리자만");
    expect(q("github-subscriptions")).toBeNull();
    expect(q("github-subscribe-form")).toBeNull();
    expect(q("github-private-confirm")).toBeNull();
    expect(document.body.textContent).not.toContain("yeomyeonggeori/oort");
    expect(q("channel-github-subscribe-pending")?.getAttribute("role")).toBe("status");
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBe("true");

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
    });
    click(q("channel-github-close"));
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(q("channel-github-dialog")).not.toBeNull();

    // 이미 보낸 요청이 실패로 끝나면 상위 창에서 결과를 보여 주고 잠금을 푼다.
    act(() => {
      rejectSub(new ApiError(403, "server wording leaks"));
    });
    await waitUntil(() => q("github-subscribe-error") !== null, "상위 창 구독 실패 안내");
    expect(q("operator-notice")).not.toBeNull();
    expect(q("github-subscriptions")).toBeNull();
    expect(q("github-subscribe-form")).toBeNull();
    expect(q("channel-github-subscribe-pending")).toBeNull();
    expect(q("github-subscribe-error")?.getAttribute("role")).toBe("alert");
    expect(q("github-subscribe-error")?.textContent).toContain("소유자나 관리자만 할 수 있어요");
    expect(document.body.textContent).not.toContain("server wording leaks");
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBeNull();

    click(q("channel-github-close"));
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(q("channel-github-dialog")).toBeNull();
  });

  it("구독 요청 중 연결이 사라져 폼이 내려가도 최종 구독 실패 문구를 상위 창에서 읽을 수 있다 (#7487)", async () => {
    fetchGithubOverview
      .mockResolvedValueOnce(overview({ subscriptions: [mine] }))
      .mockResolvedValueOnce(overview({ subscriptions: [], installations: [] }));
    let rejectSub!: (error: unknown) => void;
    subscribeGithub.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSub = reject;
        })
    );

    const onClose = vi.fn();
    function ManagedDialogHost() {
      const [open, setOpen] = useState(true);
      const openerRef = useRef<HTMLButtonElement | null>(null);
      return createElement(
        "div",
        null,
        createElement("button", { ref: openerRef, type: "button", "data-testid": "opener" }, "열기"),
        open
          ? createElement(ChannelGithubDialog, {
              workspaceId: GH_WS,
              channel: CHANNEL,
              channelTitle: "마케팅",
              open,
              onOpenChange: (next) => {
                setOpen(next);
                if (!next) onClose();
              },
              opener: openerRef,
            })
          : null
      );
    }

    mount(createElement(ManagedDialogHost), { role: "owner" });
    await waitUntil(() => q("github-subscriptions") !== null && q("github-subscribe-form") !== null, "목록과 폼");

    choose(q<HTMLElement>("github-subscribe-repo"), "yeomyeonggeori/billing-internal");
    click(q("github-subscribe-submit"));
    await flush();
    await vi.waitFor(() => expect(q("github-private-accept")?.dataset.armed).toBe("true"), {
      timeout: CONFIRM_ARM_MS * 3,
    });

    click(q("github-private-accept"));
    await Promise.resolve();
    await Promise.resolve();
    expect(subscribeGithub).toHaveBeenCalledTimes(1);

    click(q("github-subscription-remove"));
    const removeConfirm = [...document.querySelectorAll("button")].find((button) => button.textContent === "해제하기");
    click(removeConfirm ?? null);
    await waitUntil(() => fetchGithubOverview.mock.calls.length >= 2, "빈 설치 목록 재조회");
    await flush();

    // 요청 중에는 확인 단계와 잠금이 유지된다.
    expect(q("github-private-confirm")).not.toBeNull();
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBe("true");
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
    });
    click(q("channel-github-close"));
    click(q("github-private-cancel"));
    click(q("github-private-accept"));
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(subscribeGithub).toHaveBeenCalledTimes(1);

    // 구독 요청이 실패로 끝나면 연결 안내로 바뀌더라도 최종 오류 알림이 상위 창에 남고 잠금이 풀린다.
    act(() => {
      rejectSub(new ApiError(404, "server wording leaks", "repository_not_in_installation"));
    });
    await waitUntil(
      () => q("channel-github-no-installation") !== null && q("github-subscribe-error") !== null,
      "연결 없음 안내와 구독 실패 알림"
    );
    expect(q("github-subscribe-form")).toBeNull();
    expect(q("github-private-confirm")).toBeNull();
    expect(q("github-subscribe-error")?.getAttribute("role")).toBe("alert");
    expect(q("github-subscribe-error")?.textContent).toContain("이 설치에서 볼 수 있는 저장소가 아니에요");
    expect(document.body.textContent).not.toContain("server wording leaks");
    expect(q("channel-github-close")?.getAttribute("aria-disabled")).toBeNull();

    click(q("channel-github-close"));
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(q("channel-github-dialog")).toBeNull();
  });
});
