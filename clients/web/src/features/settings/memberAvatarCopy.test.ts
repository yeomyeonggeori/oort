import { describe, expect, it } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import {
  memberAvatarPickError,
  memberAvatarUploadError,
} from "./memberAvatarCopy";
import { koreanFormatMessage } from "@/testing/koLocale";

// 이 모듈은 사전 키를 돌려준다. 단정은 한국어 화면이 그리는 문장 그대로다.
const ko = (key: Parameters<typeof koreanFormatMessage>[0] | null) => (key === null ? null : koreanFormatMessage(key as never));

describe("memberAvatarPickError", () => {
  const MIB = 1024 * 1024;
  it.each(["image/png", "image/jpeg", "image/gif", "image/webp"])("%s 는 통과", (type) => {
    expect(memberAvatarPickError({ type, size: 10 })).toBeNull();
  });
  it("SVG·PDF·빈 type 은 거른다", () => {
    for (const type of ["image/svg+xml", "application/pdf", ""]) {
      expect(ko(memberAvatarPickError({ type, size: 10 }))).toMatch(/PNG, JPG, GIF, WebP/);
    }
  });
  it("5MiB 정확히는 통과, 1바이트 넘으면 거절, 0바이트도 거절", () => {
    expect(memberAvatarPickError({ type: "image/png", size: 5 * MIB })).toBeNull();
    expect(ko(memberAvatarPickError({ type: "image/png", size: 5 * MIB + 1 }))).toBe(
      "프로필 사진은 5MB까지 올릴 수 있어요."
    );
    expect(ko(memberAvatarPickError({ type: "image/png", size: 0 }))).toMatch(/비어 있는/);
  });
});

describe("memberAvatarUploadError", () => {
  it("서버 코드마다 다른 합니다체 문구", () => {
    const messages = [413, 422, 409, 429, 500].map((status) =>
      ko(memberAvatarUploadError(new ApiError(status, "x")))
    );
    expect(new Set(messages).size).toBe(5);
    expect(messages[0]).toMatch(/5MB까지/);
    expect(messages[1]).toMatch(/4096px/);
    expect(messages[2]).toMatch(/다시 골라/);
    expect(messages[3]).toMatch(/너무 자주/);
    for (const m of messages) expect(m).toMatch(/(어요|주세요)\.$/);
  });
  it("ApiError 가 아니면 일반 문구", () => {
    expect(ko(memberAvatarUploadError(new Error("boom")))).toMatch(/올리지 못했어요/);
  });
});
