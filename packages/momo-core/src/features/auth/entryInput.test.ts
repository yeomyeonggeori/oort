import { describe, expect, it } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import {
  ENTRY_BROKEN_HOST_SAMPLES,
  ENTRY_CLASSIFY_SAMPLES,
  ENTRY_GLUED_INVITE_SAMPLES,
  ENTRY_INTERNAL_HOST_SAMPLES,
  ENTRY_SAMPLE_CODE,
  ENTRY_SAMPLE_TOKEN,
} from "../../testkit/entryInputSamples";
import { createMessageCopy } from "../../testkit/i18n";
import { isClaimPath, readClaimToken } from "./claimPath";
import { classifyEntry, pickEntryToken, serverLabel } from "./entryInput";
import { failureMessageText } from "./failureMessage";

const koFormat = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });

describe("코어 한 칸 판별 표 (#2808 · #6728)", () => {
  it.each(ENTRY_CLASSIFY_SAMPLES)("%s", (_label, input, kind, extra) => {
    const decision = classifyEntry(input);
    expect(decision.kind).toBe(kind);
    if (extra) expect(decision).toMatchObject(extra);
    if (decision.kind === "invalid") {
      const text = failureMessageText(koFormat, decision.message);
      expect(text).toMatch(/니다\./);
      expect(text).not.toMatch(/—|–/);
    }
  });

  it("covers every branch", () => {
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
        expect(failureMessageText(koFormat, decision.message)).not.toContain(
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

  it("formats serverLabel without scheme", () => {
    expect(serverLabel("https://team.example.com:8080/momo")).toBe("team.example.com:8080/momo");
    expect(serverLabel("HTTP://10.0.0.5:8080")).toBe("10.0.0.5:8080");
  });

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

    it("포트 범위 초과 등 호스트 모양의 잘못된 주소도 한글 원문이 아니라 사전 키 오류를 돌려준다", () => {
      for (const input of ["team.example.com:99999", "foo^bar.com"]) {
        const decision = classifyEntry(input);
        expect(decision, input).toEqual({
          kind: "invalid",
          message: { key: "auth.entry.invalidAddress" },
        });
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

  describe("claim path", () => {
    it("recognises and parses sealed /claim/<token> paths", () => {
      expect(isClaimPath(`/claim/${ENTRY_SAMPLE_TOKEN}`)).toBe(true);
      expect(isClaimPath("/claim")).toBe(true);
      expect(isClaimPath("/login")).toBe(false);
      expect(readClaimToken(`/claim/${ENTRY_SAMPLE_TOKEN}`)).toBe(ENTRY_SAMPLE_TOKEN);
      expect(readClaimToken(`/claim/${ENTRY_SAMPLE_TOKEN}/`)).toBe(ENTRY_SAMPLE_TOKEN);
      expect(readClaimToken("/claim/")).toBeNull();
      expect(readClaimToken(`/claim/${ENTRY_SAMPLE_TOKEN}=`)).toBeNull();
      expect(readClaimToken(`/claim/${ENTRY_SAMPLE_TOKEN}/extra`)).toBeNull();
      expect(readClaimToken("/claim/short")).toBeNull();
    });
  });
});
