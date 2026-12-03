import { failureMessageText } from "@momo/core/features/auth/failureMessage";
import { koreanFormatMessage } from "@/testing/koLocale";
import { describe, expect, it } from "vitest";
import { classifyEntry, pickEntryToken, type EntryDecision } from "./entryInput";

// D0 한 칸 판별 표 (#2808 Acceptance): oort:// 링크, https 링크, 맨 도메인,
// 스킴 유무, 끝 슬래시, 포트, 대소문자, 공백·붙여 넣기 잡음.

const CODE = "Ab3-_xYz0123456789abcdefghij01"; // 30자 base64url
const TOKEN = "A".repeat(20) + "b-_" + "9".repeat(20); // 43자

const TABLE: readonly [label: string, input: string, expected: EntryDecision["kind"], extra?: Record<string, string>][] = [
  // --- 초대 링크 → D1′
  ["oort:// 초대", `oort://join?server=https%3A%2F%2Fteam.example.com&code=${CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: CODE }],
  ["momo:// 옛 스킴 초대", `momo://join?code=${CODE}&server=https%3A%2F%2Fteam.example.com`, "invite", { serverUrl: "https://team.example.com", inviteCode: CODE }],
  ["대문자 스킴 초대", `OORT://join?server=https%3A%2F%2Fteam.example.com&code=${CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: CODE }],
  ["https 웹 초대 (?code=)", `https://team.example.com/?code=${CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: CODE }],
  ["https 웹 초대 (해시 쿼리)", `https://team.example.com/#/?code=${CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: CODE }],
  ["https 웹 초대 (?join= 감싼 링크)", `https://team.example.com/?join=${encodeURIComponent(`oort://join?server=https%3A%2F%2Fother.example.com&code=${CODE}`)}`, "invite", { serverUrl: "https://other.example.com", inviteCode: CODE }],
  ["초대 코드만", CODE, "invite", { serverUrl: "", inviteCode: CODE }],
  ["초대 카드 문단 통째로", `여명거리 워크스페이스에 초대해요.\n\n1. oort 앱을 설치하고 아래 링크를 열어요.\n   oort://join?server=https%3A%2F%2Fteam.example.com&code=${CODE}\n\n2. 링크가 앱에서 열리지 않으면 직접 입력하세요.\n   서버 주소: https://team.example.com\n   초대 코드: ${CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: CODE }],
  ["꺾쇠·따옴표로 감싼 초대", `  "<oort://join?server=https%3A%2F%2Fteam.example.com&code=${CODE}>"  `, "invite", { serverUrl: "https://team.example.com", inviteCode: CODE }],
  // --- claim 링크 → D1″ (#2811)
  ["https claim", `https://team.example.com/claim/${TOKEN}`, "claim", { origin: "https://team.example.com", token: TOKEN }],
  ["http claim 포트·끝 슬래시", `http://localhost:28080/claim/${TOKEN}/`, "claim", { origin: "http://localhost:28080", token: TOKEN }],
  ["대문자 경로 머리 claim", `https://Team.Example.com/CLAIM/${TOKEN}`, "claim", { origin: "https://team.example.com", token: TOKEN }],
  ["문장에 섞인 claim", `이 주소를 여세요: https://team.example.com/claim/${TOKEN}.`, "claim", { origin: "https://team.example.com", token: TOKEN }],
  ["잘린 claim", "https://team.example.com/claim/abc", "invalid"],
  ["oort://claim (계약 전)", `oort://claim/${TOKEN}`, "invalid"],
  // --- 서버 주소 → D1
  ["맨 도메인", "team.example.com", "server", { base: "https://team.example.com" }],
  ["https 도메인", "https://team.example.com", "server", { base: "https://team.example.com" }],
  ["끝 슬래시", "https://team.example.com/", "server", { base: "https://team.example.com" }],
  ["포트", "team.example.com:28000", "server", { base: "https://team.example.com:28000" }],
  ["http + IP + 포트", "http://10.0.0.5:8080/", "server", { base: "http://10.0.0.5:8080" }],
  ["대소문자", "HTTPS://Team.Example.COM", "server", { base: "https://team.example.com" }],
  ["경로 접두", "https://team.example.com/momo/", "server", { base: "https://team.example.com/momo" }],
  ["localhost", "localhost:8080", "server", { base: "https://localhost:8080" }],
  ["앞뒤 공백·줄바꿈", "  \n team.example.com \t\n", "server", { base: "https://team.example.com" }],
  ["폭 없는 공백", "​team.example.com﻿", "server", { base: "https://team.example.com" }],
  ["oort://join 서버만", "oort://join?server=https%3A%2F%2Fteam.example.com", "server", { base: "https://team.example.com" }],
  // --- 그 밖 → 당황 + 합니다체
  ["빈 칸", "   ", "empty"],
  ["낱말 하나", "hello", "invalid"],
  ["한국어 문장", "우리 팀 서버", "invalid"],
  ["ftp 스킴", "ftp://team.example.com", "invalid"],
  ["기기 연결 링크", `oort://link?server=https%3A%2F%2Fteam.example.com&token=${TOKEN}`, "invalid"],
  ["짧은 코드 모양", "Ab3-_x", "invalid"],
];

describe("D0 한 칸 판별 표 (#2808)", () => {
  it.each(TABLE)("%s", (_label, input, kind, extra) => {
    const decision = classifyEntry(input);
    expect(decision.kind).toBe(kind);
    if (extra) expect(decision).toMatchObject(extra);
    if (decision.kind === "invalid") {
      // 폼 오류는 합니다체이고 다음 행동을 말한다(ADR-0193 D11).
      expect(failureMessageText(koreanFormatMessage, decision.message)).toMatch(/니다\./);
      expect(failureMessageText(koreanFormatMessage, decision.message)).not.toMatch(/—|–/);
    }
  });

  it("covers every branch the issue names", () => {
    const kinds = new Set(TABLE.map(([, input]) => classifyEntry(input).kind));
    expect([...kinds].sort()).toEqual(["claim", "empty", "invalid", "invite", "server"]);
  });

  it("never echoes an invite code or claim token into an error sentence", () => {
    for (const input of [`https://team.example.com/claim/${TOKEN.slice(0, 20)}`, `oort://claim/${TOKEN}`]) {
      const decision = classifyEntry(input);
      expect(decision.kind).toBe("invalid");
      if (decision.kind === "invalid") {
        expect(failureMessageText(koreanFormatMessage, decision.message)).not.toContain(TOKEN.slice(0, 20));
      }
    }
  });

  it("picks the invite link out of a card that also lists the bare server", () => {
    expect(
      pickEntryToken(`서버 주소: https://team.example.com\n링크: oort://join?code=${CODE}`)
    ).toBe(`oort://join?code=${CODE}`);
  });
  // #5785 H1: 「바꾸기」로 연 칸에 앞 서버 주소가 채워져 있을 때 링크를 붙여 넣으면 그 뒤에 이어 붙는다.
  describe("앞 서버 주소 뒤에 이어 붙은 링크", () => {
    const NEXT = `https://next.example.com/?code=${CODE}`;
    const GLUED: readonly [label: string, input: string][] = [
      ["포트 있는 앞 서버", `http://127.0.0.1:6051${NEXT}`],
      ["포트 없는 https 앞 서버", `https://oort.team-a.example.com${NEXT}`],
      ["경로가 붙은 앞 서버", `https://team-a.example.com/oort${NEXT}`],
      ["끝 슬래시가 붙은 앞 서버", `https://team-a.example.com/${NEXT}`],
      ["스킴 없는 앞 서버", `team-a.example.com${NEXT}`],
      ["공백으로 이어진 앞 서버", `https://team-a.example.com ${NEXT}`],
    ];

    it.each(GLUED)("%s: 마지막 온전한 링크를 고른다", (_label, input) => {
      expect(classifyEntry(input)).toEqual({
        kind: "invite",
        serverUrl: "https://next.example.com",
        inviteCode: CODE,
      });
    });

    it("oort:// 초대가 이어 붙어도 마지막 링크를 고른다", () => {
      const link = `oort://join?server=https%3A%2F%2Fnext.example.com&code=${CODE}`;
      for (const prefix of ["https://oort.team-a.example.com", "http://127.0.0.1:6051", "https://team-a.example.com/oort"]) {
        expect(classifyEntry(`${prefix}${link}`)).toEqual({
          kind: "invite",
          serverUrl: "https://next.example.com",
          inviteCode: CODE,
        });
      }
    });

    it("주소만 이어 붙어도 마지막 주소다", () => {
      expect(classifyEntry("https://team-a.example.comhttps://next.example.com")).toEqual({
        kind: "server",
        base: "https://next.example.com",
      });
    });

    it("링크 안의 server=https:// 는 가르지 않는다", () => {
      const raw = `oort://join?server=https://next.example.com&code=${CODE}`;
      expect(pickEntryToken(raw)).toBe(raw);
    });

    it("망가진 호스트 이름은 어떤 입력에서도 서버로 서지 않는다", () => {
      for (const input of [
        "https://oort.team-a.example.comhttps",
        "oort.team-a.example.comhttps",
        "https://127.0.0.1https",
        "http://127.0.0.1:6051https",
        "oort.team-a.example.comhttps//next.example.com",
      ]) {
        expect(classifyEntry(input).kind, input).toBe("invalid");
      }
    });

    it("제품 이름이나 http로 끝나는 사내 주소는 그대로 서버다", () => {
      for (const [input, base] of [
        ["http://team-oort:8080", "http://team-oort:8080"],
        ["http://my-momo", "http://my-momo"],
        ["http://localhttp:3000", "http://localhttp:3000"],
        ["https://chat.teamoort", "https://chat.teamoort"],
        ["chat.corp-momo", "https://chat.corp-momo"],
      ] as const) {
        const decision = classifyEntry(input);
        expect(decision.kind, input).toBe("server");
        if (decision.kind === "server") expect(decision.base, input).toBe(base);
      }
    });

    it("초대 링크의 서버가 제품 이름으로 끝나도 초대로 읽는다", () => {
      const code = "A".repeat(32);
      const decision = classifyEntry(`http://team-oort:8080/join?code=${code}`);
      expect(decision.kind).toBe("invite");
      if (decision.kind === "invite") expect(decision.serverUrl).toBe("http://team-oort:8080");
    });
  });
});
