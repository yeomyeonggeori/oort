import { afterEach, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { ApiError, type MembershipRole } from "../../lib/api";
import { encodeQr } from "../../lib/qr";
import { installCoreHost, resetCoreHost } from "../../runtime/host";
import { createMessageCopy } from "../../testkit";
import { ENTRY_SAMPLE_CODE as CODE } from "../../testkit/entryInputSamples";
import { classifyEntry } from "../auth/entryInput";
import type { CreatedInvite } from "./api";
import {
  inviteInput,
  inviteRefusalKey,
  inviteRoleChoices,
  inviteShare,
  issueInvite,
  opensOnlyNearby,
} from "./inviteShare";
import { buildInviteMailto, buildJoinLink, INVITE_EXPIRY_DAYS, inviteCardText } from "./model";

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });

const WS = "00000000-0000-7000-8000-000000000001";
const APP = "https://oort.example";
const WHERE = { serverUrl: APP, inviteCode: CODE };

function created(over: Partial<CreatedInvite> = {}): CreatedInvite {
  return {
    code: CODE,
    invite: {
      id: "00000000-0000-7000-8000-000000000901",
      workspaceId: WS,
      codePreview: CODE.slice(-6),
      role: "member",
      maxUses: 5,
      usedCount: 0,
      expiresAtMs: new Date(2026, 7, 1, 9, 0, 0).getTime(),
      createdBy: "00000000-0000-7000-8000-000000000101",
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    ...over,
  };
}
const share = (issued: CreatedInvite, { name = "아침상자", appBaseUrl = APP, say = ko } = {}) =>
  inviteShare({ workspaceName: name, appBaseUrl, issued }, say);

describe("붙이는 글 (ADR-0243 D11)", () => {
  it("서버가 초대 페이지를 그리면 두 줄이고 주소는 줄에 혼자 선다", () => {
    const made = share(created({ joinPage: true }));
    expect(made.kind).toBe("page");
    expect(made.text).toBe(`아침상자에 초대해요\nhttps://oort.example/join?code=${CODE}`);
    expect(share(created({ joinPage: true }), { say: en }).text).toBe(
      `You’re invited to 아침상자\nhttps://oort.example/join?code=${CODE}`
    );
  });

  it("joinPage가 없거나 true가 아니면 지금의 여섯 줄 글과 oort://join 그대로다", () => {
    const { invite } = created();
    const card = { workspaceName: "아침상자", serverBaseUrl: APP, code: CODE, expiresAtMs: invite.expiresAtMs, maxUses: 5 };
    for (const issued of [
      created(),
      created({ joinPage: false }),
      // 스위치를 끈 새 서버: 공개 주소가 와도 글은 앱이 쓰는 주소로 지금과 글자까지 같다.
      created({ publicBaseUrl: "https://public.example" }),
      created({ joinPage: false, publicBaseUrl: "https://public.example" }),
    ]) {
      expect(share(issued)).toEqual({
        kind: "app",
        serverBaseUrl: APP,
        link: buildJoinLink(APP, CODE),
        text: inviteCardText(card),
        mailto: buildInviteMailto(card),
        nearbyOnly: false,
      });
    }
    // 여섯 줄 글이 무엇인지도 붙들어 둔다. 위 단정은 두 쪽이 같은 함수를 부르면 함께 바뀐다.
    expect(share(created()).text).toBe(
      [
        "아침상자 워크스페이스에 초대해요.",
        "",
        "1. oort 앱을 설치하고 아래 링크를 열어요.",
        `   oort://join?server=https%3A%2F%2Foort.example&code=${CODE}`,
        "",
        "2. 링크가 앱에서 열리지 않으면 직접 입력하세요.",
        "   서버 주소: https://oort.example",
        `   초대 코드: ${CODE}`,
        "",
        "이 코드는 2026-08-01까지, 5명까지 쓸 수 있어요.",
      ].join("\n")
    );
  });

  it("운영자가 정한 공개 주소가 앱이 쓰는 주소보다 먼저다", () => {
    const made = share(created({ joinPage: true, publicBaseUrl: "https://Public.example/" }), { appBaseUrl: "http://10.0.0.5:8080" });
    expect(made.link).toBe(`https://public.example/join?code=${CODE}`);
    expect(made).toMatchObject({ kind: "page", serverBaseUrl: "https://public.example", nearbyOnly: false });
  });

  it("바깥에서 안 열리는 주소뿐이면 여섯 줄 글로 돌아가고 그렇다고 말한다", () => {
    for (const appBaseUrl of ["http://localhost:8080", "http://127.0.0.1:28000", "http://192.168.0.7:8080", "http://studio.local:8080"]) {
      const made = share(created({ joinPage: true }), { appBaseUrl });
      expect(made, appBaseUrl).toMatchObject({ kind: "app", nearbyOnly: true, link: buildJoinLink(appBaseUrl, CODE) });
      expect(made.text, appBaseUrl).toContain(`서버 주소: ${appBaseUrl}`);
      // 옛 서버에서는 지금 그대로다: 새 안내도 없다.
      expect(share(created(), { appBaseUrl }).nearbyOnly, appBaseUrl).toBe(false);
    }
  });

  it("길이 붙은 서버 주소는 그 길까지 싣는 옛 링크로 건넨다", () => {
    const made = share(created({ joinPage: true }), { appBaseUrl: "https://team.example/oort" });
    expect(made).toMatchObject({ kind: "app", nearbyOnly: false, link: buildJoinLink("https://team.example/oort", CODE) });
  });

  it("메일 초안도 같은 글이고 받는 사람은 비어 있다", () => {
    for (const issued of [created({ joinPage: true }), created()]) {
      const made = share(issued);
      expect(made.mailto.startsWith("mailto:?subject=")).toBe(true);
      expect(new URLSearchParams(made.mailto.slice("mailto:?".length)).get("body")).toBe(made.text);
    }
    expect(new URLSearchParams(share(created({ joinPage: true })).mailto.slice("mailto:?".length)).get("subject")).toBe("아침상자에 초대해요");
  });

  it("글을 통째로 한 칸에 붙여 넣으면 그 서버와 그 코드다. 이름이 주소처럼 생겨도 그렇다", () => {
    for (const name of ["아침상자", "https://acme.example", "acme.example/join", "줄\n바꿈", "\u202Eelpmaxe.live\u202C"]) {
      for (const issued of [created({ joinPage: true }), created()]) {
        const { text, link } = share(issued, { name });
        expect(classifyEntry(text), name).toEqual({ kind: "invite", ...WHERE });
        expect(classifyEntry(link), name).toEqual({ kind: "invite", ...WHERE });
      }
      const lines = share(created({ joinPage: true }), { name }).text.split("\n");
      expect(lines, name).toHaveLength(2);
      expect(lines[1], name).toBe(`https://oort.example/join?code=${CODE}`);
    }
  });

  it("QR에 담을 주소는 글에 선 주소와 글자까지 같고, 화면이 그릴 수 있는 크기다", () => {
    for (const issued of [created({ joinPage: true }), created()]) {
      const { link, text, kind } = share(issued);
      const written = text.split("\n").map((line) => line.trim()).filter((line) => line.includes("://") && line.includes("code="));
      expect(written).toEqual([link]);
      expect(link.startsWith(kind === "page" ? "https://" : "oort://")).toBe(true);
      expect(encodeQr(link).version).toBeLessThanOrEqual(18);
    }
  });
});

describe("바깥에서 안 열리는 주소 (ADR-0243 D11)", () => {
  it("루프백 · 사설망 · 통신사 공유 주소 · 점 없는 이름 · 사내에서만 쓰는 이름", () => {
    for (const base of [
      "http://localhost", "http://oort.localhost:8080", "http://127.0.0.1:28000", "http://127.8.8.8", "http://0.0.0.0:8080",
      "http://10.0.0.5:8080", "http://172.16.0.1", "http://172.31.255.1", "http://192.168.0.7", "http://169.254.1.1", "http://100.64.0.1",
      "http://[::1]:8080", "http://[fd12:3456::1]", "http://[fe80::1]", "http://team-oort:8080", "http://studio.local", "https://oort.lan",
      "https://chat.corp", "https://chat.internal", "https://chat.home.arpa", "http://LOCALHOST:3000", "http://studio.local.:8080",
    ]) {
      expect(opensOnlyNearby(base), base).toBe(true);
    }
  });

  it("바깥 주소와 비슷하게 생긴 이름은 세지 않는다", () => {
    for (const base of [
      "https://oort.example", "https://localhost.example.com", "https://local.example", "http://203.0.113.9:8080", "http://11.0.0.1", "http://172.15.0.1",
      "http://172.32.0.1", "http://192.169.0.1", "http://100.63.0.1", "http://100.128.0.1", "http://[2001:db8::1]:8080", "https://mylocal.host", "",
    ]) {
      expect(opensOnlyNearby(base), base).toBe(false);
    }
  });
});

describe("관리자 초대 (ADR-0243 D3 · D13)", () => {
  it("「관리자」는 소유자에게만 선다. 아직 역할을 모르면 숨긴다", () => {
    const ids = (viewer: MembershipRole | undefined) => inviteRoleChoices(viewer, {}, ko).map((choice) => choice.id);
    expect(ids("owner")).toEqual(["member", "admin"]);
    for (const viewer of ["admin", "member", "guest", undefined] as const) expect(ids(viewer), String(viewer)).toEqual(["member"]);
  });

  it("폼에 무엇이 남아 있든 한 명이고, 7일은 서버가 센다", () => {
    expect(inviteInput("admin", 30, 30)).toEqual({ role: "admin", maxUses: 1 });
    expect(inviteInput("member", 5, 7, 1_000)).toEqual({ role: "member", maxUses: 5, expiresAtMs: 1_000 + 7 * 86_400_000 });
  });

  // 서버(`invite_rules.rs`)는 자기 시계로 30일하고 5분까지 받는다.
  it("기기 시계가 10분 빨라도 고를 수 있는 기간은 모두 서버의 한도 안이다", () => {
    const serverNow = Date.UTC(2026, 11, 26, 3);
    const accepted = serverNow + 30 * 86_400_000 + 5 * 60_000;
    for (const days of INVITE_EXPIRY_DAYS) {
      const { expiresAtMs } = inviteInput("member", 1, days, serverNow + 10 * 60_000);
      expect(expiresAtMs, String(days)).toBeLessThanOrEqual(accepted);
      // 덜어도 반나절은 넘지 않는다: 30일이라고 말한 초대다.
      expect(expiresAtMs, String(days)).toBeGreaterThan(serverNow + (days - 0.5) * 86_400_000);
    }
  });

  it("서버가 거절한 까닭을 사전의 말로 옮긴다", () => {
    const said = (status: number, code?: string) => {
      const key = inviteRefusalKey(new ApiError(status, "workspace owner required", code));
      return key === null ? null : ko(key as "settings.invite.adminOwnerOnly");
    };
    expect(said(403, "invite_owner_required")).toBe("관리자 초대는 소유자만 만들 수 있어요.");
    expect(said(400, "admin_invite_one_person")).toBe("관리자 초대는 한 명만 들어올 수 있어요.");
    expect(said(400, "admin_invite_expiry_too_far")).toBe("관리자 초대는 7일까지만 쓸 수 있어요.");
    expect(said(400, "invite_expiry_too_far")).toBe("초대는 30일까지만 쓸 수 있어요.");
    expect(said(400, "guest_invites_paused")).toBe("게스트 초대는 채널별 초대가 준비될 때까지 잠시 멈춰 있어요.");
    expect(said(403)).toBe("초대 링크는 워크스페이스 소유자나 관리자만 발급할 수 있어요.");
    expect(said(400)).toBeNull();
    expect(said(500)).toBeNull();
    expect(inviteRefusalKey(new Error("x"))).toBeNull();
  });
});

describe("만들기 (ADR-0243 D2)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetCoreHost();
  });

  const VOICE = { locale: "ko-KR", timeZone: "Asia/Seoul" };
  function server(...answers: [status: number, body: unknown][]) {
    installCoreHost({
      apiBase: () => APP,
      absoluteApiBase: () => APP,
      buildMode: () => "test",
      session: {
        getAccessToken: () => "access-token",
        getRefreshToken: () => null,
        getPersistedSession: () => null,
        applyLogin: () => {},
        applyRotation: () => {},
        markAuthExpired: () => {},
        clearSession: () => {},
      },
    });
    const sent: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        const [status, body] = answers[sent.length - 1]!;
        return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      })
    );
    return sent;
  }
  const refused = (code: string): [number, unknown] => [400, { error: { message: "refused", code } }];

  it("앱의 언어와 시간대를 함께 보내고, 카드에 실린 말로 돌려준다", async () => {
    const sent = server([201, created({ joinPage: true })]);
    await expect(issueInvite(WS, inviteInput("member", 5, 7, 0), VOICE)).resolves.toMatchObject({ code: CODE, joinPage: true, voice: VOICE });
    expect(sent).toEqual([{ role: "member", maxUses: 5, expiresAtMs: 7 * 86_400_000, locale: "ko-KR", timeZone: "Asia/Seoul" }]);
  });

  it("관리자 초대는 만료를 보내지 않는다", async () => {
    const sent = server([201, created()]);
    await issueInvite(WS, inviteInput("admin", 9, 30), VOICE);
    expect(sent).toEqual([{ role: "admin", maxUses: 1, locale: "ko-KR", timeZone: "Asia/Seoul" }]);
  });

  it.each(["invite_locale_unknown", "invite_time_zone_unknown"])("%s면 둘 없이 한 번 더 만들고 이름 없는 카드라고 말한다", async (code) => {
    const sent = server(refused(code), [201, created({ joinPage: true })]);
    await expect(issueInvite(WS, inviteInput("member", 1, 7, 0), VOICE)).resolves.toMatchObject({ voice: null });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ role: "member", maxUses: 1, expiresAtMs: 7 * 86_400_000 });
  });

  it("다른 거절은 다시 부르지 않고 그대로 던진다", async () => {
    const sent = server(refused("invite_expiry_too_far"));
    await expect(issueInvite(WS, inviteInput("member", 1, 30, 0), VOICE)).rejects.toMatchObject({ status: 400, code: "invite_expiry_too_far" });
    expect(sent).toHaveLength(1);
  });
});
