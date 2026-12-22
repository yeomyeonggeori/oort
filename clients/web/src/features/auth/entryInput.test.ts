import { failureMessageText } from "@momo/core/features/auth/failureMessage";
import {
  ENTRY_BROKEN_HOST_SAMPLES,
  ENTRY_CLASSIFY_SAMPLES,
  ENTRY_GLUED_INVITE_SAMPLES,
  ENTRY_INTERNAL_HOST_SAMPLES,
  ENTRY_SAMPLE_CODE,
  ENTRY_SAMPLE_TOKEN,
} from "@momo/core/testkit/entryInputSamples";
import { koreanFormatMessage } from "@/testing/koLocale";
import { describe, expect, it } from "vitest";
import { classifyEntry, pickEntryToken } from "./entryInput";

// D0 한 칸 판별 표 (#2808 Acceptance · #6728 공용 표본 표): oort:// 링크, https 링크,
// 맨 도메인, 스킴 유무, 끝 슬래시, 포트, 대소문자, 공백·붙여 넣기 잡음.

describe("D0 한 칸 판별 표 (#2808)", () => {
  for (const [label, input, kind, extra] of ENTRY_CLASSIFY_SAMPLES) {
    it(label, () => {
      const decision = classifyEntry(input);
      expect(decision.kind).toBe(kind);
      if (extra) expect(decision).toMatchObject(extra);
      if (decision.kind === "invalid") {
        // 폼 오류도 해요체이고 다음 행동을 말한다(#8058, ADR-0213).
        expect(failureMessageText(koreanFormatMessage, decision.message)).toMatch(/요\./);
        expect(failureMessageText(koreanFormatMessage, decision.message)).not.toMatch(/—|–/);
      }
    });
  }

  it("covers every branch the issue names", () => {
    const kinds = new Set(ENTRY_CLASSIFY_SAMPLES.map(([, input]) => classifyEntry(input).kind));
    expect([...kinds].sort()).toEqual(["claim", "empty", "invalid", "invite", "server"]);
  });

  it("never echoes an invite code or claim token into an error sentence", () => {
    for (const input of [
      `https://team.example.com/claim/${ENTRY_SAMPLE_TOKEN.slice(0, 20)}`,
      `oort://claim/${ENTRY_SAMPLE_TOKEN}`,
    ]) {
      const decision = classifyEntry(input);
      expect(decision.kind).toBe("invalid");
      if (decision.kind === "invalid") {
        expect(failureMessageText(koreanFormatMessage, decision.message)).not.toContain(
          ENTRY_SAMPLE_TOKEN.slice(0, 20)
        );
      }
    }
  });

  it("picks the invite link out of a card that also lists the bare server", () => {
    expect(
      pickEntryToken(`서버 주소: https://team.example.com\n링크: oort://join?code=${ENTRY_SAMPLE_CODE}`)
    ).toBe(`oort://join?code=${ENTRY_SAMPLE_CODE}`);
  });

  // #5785 H1: 「바꾸기」로 연 칸에 앞 서버 주소가 채워져 있을 때 링크를 붙여 넣으면 그 뒤에 이어 붙는다.
  describe("앞 서버 주소 뒤에 이어 붙은 링크", () => {
    it.each(ENTRY_GLUED_INVITE_SAMPLES)("%s: 마지막 온전한 링크를 고른다", (_label, input) => {
      expect(classifyEntry(input)).toEqual({
        kind: "invite",
        serverUrl: "https://next.example.com",
        inviteCode: ENTRY_SAMPLE_CODE,
      });
    });

    it("oort:// 초대가 이어 붙어도 마지막 링크를 고른다", () => {
      const link = `oort://join?server=https%3A%2F%2Fnext.example.com&code=${ENTRY_SAMPLE_CODE}`;
      for (const prefix of [
        "https://oort.team-a.example.com",
        "http://127.0.0.1:6051",
        "https://team-a.example.com/oort",
      ]) {
        expect(classifyEntry(`${prefix}${link}`)).toEqual({
          kind: "invite",
          serverUrl: "https://next.example.com",
          inviteCode: ENTRY_SAMPLE_CODE,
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
      const raw = `oort://join?server=https://next.example.com&code=${ENTRY_SAMPLE_CODE}`;
      expect(pickEntryToken(raw)).toBe(raw);
    });

    it("망가진 호스트 이름은 어떤 입력에서도 서버로 서지 않는다", () => {
      for (const input of ENTRY_BROKEN_HOST_SAMPLES) {
        expect(classifyEntry(input).kind, input).toBe("invalid");
      }
    });

    it("제품 이름이나 http로 끝나는 사내 주소는 그대로 서버다", () => {
      for (const [input, base] of ENTRY_INTERNAL_HOST_SAMPLES) {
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
