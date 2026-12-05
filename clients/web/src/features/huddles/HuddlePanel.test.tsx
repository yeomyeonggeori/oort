// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { createMessageCopy } from "@momo/core/testkit";
import type { Directory } from "@momo/core/features/workspace/directory";
import type { Huddle, HuddleParticipant } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { HuddlePanelContent } from "./HuddlePanel";
import {
  PARTICIPANT_NOTICE_MS,
  SPEAKING_HOLD_MS,
  createHuddleLiveStore,
  type HuddleLiveStore,
} from "./huddlePeers";
import type { HuddleSessionValue, HuddleSessionView } from "./huddleSession";
import type { AudioInputDevicesState } from "./useAudioInputDevices";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
let koLocale: AppLocale;

const ME = "00000000-0000-7000-8000-0000000000a1";
const SEO = "00000000-0000-7000-8000-0000000000b1";
const DO = "00000000-0000-7000-8000-0000000000b2";
const MIN = "00000000-0000-7000-8000-0000000000b3";
const NEW = "00000000-0000-7000-8000-0000000000b4";

const deviceStates: Record<"audioinput" | "audiooutput", AudioInputDevicesState> = {
  audioinput: {
    permission: "granted",
    devices: [{ deviceId: "mic-1", label: "시험 마이크" }],
  },
  audiooutput: {
    permission: "granted",
    devices: [{ deviceId: "spk-1", label: "시험 스피커" }],
  },
};
let outputSupported = true;

vi.mock("./useAudioInputDevices", () => ({
  useAudioInputDevices: () => deviceStates.audioinput,
  useAudioDevices: (kind: "audioinput" | "audiooutput") => deviceStates[kind],
}));
vi.mock("./audioOutput", () => ({
  supportsAudioOutputSelection: () => outputSupported,
}));

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

function person(memberId: string, displayName: string): HuddleParticipant {
  return { memberId, displayName, joinedAtMs: 1 };
}

function huddleOf(participants: HuddleParticipant[]): Huddle {
  return {
    id: "huddle-1",
    workspaceId: "ws",
    channelId: "ch",
    startedBy: SEO,
    startedAtMs: Date.now() - 65_000,
    participants,
  };
}

const roster: HuddleParticipant[] = [
  person(ME, "시험자"),
  person(SEO, "서하"),
  person(DO, "도하"),
  person(MIN, "민하"),
];

const emptyDirectory: Directory = {
  members: [],
  byId: new Map(),
} as unknown as Directory;

function viewOf(
  participants: HuddleParticipant[],
  patch: Partial<HuddleSessionView> = {}
): HuddleSessionView {
  return {
    channelId: "ch",
    phase: "joined",
    huddle: huddleOf(participants),
    muted: false,
    listenOnly: false,
    microphoneDeviceId: "mic-1",
    microphoneGainPercent: 100,
    speakerDeviceId: "",
    ...patch,
  };
}

let live: HuddleLiveStore;
function callOf(): HuddleSessionValue {
  return {
    session: null,
    busy: null,
    notice: null,
    live,
    readInputLevel: () => 0,
    leave: vi.fn(async () => undefined),
    setMicrophoneDevice: vi.fn(async () => undefined),
    setSpeakerDevice: vi.fn(async () => undefined),
  } as unknown as HuddleSessionValue;
}

function render(view: HuddleSessionView, call = callOf()) {
  if (!mountedHost) {
    mountedHost = document.createElement("div");
    document.body.append(mountedHost);
    mountedRoot = createRoot(mountedHost);
  }
  act(() =>
    mountedRoot?.render(
      createElement(LocaleProvider, {
        locale: koLocale,
        children: createElement(HuddlePanelContent, {
          view,
          call,
          title: "#시험채널",
          selfMemberId: ME,
          directory: emptyDirectory,
        }),
      })
    )
  );
}

const q = (id: string) => document.querySelector(`[data-testid="${id}"]`);
const peers = () => [
  ...document.querySelectorAll('[data-testid="huddle-panel-peer"]'),
] as HTMLElement[];
const peerOf = (id: string) => peers().find((el) => el.dataset.memberId === id);

beforeAll(async () => {
  koLocale = await koreanLocale();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
  delete reactActEnvironment.IS_REACT_ACT_ENVIRONMENT;
});
beforeEach(() => {
  vi.useFakeTimers();
  live = createHuddleLiveStore();
  outputSupported = true;
  deviceStates.audiooutput = {
    permission: "granted",
    devices: [{ deviceId: "spk-1", label: "시험 스피커" }],
  };
});
afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  mountedHost?.remove();
  mountedHost = null;
  vi.useRealTimers();
});

describe("참가자 판 목록 (#2765, 시안 19 U3)", () => {
  it("이름을 글자로 말하고, 내 줄은 맨 아래에서 「이름 · 나」와 지금 입력 장치를 보인다", () => {
    render(viewOf(roster));
    expect(peers().map((el) => el.dataset.memberId)).toEqual([SEO, DO, MIN, ME]);
    expect(peerOf(SEO)?.textContent).toContain("서하");
    const mine = peerOf(ME);
    const selfTag = mine?.querySelector('[data-testid="huddle-panel-self"]');
    expect(selfTag?.textContent).toBe(ko("huddles.panel.self"));
    expect(selfTag?.previousElementSibling?.textContent).toBe("·");
    expect(selfTag?.previousElementSibling?.getAttribute("aria-hidden")).toBe(
      "true"
    );
    expect(
      mine?.querySelector('[data-testid="huddle-panel-self-input"]')?.textContent
    ).toBe("시험 마이크");
    expect(peerOf(SEO)?.querySelector('[data-testid="huddle-panel-self"]')).toBeNull();
  });

  it("참가자 목록은 키보드로 초점을 받아 스크롤할 수 있고 알맞은 이름과 초점 고리를 갖는다", () => {
    render(viewOf(roster));
    const list = q("huddle-panel-list") as HTMLElement | null;
    expect(list?.tabIndex).toBe(0);
    expect(list?.getAttribute("aria-label")).toBe(ko("huddles.panel.participants"));
    expect(list?.className).toContain("focus-visible:focus-ring");
    act(() => list?.focus());
    expect(document.activeElement).toBe(list);
  });

  it("말하는 중은 링 + 글자, 마이크 꺼짐은 아이콘 + 글자로, 통화 서버가 모르는 사람에게는 상태를 붙이지 않는다", () => {
    render(viewOf(roster));
    act(() =>
      live.set([
        { identity: SEO.toUpperCase(), speaking: true, micOn: true },
        { identity: MIN.toUpperCase(), speaking: false, micOn: false },
      ])
    );
    const seo = peerOf(SEO)!;
    expect(seo.dataset.speaking).toBe("true");
    expect(seo.textContent).toContain(ko("huddles.panel.speaking"));
    expect(seo.querySelector('[data-testid="member-avatar"]')?.className).toContain(
      "ring-ok"
    );
    const min = peerOf(MIN)!;
    expect(min.dataset.micOff).toBe("true");
    expect(min.textContent).toContain(ko("huddles.panel.micOff"));
    expect(min.querySelector("svg")).not.toBeNull();
    // 도하는 통화 서버 목록에 없다: 「마이크 꺼짐」이라 말하지 않는다.
    const doh = peerOf(DO)!;
    expect(doh.dataset.micOff).toBeUndefined();
    expect(doh.dataset.speaking).toBeUndefined();
  });

  it("말하던 사람의 링은 무음 유예가 지난 뒤에 꺼지고, 다른 사람이 말하면 표시가 따라간다", () => {
    render(viewOf(roster));
    act(() => live.set([{ identity: SEO, speaking: true, micOn: true }]));
    expect(peerOf(SEO)?.dataset.speaking).toBe("true");

    act(() =>
      live.set([
        { identity: SEO, speaking: false, micOn: true },
        { identity: DO, speaking: true, micOn: true },
      ])
    );
    expect(peerOf(DO)?.dataset.speaking).toBe("true");
    act(() => {
      vi.advanceTimersByTime(SPEAKING_HOLD_MS - 1);
    });
    expect(peerOf(SEO)?.dataset.speaking).toBe("true");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(peerOf(SEO)?.dataset.speaking).toBeUndefined();
    expect(peerOf(DO)?.dataset.speaking).toBe("true");
  });

  it("통화 서버 목록에서 사라진 참가자는 무음 유예 없이 말하는 중이 바로 꺼지고 곧바로 재입장해도 남지 않는다", () => {
    render(viewOf(roster));
    act(() => live.set([{ identity: SEO, speaking: true, micOn: true }]));
    expect(peerOf(SEO)?.dataset.speaking).toBe("true");

    act(() => live.set([]));
    expect(peerOf(SEO)?.dataset.speaking).toBeUndefined();

    act(() => {
      vi.advanceTimersByTime(200);
    });
    act(() => live.set([{ identity: SEO, speaking: false, micOn: true }]));
    expect(peerOf(SEO)?.dataset.speaking).toBeUndefined();
  });

  it("내가 마이크를 껐으면 내 줄은 마이크 꺼짐이고 말하는 중으로 보이지 않는다", () => {
    render(viewOf(roster, { muted: true }));
    act(() => live.set([{ identity: ME, speaking: true, micOn: false }]));
    const mine = peerOf(ME)!;
    expect(mine.dataset.micOff).toBe("true");
    expect(mine.dataset.speaking).toBeUndefined();
  });
});

describe("들어오고 나갈 때 한 줄 (#2765, 시안 19 U5)", () => {
  it("처음 목록과 내 들어옴은 알리지 않고, 새로 온 사람은 5초 동안 한 줄로 알린다", () => {
    render(viewOf(roster));
    expect(q("huddle-panel-notice")?.textContent).toBe("");
    expect(q("huddle-panel-notice")?.getAttribute("aria-hidden")).toBe("true");
    expect(q("huddle-panel-notice")?.getAttribute("role")).toBeNull();
    const liveRegion = document.querySelector('[role="status"]');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.className).toContain("sr-only");
    expect(liveRegion?.className).not.toContain("empty:hidden");
    expect(liveRegion?.textContent).toBe("");

    render(viewOf([...roster, person(NEW, "새하")]));
    expect(q("huddle-panel-notice")?.textContent).toBe(
      ko("huddles.panel.joined", { name: "새하" })
    );
    expect(liveRegion?.textContent).toBe(ko("huddles.panel.joined", { name: "새하" }));
    act(() => {
      vi.advanceTimersByTime(PARTICIPANT_NOTICE_MS);
    });
    expect(q("huddle-panel-notice")?.textContent).toBe("");
  });

  it("사건 둘이 이어 올 때 각각 한 번씩만 낭독 영역에 들어가고, 만료 때 다시 넣지 않는다", async () => {
    render(viewOf(roster));
    const statusNodes = [...document.querySelectorAll('[role="status"]')];
    expect(statusNodes).toHaveLength(1);
    const liveRegion = statusNodes[0]!;
    expect(liveRegion.className).not.toContain("empty:hidden");
    expect(q("huddle-panel-notice")?.getAttribute("aria-hidden")).toBe("true");

    const spoken: string[] = [];
    const observer = new MutationObserver(() => {
      spoken.push(liveRegion.textContent ?? "");
    });
    observer.observe(liveRegion, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
      });
    };

    try {
      const joined = [...roster, person(NEW, "새하")];
      render(viewOf(joined));
      await flush();
      expect(spoken).toEqual([ko("huddles.panel.joined", { name: "새하" })]);

      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      render(viewOf(joined.filter((p) => p.memberId !== DO)));
      await flush();
      expect(q("huddle-panel-notice")?.textContent).toBe(
        `${ko("huddles.panel.joined", { name: "새하" })} · ${ko("huddles.panel.left", { name: "도하" })}`
      );
      expect(spoken).toEqual([
        ko("huddles.panel.joined", { name: "새하" }),
        ko("huddles.panel.left", { name: "도하" }),
      ]);

      // 첫 알림 만료: 보이는 줄에서는 빠지지만 낭독 영역은 다시 쓰지 않는다.
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      await flush();
      expect(q("huddle-panel-notice")?.textContent).toBe(
        ko("huddles.panel.left", { name: "도하" })
      );
      expect(spoken).toHaveLength(2);

      // 둘째 알림 만료: 보이는 줄은 비지만 낭독 영역은 다시 건드리지 않는다.
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      await flush();
      expect(q("huddle-panel-notice")?.textContent).toBe("");
      expect(spoken).toHaveLength(2);
    } finally {
      observer.disconnect();
    }
  });

  it("나간 사람은 앞 목록의 이름으로 알린다", () => {
    render(viewOf(roster));
    render(viewOf(roster.filter((p) => p.memberId !== DO)));
    expect(q("huddle-panel-notice")?.textContent).toBe(
      ko("huddles.panel.left", { name: "도하" })
    );
  });
});

describe("장치 두 줄 (#2765)", () => {
  it("입력 · 출력 두 줄에서 고른다", () => {
    render(viewOf(roster));
    expect(q("huddle-panel-input")?.textContent).toContain("시험 마이크");
    expect(q("huddle-panel-output")?.textContent).toContain(
      ko("huddles.mic.systemDefault")
    );
    expect(q("huddle-panel-output-unsupported")).toBeNull();
  });

  it("출력 고르기를 지원하지 않는 환경에서는 안내를 보이고 고르기를 그리지 않는다", () => {
    outputSupported = false;
    render(viewOf(roster));
    expect(q("huddle-panel-output-unsupported")?.textContent).toBe(
      ko("huddles.panel.outputUnsupported")
    );
    expect(q("huddle-panel-output")).toBeNull();
    // 입력 줄은 그대로다.
    expect(q("huddle-panel-input")).not.toBeNull();
  });

  it("전사 · 녹음 자리는 그리지 않는다", () => {
    render(viewOf(roster));
    const text = q("huddle-panel")?.textContent ?? "";
    expect(text).not.toMatch(/전사|녹음|Transcri|Record/);
  });
});
