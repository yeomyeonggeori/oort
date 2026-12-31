import { describe, expect, it } from "vitest";
import { createLocaleService } from "../../i18n/context";
import { catalog } from "../../i18n/generated/ko-KR";
import { resolveLocaleContext } from "../../i18n/locale";
import { keyExpiryTitle } from "./keyExpiry";

const locale = (timeZone: string) => createLocaleService({
  ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"], timeZone, hourCycle: "h23" }),
  catalog,
});
const seoul = locale("Asia/Seoul");
const now = Date.UTC(2026, 0, 7, 6);
const key = { baseUrl: "https://openrouter.ai/api/v1" };
const soon = { ...key, keyExpiresAtMs: Date.UTC(2026, 0, 10, 6) };
const hop = { ...soon, enabled: true, position: 1 };

describe("팀 키 만료 안내", () => {
  it("0번은 한 번만 세고 교체 뒤 예전 0번을 되살리지 않는다", () => {
    const chain = { entries: [{ ...hop, position: 0 }] };
    expect(keyExpiryTitle(soon, chain, now, seoul)).toBe("OpenRouter 키가 3일 뒤 끝나요");
    expect(keyExpiryTitle(key, chain, now, seoul)).toBeNull();
  });

  it("꺼진 예비 키를 빼고 켜진 키만 한 장에 모은다", () => {
    const off = { ...hop, position: 2, enabled: false };
    expect(keyExpiryTitle(key, { entries: [off] }, now, seoul)).toBeNull();
    expect(keyExpiryTitle(key, { entries: [hop] }, now, seoul)).toBe("OpenRouter 키가 3일 뒤 끝나요");
    expect(keyExpiryTitle(soon, { entries: [hop, off] }, now, seoul)).toBe("팀 API 키 2개가 곧 끝나요");
  });

  it("같은 시각이 서울 달력으로 7일 뒤, LA 달력으로 8일 뒤다", () => {
    const last = { ...key, keyExpiresAtMs: Date.UTC(2026, 0, 14, 14, 59) };
    expect(keyExpiryTitle(last, {}, now, seoul)).toBe("OpenRouter 키가 7일 뒤 끝나요");
    expect(keyExpiryTitle(last, {}, now, locale("America/Los_Angeles"))).toBeNull();
  });

  it("오늘부터 만료 순간과 그 뒤에도 남는다", () => {
    const at = { ...key, keyExpiresAtMs: now };
    expect(keyExpiryTitle(at, {}, now - 1, seoul)).toBe("OpenRouter 키가 오늘 끝나요");
    expect(keyExpiryTitle(at, {}, now, seoul)).toBe("OpenRouter 키가 끝났어요");
    expect(keyExpiryTitle(at, {}, now + 86_400_000, seoul)).toBe("OpenRouter 키가 끝났어요");
  });

  it("여러 키 중 이미 끝난 키는 곧 끝나는 키와 구분한다", () => {
    const expired = { ...key, keyExpiresAtMs: now };
    const past = { ...hop, keyExpiresAtMs: now - 1 };
    expect(keyExpiryTitle(expired, { entries: [past] }, now, seoul)).toBe("팀 API 키 2개가 끝났어요");
    expect(keyExpiryTitle(expired, { entries: [hop] }, now, seoul)).toBe("팀 API 키 1개가 끝났고 1개가 곧 끝나요");
  });

  it("날짜를 모르면 세지 않고 임의 주소와 이름도 옮기지 않는다", () => {
    expect(keyExpiryTitle(key, { entries: [{ ...hop, keyExpiresAtMs: null }] }, now, seoul)).toBeNull();
    expect(keyExpiryTitle({ ...key, keyExpiresAtMs: 1e20 }, undefined, now, seoul)).toBeNull();
    const other = { ...soon, baseUrl: "https://example.org", endpointLabel: "private", bearerLast4: "abcd" };
    expect(keyExpiryTitle(other, {}, now, seoul)).toBe("팀 API 키가 3일 뒤 끝나요");
  });
});
