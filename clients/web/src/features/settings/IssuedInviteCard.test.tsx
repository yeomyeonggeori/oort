// @vitest-environment jsdom

import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { inviteCardText } from "@momo/core/features/settings/model";
import type { IssuedInvite } from "@momo/core/features/settings/inviteShare";
import { encodeQr, qrModulePath } from "@momo/core/lib/qr";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { InviteHandoverButtons } from "./InviteShareCard";
import { IssuedInviteCard } from "./IssuedInviteCard";
import { useInviteHandover } from "./useInviteHandover";

// 초대를 건네는 자리 (#4253, ADR-0243 D10 · D11 · D13). 무엇을 건넬지는 코어(`inviteShare`)가 정하고 그 시험이 잰다. 여기서는 화면이
// 그것을 그대로 쓰는지 본다: 복사한 글, 메일, QR, 카드의 미리보기, 관리자 초대의 한 줄, 그리고 코드가 다른 곳에 남지 않는 것.

const CODE = "SAMPLE-CODE-SAMPLE-CODE-SAMPLE01";
const server = vi.hoisted(() => ({ app: "https://team.example.com" }));

vi.mock("@momo/core/features/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/features/settings/api")>()),
  resolveServerBaseUrl: () => server.app,
}));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const writeText = vi.fn<(text: string) => Promise<void>>();
let ko: AppLocale;
let en: AppLocale;
let root: Root | null = null;
let host: HTMLElement;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

beforeEach(() => {
  server.app = "https://team.example.com";
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function made(over: Partial<IssuedInvite> = {}, role = "member"): IssuedInvite {
  return {
    invite: {
      id: "00000000-0000-7000-8000-000000000901",
      workspaceId: "00000000-0000-7000-8000-000000000001",
      codePreview: "SAMPLE",
      role,
      maxUses: 1,
      usedCount: 0,
      expiresAtMs: Date.UTC(2027, 0, 1, 3),
      createdBy: "00000000-0000-7000-8000-000000000101",
      createdAtMs: 0,
      updatedAtMs: 0,
    },
    code: CODE,
    joinPage: true,
    publicBaseUrl: "https://team.oort.example",
    voice: { locale: "ko-KR", timeZone: "Asia/Seoul" },
    ...over,
  };
}

/** 옛 서버와 스위치가 꺼진 서버의 응답에는 새 칸이 없다. */
const OLD = { joinPage: undefined, publicBaseUrl: undefined };

function show(issued: IssuedInvite, props: Partial<Parameters<typeof IssuedInviteCard>[0]> = {}, locale = ko): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(IssuedInviteCard, {
          issued,
          workspaceName: "아침상자",
          makerName: "백지안",
          issuedRef: createRef<HTMLDivElement>(),
          place: "section",
          ...props,
        }),
      })
    )
  );
}

const byId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function copied(id: string): Promise<string> {
  await act(async () => byId(id)?.click());
  return writeText.mock.calls.at(-1)?.[0] ?? "";
}

/** 화면에 그려진 QR이 이 글자를 담고 있는가: 같은 글자를 다시 그려 칸 하나까지 견준다. */
function expectQrOf(link: string): void {
  const { d, viewBox } = qrModulePath(encodeQr(link).modules);
  const qr = byId("invite-qr");
  expect(qr?.querySelector("path")?.getAttribute("d")).toBe(d);
  expect(qr?.getAttribute("data-qr-modules")).toBe(String(viewBox));
}

describe("눌러서 여는 초대", () => {
  it("복사한 글은 초대 한 줄과 혼자 선 주소이고, QR은 그 주소와 글자까지 같다", async () => {
    show(made());
    const lines = (await copied("invite-copy")).split("\n");
    expect(lines).toEqual(["아침상자에 초대해요", `https://team.oort.example/join?code=${CODE}`]);
    expectQrOf(lines[1]);
    expect(host.innerHTML).not.toContain("oort://");
  });

  it("메일 초안도 같은 글이다", async () => {
    show(made());
    const text = await copied("invite-copy");
    const mail = new URL(byId("invite-mail")!.getAttribute("href")!);
    expect(mail.protocol).toBe("mailto:");
    expect(mail.searchParams.get("body")).toBe(text);
    expect(mail.searchParams.get("subject")).toBe("아침상자에 초대해요");
  });

  it("받는 사람에게 보일 카드와 QR의 두 줄, 사람 수와 날짜가 보인다", () => {
    show(made());
    const card = byId("invite-card-preview");
    expect(card?.textContent).toBe("아침상자에 초대해요백지안님이 보냈어요. 1월 1일까지, 한 명team.oort.example");
    expect(card?.querySelector("img")?.getAttribute("src")).toBe("/cards/card-ko.jpg");
    expect(byId("invite-qr-block")?.textContent).toBe("폰 카메라로 찍어 주세요이 QR을 아는 사람은 참여할 수 있어요");
    expect(byId("invite-qr")?.getAttribute("aria-label")).toBe("초대 QR");
    expect(byId("invite-limit")?.textContent).toBe("한 명만 · 1월 1일까지");
  });

  // 이 기기의 날도 UTC의 날도 1월 1일인데, 카드의 시간대에서는 아직 12월 31일이다.
  it("날짜는 카드에 실린 시간대의 날이다: 카드와 그 아래 줄이 같은 날을 말한다", () => {
    show(made({ voice: { locale: "ko-KR", timeZone: "America/Los_Angeles" } }));
    expect(byId("invite-limit")?.textContent).toBe("한 명만 · 12월 31일까지");
    expect(byId("invite-card-preview")?.textContent).toContain("12월 31일");
  });

  it("복사하면 단추의 글자만이 아니라 낭독으로도 말한다", async () => {
    show(made());
    const said = () => host.querySelector('[role="status"]')?.textContent;
    expect(said()).toBe("");
    await copied("invite-copy");
    expect(said()).toBe("복사했어요");
  });

  it("영어 화면에는 한글이 없다", async () => {
    show(made({ voice: { locale: "en-US", timeZone: "UTC" } }), { workspaceName: "Morning Box", makerName: "Jian Baek" }, en);
    expect(host.textContent).not.toMatch(/[가-힣]/);
    expect(byId("invite-card-preview")?.querySelector("img")?.getAttribute("src")).toBe("/cards/card-en.jpg");
    expect((await copied("invite-copy")).split("\n")[0]).toBe("You’re invited to Morning Box");
  });

  it("관리자로 들어오는 초대는 한 줄로 말하고 메일 단추를 세우지 않는다", () => {
    show(made({}, "admin"));
    expect(byId("invite-admin-note")?.textContent).toBe("한 명만 · 관리자로 들어와요 · 메일로는 보내지 마세요");
    expect(byId("invite-mail")).toBeNull();
    expect(byId("invite-limit")).toBeNull();
    expectQrOf(`https://team.oort.example/join?code=${CODE}`);
  });

  it("단추는 카드 안에 서고, 창의 바닥 줄에 세우는 자리에서만 카드 밖으로 나간다 (#8126)", async () => {
    const inCard = () => [...byId("invite-issued")!.querySelectorAll("button, a")].map((el) => el.getAttribute("data-testid"));
    show(made());
    expect(inCard()).toEqual(["invite-mail", "invite-copy"]);
    act(() => root?.unmount());
    host.remove();
    function InFooter({ issued }: { issued: IssuedInvite }) {
      const handover = useInviteHandover(issued, "x");
      const card = { issued, workspaceName: "x", makerName: "x", issuedRef: createRef<HTMLDivElement>(), place: "dialog", handover } as const;
      return createElement("div", null, createElement(IssuedInviteCard, card), createElement("footer", null, createElement(InviteHandoverButtons, { handover, admin: issued.invite.role === "admin" })));
    }
    // 관리자로 들어오는 초대는 바닥 줄에서도 메일 단추가 없다.
    for (const [role, foot] of [["member", ["invite-mail", "invite-copy"]], ["admin", ["invite-copy"]]] as const) {
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      act(() => root?.render(createElement(LocaleProvider, { locale: ko, children: createElement(InFooter, { issued: made({}, role) }) })));
      expect(inCard()).toEqual([]);
      expect([...host.querySelectorAll("footer :is(button, a)")].map((el) => el.getAttribute("data-testid"))).toEqual(foot);
      // 바닥 줄에서 눌러도 결과는 카드가 낭독한다.
      await copied("invite-copy");
      expect(byId("invite-issued")!.querySelector('.sr-only[role="status"]')?.textContent).toBe("복사했어요");
      act(() => root?.unmount());
      host.remove();
    }
  });

  it("클립보드가 막히면 글을 그대로 세워 손으로 옮기게 한다", async () => {
    writeText.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    show(made());
    await copied("invite-copy");
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(byId("invite-copy-by-hand")?.textContent).toBe(`아침상자에 초대해요\nhttps://team.oort.example/join?code=${CODE}`);
  });
});

describe("여섯 줄 글로 남는 초대", () => {
  it("옛 서버와 스위치가 꺼진 서버: 글자까지 지금 그대로이고 QR은 그 글의 oort://join 링크다", async () => {
    show(made(OLD));
    const text = await copied("invite-copy-card");
    const { invite, code } = made(OLD);
    expect(text).toBe(
      inviteCardText({
        workspaceName: "아침상자",
        serverBaseUrl: "https://team.example.com",
        code,
        expiresAtMs: invite.expiresAtMs,
        maxUses: invite.maxUses,
      })
    );
    const link = await copied("invite-copy-link");
    expect(link).toMatch(/^oort:\/\/join\?/);
    expect(text.split("\n").some((line) => line.endsWith(link))).toBe(true);
    expectQrOf(link);
    expect(byId("invite-card-preview")).toBeNull();
    expect(byId("invite-nearby-only")).toBeNull();
  });

  it("바깥에서 안 열리는 주소면 여섯 줄 글과 함께 그 사실을 알린다", async () => {
    server.app = "http://192.168.0.12:8080";
    show(made({ publicBaseUrl: undefined }));
    expect(byId("invite-nearby-only")?.textContent).toBe("이 주소는 같은 컴퓨터나 같은 망에서만 열려요.");
    expect(await copied("invite-copy-card")).toContain("http://192.168.0.12:8080");
    expect(byId("invite-card-preview")).toBeNull();
  });

  it("관리자로 들어오는 초대면 여기서도 한 줄로 말하고 메일 초안이 없다", () => {
    show(made(OLD, "admin"));
    expect(byId("invite-admin-note")).not.toBeNull();
    expect(host.querySelector('a[href^="mailto:"]')).toBeNull();
  });
});

describe("초대 코드는 이 자리에만 있다", () => {
  it.each([["눌러서 여는 초대", {}, "invite-copy"], ["여섯 줄 글", OLD, "invite-copy-card"]] as const)(
    "%s: 콘솔 · 제목 · 주소 · 저장소에 남지 않고, 거두면 문서에도 없다",
    async (_name, over, button) => {
      const said: unknown[][] = [];
      for (const level of ["log", "info", "debug", "warn", "error"] as const) {
        vi.spyOn(console, level).mockImplementation((...args) => void said.push(args));
      }
      show(made(over));
      await copied(button);
      expect(document.documentElement.innerHTML).toContain(CODE);
      const kept = () =>
        [
          JSON.stringify(said),
          document.title,
          window.location.href,
          JSON.stringify({ ...localStorage }),
          JSON.stringify({ ...sessionStorage }),
        ].join("\n");
      expect(kept()).not.toContain(CODE);
      act(() => root?.unmount());
      root = null;
      expect(document.documentElement.innerHTML).not.toContain(CODE);
      expect(document.querySelector('[data-testid="invite-qr"]')).toBeNull();
      expect(kept()).not.toContain(CODE);
    }
  );
});
