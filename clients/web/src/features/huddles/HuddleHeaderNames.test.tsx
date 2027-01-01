// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Huddle } from "@momo/core/lib/api";
import { HuddleHeaderControl, HuddleHeaderNames } from "./HuddleHeaderControl";
import { huddleControlShown, huddleNamesTarget } from "@momo/core/features/huddles/huddleModel";
import type { HuddleController } from "./useHuddle";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// =============================================================================
// 허들 참가자 이름 글은 Live 칩 밖, 제목 칸의 꼬리로 옮겨 갔다 (#5184).
//
// 칩 폭이 컨트롤 묶음의 기본 폭을 부풀려 제목이 먼저 깎이던 결함을 고친 구조의 약속이다. 폭이 실제로 어떻게 나뉘는지(이름 글이
// 제목이 다 선 뒤 남는 폭만 받는지)는 `gate:channel-header-fit`이 실브라우저에서 잰다. 여기서는 **누가 언제 서는가**를 잰다:
//   - 이름 글(`HuddleHeaderNames`)과 허들 컨트롤(`HuddleHeaderControl`)이 같은 판단으로 선다(칩 없는 이름·이름 없는 칩 금지).
//   - 칩은 이름을 품지 않지만 전문은 낭독(`sr-only`)과 `title`에 남는다.
//   - ChatShell이 ⋮를 허들 컨트롤과 묶을지 정하는 `huddleControlShown`은 실제 렌더와 갈라지지 않는다.
// =============================================================================

// 마이크 장치 목록은 브라우저 장치 API가 없는 jsdom에서 시험의 관심사가 아니다.
vi.mock("@/features/huddles/useAudioInputDevices", () => ({
  useAudioInputDevices: () => ({ devices: [], permission: "prompt" }),
}));

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
// 이 시험은 예전부터 한국어 화면의 글을 잡았다: 제품과 같은 한국어 사전으로 감싸 그대로 잡는다(#6020).
let ko: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
});

function mount(element: ReactElement): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(createElement(LocaleProvider, { locale: ko, children: element }));
  });
  return host;
}

function huddleController(over: Partial<HuddleController> = {}): HuddleController {
  return {
    status: "ready",
    active: null,
    joined: false,
    muted: false,
    busy: null,
    notice: null,
    microphoneDeviceId: "",
    microphoneGainPercent: 100,
    retry: vi.fn(),
    startOrJoin: vi.fn(async () => undefined),
    leave: vi.fn(async () => undefined),
    toggleMicrophone: vi.fn(async () => undefined),
    setMicrophoneDevice: vi.fn(async () => undefined),
    setMicrophoneGain: vi.fn(),
    ...over,
  };
}

const NAMES = ["Nadia Rahman — 제품 디자인 운영", "김도현 — 웹 클라이언트 담당", "이도현", "팀원 1", "팀원 2"];
const SUMMARY = "Nadia Rahman — 제품 디자인 운영, 김도현 — 웹 클라이언트 담당 외 3명";

function activeHuddle(): Huddle {
  return {
    id: "00000000-0000-7000-8000-000000000643",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    channelId: "00000000-0000-7000-8000-000000000201",
    startedBy: "00000000-0000-7000-8000-000000000101",
    startedAtMs: 1,
    participants: NAMES.map((displayName, index) => ({
      memberId: `00000000-0000-7000-8000-00000000070${index}`,
      displayName,
      joinedAtMs: index,
    })),
  };
}

type Status = HuddleController["status"];
const STATUSES: Status[] = ["loading", "ready", "unconfigured", "error"];

describe("#5184 이름 글이 서는 때(huddleNamesTarget)", () => {
  it("참가 중이면 REST 투영의 어떤 상태보다 앞서 서 있는 허들을 돌려준다", () => {
    for (const status of STATUSES) {
      for (const offline of [false, true]) {
        const active = activeHuddle();
        expect(huddleNamesTarget(huddleController({ joined: true, status, active }), offline)).toBe(active);
      }
    }
    expect(huddleNamesTarget(huddleController({ joined: true, active: null }), false)).toBeNull();
  });

  it("참가 전에는 오프라인·불러오는 중·허들 없는 서버·오류에서 서지 않고, 준비된 서 있는 허들에서만 선다", () => {
    const active = activeHuddle();
    expect(huddleNamesTarget(huddleController({ status: "ready", active }), false)).toBe(active);
    expect(huddleNamesTarget(huddleController({ status: "ready", active }), true)).toBeNull();
    for (const status of ["loading", "unconfigured", "error"] as const) {
      expect(huddleNamesTarget(huddleController({ status, active }), false)).toBeNull();
    }
    // 서 있는 허들이 없으면 이름도 없다.
    expect(huddleNamesTarget(huddleController({ status: "ready", active: null }), false)).toBeNull();
  });
});

describe("#5184 이름 글 렌더(HuddleHeaderNames)", () => {
  it("전문 요약을 aria-hidden 글로 그린다(칩이 같은 전문을 낭독한다)", () => {
    const host = mount(
      createElement(HuddleHeaderNames, {
        huddle: huddleController({ active: activeHuddle() }),
        offline: false,
      })
    );
    const names = host.querySelector('[data-testid="huddle-participants"]');
    expect(names).not.toBeNull();
    expect(names?.textContent).toBe(SUMMARY);
    expect(names?.getAttribute("aria-hidden")).toBe("true");
    // 말줄임된 이름 글 위에서도 전문이 뜬다: 칩의 title과 같은 글.
    expect(names?.getAttribute("title")).toBe(NAMES.join(", "));
    expect(names?.className).toContain("channel-head-names");
    // 참가 전에는 칩과 함께 양보하는 규칙(`[data-joined]`)을 받지 않는다: 참가 단추 옆 칩은 허들이 열려 있다는 유일한 표지다.
    expect(names?.hasAttribute("data-joined")).toBe(false);
  });

  it("참가 중에도 칩이 양보하지 않으니 이름 글도 양보 표지를 받지 않는다(#2766)", () => {
    const host = mount(
      createElement(HuddleHeaderNames, {
        huddle: huddleController({ joined: true, active: activeHuddle() }),
        offline: false,
      })
    );
    expect(host.querySelector('[data-testid="huddle-participants"]')?.hasAttribute("data-joined")).toBe(false);
  });

  it("서지 않을 때는 아무것도 그리지 않는다", () => {
    const host = mount(
      createElement(HuddleHeaderNames, {
        huddle: huddleController({ status: "unconfigured", active: activeHuddle() }),
        offline: false,
      })
    );
    expect(host.querySelector('[data-testid="huddle-participants"]')).toBeNull();
    expect(host.innerHTML).toBe("");
  });
});

describe("#5184 Live 칩은 이름을 품지 않지만 전문은 낭독과 title에 남는다", () => {
  it("서 있는 허들의 칩: 이름 글 없음, sr-only 전문, title에 전체 이름, 폰 폭의 인원수", () => {
    const host = mount(
      createElement(HuddleHeaderControl, {
        huddle: huddleController({ active: activeHuddle() }),
        offline: false,
      })
    );
    const chip = host.querySelector('[data-testid="huddle-live"]');
    expect(chip).not.toBeNull();
    // 칩 안에는 보이는 이름 글(huddle-participants)이 없다: 있으면 그 글 폭이 컨트롤 묶음을 부풀린다.
    expect(chip?.querySelector('[data-testid="huddle-participants"]')).toBeNull();
    expect(host.querySelector('[data-testid="huddle-participants"]')).toBeNull();
    // 낭독은 「무엇의 몇 명인지」(칩 말) 뒤에 참가자 전문이 한 곳에서 이어진다(#2766).
    expect(chip?.querySelector(".sr-only")?.textContent).toBe(`통화 중, 5명. ${SUMMARY}`);
    expect(chip?.getAttribute("title")).toBe(NAMES.join(", "));
    expect(chip?.getAttribute("data-huddle-chip")).toBe("live");
    // 인원수는 모든 폭에서 선다(옛 규칙은 폰 폭에서만 보였다).
    const count = chip?.querySelector('[data-testid="huddle-participant-count"]');
    expect(count?.textContent).toBe("5");
    expect(count?.className).not.toContain("mobile-only");
    // 보이는 라벨은 aria-hidden이라 스크린리더가 .sr-only와 겹쳐 두 번 읽지 않는다.
    const visibleLabel = chip?.firstElementChild;
    expect(visibleLabel?.getAttribute("aria-hidden")).toBe("true");
    // 시안 U1 · U2: 남이 연 허들의 머리 참가 단추는 글자가 있는 초록 알약 「참가」다.
    const join = host.querySelector<HTMLButtonElement>('[data-testid="huddle-join"]');
    expect(join).not.toBeNull();
    expect(join?.textContent).toBe("참가");
    expect(join?.className).toContain("bg-ok");
    expect(join?.className).not.toContain("bg-primary");
    expect(join?.className).toContain("text-surface");
    expect(join?.className).not.toContain("text-on-primary");
    expect(join?.className).toContain("rounded-button");
    expect(join?.className).toContain("h-control");
    expect(join?.className).not.toContain("h-control-sm");
    expect(join?.className).not.toContain("tap-target");
    expect(join?.className).toContain("px-4");
    expect(join?.className).toContain("button-text-sm");
    expect(join?.className).not.toContain("text-code");
    expect(join?.className).toContain("font-semibold");
    expect(join?.className).toContain("focus-visible:focus-ring");
    expect(join?.className).toContain("focus-ring-on-primary");
    expect(join?.className).not.toContain("focus-ring-on-fill");
    expect(join?.className).toContain("channel-head-join-pill");
  });

  it("참가 알약이 진행 중(busy)일 때 aria-busy와 돌림 표시가 서고 중복 클릭이 막힌다", () => {
    const controller = huddleController({ active: activeHuddle(), busy: "start-or-join" });
    const host = mount(
      createElement(HuddleHeaderControl, {
        huddle: controller,
        offline: false,
      })
    );
    const join = host.querySelector<HTMLButtonElement>('[data-testid="huddle-join"]');
    expect(join?.getAttribute("aria-busy")).toBe("true");
    expect(join?.querySelector("[data-button-busy-spinner]")).not.toBeNull();
    act(() => {
      join?.click();
    });
    expect(controller.startOrJoin).not.toHaveBeenCalled();
  });

  it("시안 U8-5 가득 참(15명): 칩은 「통화 중 15」 그대로 두고 옆에 잠긴 알약 「가득 찼어요」를 세운다", () => {
    const fullHuddle: Huddle = {
      ...activeHuddle(),
      participants: Array.from({ length: 15 }, (_, index) => ({
        memberId: `00000000-0000-7000-8000-0000000007${String(index).padStart(2, "0")}`,
        displayName: `팀원 ${index + 1}`,
        joinedAtMs: index,
      })),
    };
    const controller = huddleController({ active: fullHuddle });
    const host = mount(
      createElement(HuddleHeaderControl, {
        huddle: controller,
        offline: false,
      })
    );
    const chip = host.querySelector('[data-testid="huddle-live"]');
    expect(chip?.getAttribute("data-huddle-chip")).toBe("live");
    expect(chip?.textContent).toContain("통화 중");
    expect(chip?.textContent).not.toContain("가득 찼어요");
    expect(chip?.querySelector('[data-testid="huddle-participant-count"]')?.textContent).toBe("15");

    const locked = host.querySelector<HTMLButtonElement>('[data-testid="huddle-join"]');
    expect(locked).not.toBeNull();
    expect(locked?.getAttribute("aria-disabled")).toBe("true");
    expect(locked?.getAttribute("aria-label")).toBe("가득 찼어요");
    expect(locked?.textContent).toBe("가득 찼어요");
    expect(locked?.className).toContain("bg-control");
    expect(locked?.className).toContain("text-ink-muted");
    expect(locked?.className).toContain("rounded-button");
    expect(locked?.className).toContain("h-control");
    expect(locked?.className).not.toContain("h-control-sm");
    expect(locked?.className).not.toContain("tap-target");
    expect(locked?.className).toContain("button-text-sm");
    expect(locked?.className).not.toContain("text-code");
    expect(locked?.className).toContain("channel-head-join-pill");
    act(() => {
      locked?.click();
    });
    expect(controller.startOrJoin).not.toHaveBeenCalled();
  });
});

describe("#2766 참가 중의 머리는 「참가 중 N」 칩 하나이고 낭독도 한 곳이다", () => {
  it("칩은 양보하지 않고(래퍼 없음), 참가자 전문은 칩 안에서 한 번만 읽히며, 마이크 · 나가기는 머리에 없다", () => {
    const host = mount(
      createElement(HuddleHeaderControl, {
        huddle: huddleController({ joined: true, active: activeHuddle() }),
        offline: false,
      })
    );
    const spoken = Array.from(host.querySelectorAll(".sr-only")).filter((element) =>
      (element.textContent ?? "").includes(SUMMARY)
    );
    expect(spoken).toHaveLength(1);
    expect(spoken[0]?.textContent).toBe(`참가 중, 5명. ${SUMMARY}`);
    const chip = host.querySelector('[data-testid="huddle-live"]');
    expect(chip?.getAttribute("data-huddle-chip")).toBe("joined");
    expect(spoken[0]?.closest('[data-testid="huddle-live"]')).toBe(chip);
    // 양보 래퍼가 없다: 칩이 머리가 좁다고 사라지면 「지금 통화 중」을 말하는 표지가 없어진다.
    expect(host.querySelector(".channel-head-live-joined")).toBeNull();
    expect(chip?.getAttribute("title")).toBe(NAMES.join(", "));
    // 마이크 · 나가기는 떠 있는 줄에 한 벌만 있다.
    expect(host.querySelector('[data-testid="huddle-leave"]')).toBeNull();
    expect(host.querySelector('[data-testid="huddle-microphone"]')).toBeNull();
  });
});

describe("#5206 huddleControlShown은 HuddleHeaderControl이 실제로 그리는 때와 같다", () => {
  const cases: Array<{ name: string; huddle: Partial<HuddleController>; offline: boolean }> = [];
  for (const status of STATUSES) {
    for (const offline of [false, true]) {
      cases.push({ name: `${status} · 오프라인 ${offline}`, huddle: { status, active: activeHuddle() }, offline });
      cases.push({ name: `${status} · 오프라인 ${offline} · 서 있는 허들 없음`, huddle: { status, active: null }, offline });
    }
  }
  for (const { name, huddle, offline } of cases) {
    it(`${name}`, () => {
      const controller = huddleController(huddle);
      const host = mount(createElement(HuddleHeaderControl, { huddle: controller, offline }));
      const drew = host.querySelector("*") !== null;
      expect(huddleControlShown(controller)).toBe(drew);
      // 일치만 재면 판단 함수와 컨트롤이 같이 틀려도 초록이다: 절대 기대도 못 박는다. 참가 전에는 허들 없는 서버면 아무것도 안 그린다.
      expect(drew).toBe(controller.status !== "unconfigured");
      // 끊긴 동안에는 무엇이 서 있었든 흐린 시작 단추 하나다: 지난 「통화 중」도, 돌림 표시도, 다시 불러오기도 없다(#8126).
      if (offline && drew) {
        expect(Array.from(host.querySelectorAll("[data-testid]"), (el) => el.getAttribute("data-testid"))).toEqual(["huddle-surface", "huddle-start"]);
      }
    });
  }

  it("참가 중이면 늘 그린다(오프라인이어도 나가기는 쓸 수 있다)", () => {
    for (const offline of [false, true]) {
      const controller = huddleController({ joined: true, active: activeHuddle() });
      const host = mount(createElement(HuddleHeaderControl, { huddle: controller, offline }));
      // 참가 중에는 오프라인이어도 칩이 서 있다(통화는 소리가 붙어 있는 동안 이어진다). 나가기는 떠 있는 줄이 맡는다(#2766).
      expect(host.querySelector('[data-huddle-chip="joined"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="huddle-leave"]')).toBeNull();
      expect(huddleControlShown(controller)).toBe(true);
    }
  });

  it("한 번 준비된 채널(허들 없음)을 다시 읽는 동안(refreshing)에도 같은 34px 테두리 버튼 · 자리 · 초점을 지키고 누름만 막는다 (#6468)", () => {
    const classTokens = (el: Element | null) =>
      (el?.className ?? "").split(/\s+/).filter(Boolean);
    const rerender = (huddle: HuddleController) => {
      act(() => {
        mountedRoot?.render(
          createElement(LocaleProvider, {
            locale: ko,
            children: createElement(HuddleHeaderControl, { huddle, offline: false }),
          })
        );
      });
    };

    // (1) 준비 상태(허들 없음)에서 시작 단추가 서고 초점을 얻는다.
    const startOrJoin = vi.fn(async () => undefined);
    const settledIdle = huddleController({
      status: "ready",
      active: null,
      refreshing: false,
      startOrJoin,
    });
    const host = mount(
      createElement(HuddleHeaderControl, { huddle: settledIdle, offline: false })
    );
    const startSettled = host.querySelector<HTMLButtonElement>('[data-testid="huddle-start"]');
    expect(startSettled).not.toBeNull();
    expect(startSettled?.tagName).toBe("BUTTON");
    expect(host.querySelector('[data-testid="huddle-loading"]')).toBeNull();
    const settledTokens = classTokens(startSettled);
    expect(settledTokens).toContain("size-icon-button");
    expect(settledTokens).toContain("rounded-md");
    expect(settledTokens).toContain("border");
    expect(settledTokens).toContain("border-line");
    expect(settledTokens).toContain("contrast-more:border-line-strong");

    act(() => {
      startSettled?.focus();
    });
    expect(document.activeElement).toBe(startSettled);

    // (2) 다시 읽는 중(refreshing=true): 같은 <button> 요소 · 같은 크기/테두리 클래스 · 같은 아이콘을 유지해
    // 깜빡임과 2px 밀림을 막고, 초점을 유지한 채 누름만 막는다.
    const refreshingIdle = huddleController({
      status: "ready",
      active: null,
      refreshing: true,
      startOrJoin,
    });
    rerender(refreshingIdle);
    expect(host.querySelector('[data-testid="huddle-loading"]')).toBeNull();
    const startRefreshing = host.querySelector<HTMLButtonElement>('[data-testid="huddle-start"]');
    expect(startRefreshing).toBe(startSettled);
    expect(startRefreshing?.tagName).toBe("BUTTON");
    // 잠긴 동안에는 기본 변형의 눌림 시각(`press`) 하나를 내려놓아 같은 이름이 한 번만 남는다(#8126). 크기 · 테두리 · 자리를 정하는 클래스는 그대로다.
    expect(new Set(classTokens(startRefreshing))).toEqual(new Set(settledTokens));
    expect(startRefreshing?.querySelector(".spinner-busy")).toBeNull();
    expect(startRefreshing?.disabled).toBe(false);
    expect(startRefreshing?.getAttribute("aria-disabled")).toBe("true");
    expect(startRefreshing?.getAttribute("aria-busy")).toBe("true");
    expect(startRefreshing?.getAttribute("aria-label")).toBe("허들 다시 확인 중");
    expect(classTokens(startRefreshing)).toContain("aria-disabled:hover:bg-transparent");
    expect(classTokens(startRefreshing)).toContain("aria-disabled:active:bg-transparent");
    expect(classTokens(startRefreshing)).toContain("aria-disabled:active:transform-none");
    expect(document.activeElement).toBe(startSettled);
    expect(huddleControlShown(refreshingIdle)).toBe(true);

    act(() => {
      startRefreshing?.click();
    });
    expect(startOrJoin).not.toHaveBeenCalled();

    // (3) 다시 읽기가 끝나면(refreshing=false) 같은 버튼이 초점을 유지한 채 다시 눌린다.
    rerender(settledIdle);
    expect(host.querySelector('[data-testid="huddle-start"]')).toBe(startSettled);
    expect(startSettled?.getAttribute("aria-disabled")).toBeNull();
    expect(startSettled?.getAttribute("aria-busy")).toBeNull();
    expect(startSettled?.getAttribute("aria-label")).toBe("허들 시작");
    expect(document.activeElement).toBe(startSettled);
    act(() => {
      startSettled?.click();
    });
    expect(startOrJoin).toHaveBeenCalledTimes(1);

    // 대조: 이미 서 있는 허들이 있는 채널의 다시 읽기는 기존 Live 칩 · 참가 알약을 유지한다.
    rerender(huddleController({ status: "ready", active: activeHuddle(), refreshing: true }));
    expect(host.querySelector('[data-testid="huddle-live"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="huddle-join"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="huddle-loading"]')).toBeNull();
  });

  it("처음 읽기(status === loading) 표지도 시작 단추와 같은 34px 바깥 크기와 테두리 자리를 쓴다 (#6468)", () => {
    const loadingController = huddleController({ status: "loading", active: null });
    const host = mount(
      createElement(HuddleHeaderControl, { huddle: loadingController, offline: false })
    );
    const loading = host.querySelector('[data-testid="huddle-loading"]');
    expect(loading).not.toBeNull();
    const tokens = (loading?.className ?? "").split(/\s+/).filter(Boolean);
    expect(tokens).toContain("size-icon-button");
    expect(tokens).not.toContain("size-control");
    expect(tokens).toContain("rounded-md");
    expect(tokens).toContain("border");
    expect(tokens).toContain("border-transparent");
  });
});
