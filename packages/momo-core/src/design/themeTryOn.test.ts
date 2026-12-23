import { describe, expect, it } from "vitest";
import { DEFAULT_APPEARANCE, changeAppearance, type WebAppearance } from "./appearance";
import { exportWebThemeFile, planThemeFileApply, readThemeFile } from "./themeFile";
import {
  THEME_TRY_ON_DURATION_MS,
  THEME_TRY_ON_USER_ID,
  appearanceSnapshotFields,
  buildTryOnPreview,
  formatTryOnRemaining,
  isTryOnExpired,
  tryOnRemainingMs,
} from "./themeTryOn";
import type { UserTheme } from "./userTheme";

describe("세팅 입어 보기 · 스냅샷 · 출처 비노출", () => {
  it("입어 보기 수명은 10분이고, 남은 시간과 만료를 정확히 잰다", () => {
    expect(THEME_TRY_ON_DURATION_MS).toBe(600_000);
    const start = 1_000_000;
    const expires = start + THEME_TRY_ON_DURATION_MS;
    expect(isTryOnExpired(expires, expires - 1)).toBe(false);
    expect(isTryOnExpired(expires, expires)).toBe(true);
    expect(tryOnRemainingMs(expires, start + 61_000)).toBe(539_000);
    expect(tryOnRemainingMs(expires, expires + 5_000)).toBe(0);
    expect(formatTryOnRemaining(600_000).text).toBe("10:00");
    expect(formatTryOnRemaining(599_001).text).toBe("10:00");
    expect(formatTryOnRemaining(599_000).text).toBe("9:59");
    expect(formatTryOnRemaining(5_000).text).toBe("0:05");
    expect(formatTryOnRemaining(0).text).toBe("0:00");
  });

  it("입어 보기는 마지막 저장 모양 위에 메모리에만 얹고, 원본 상태를 바꾸지 않는다", () => {
    const saved: WebAppearance = { ...DEFAULT_APPEARANCE, theme: "dawnsky", scheme: "light", density: "comfortable", fontSize: "larger" };
    const raw = JSON.stringify({
      format: "oort-theme",
      version: 1,
      id: "look",
      name: "바다 안개",
      extends: "oort:noeul",
      scheme: "dark",
      overrides: { dark: { ink: "#F2F4F8" } },
      text: { density: "compact", fontSize: "smaller" },
    });
    const read = readThemeFile(raw);
    if (!read.ok) throw new Error(read.step);
    const plan = planThemeFileApply(read.look, saved, { keepFontSize: true });
    const preview = buildTryOnPreview(saved, plan, 5_000);

    expect(saved.theme).toBe("dawnsky");
    expect(saved.scheme).toBe("light");
    expect(preview.userTheme?.id).toBe(THEME_TRY_ON_USER_ID);
    expect(preview.appearance.theme).toBe(`user:${THEME_TRY_ON_USER_ID}`);
    expect(preview.appearance.scheme).toBe("dark");
    expect(preview.appearance.density).toBe("compact");
    // 남의 카드(keepFontSize: true)에서는 내 글자 크기를 지킨다.
    expect(preview.appearance.fontSize).toBe("larger");
  });

  it("스냅샷을 다시 적용하면 적용 전 모양(기본값으로 돌아간 옵션 칸 포함)이 그대로 복원된다", () => {
    const before: WebAppearance = {
      ...DEFAULT_APPEARANCE,
      theme: "graphite",
      scheme: "light",
      density: "comfortable",
      fontSize: "default",
      wallpaper: undefined,
      overrides: undefined,
    };
    const snapshot = appearanceSnapshotFields(before);
    const after = changeAppearance(
      before,
      { theme: "noeul", scheme: "dark", density: "compact", wallpaper: { kind: "solid", id: "sage" }, overrides: { dark: { band: "#141B2B" } } },
      "theme-file",
      1_000
    );
    const restored = changeAppearance(after, snapshot, "self", 2_000);
    expect(restored.theme).toBe("graphite");
    expect(restored.scheme).toBe("light");
    expect(restored.density).toBe("comfortable");
    expect(restored.wallpaper).toBeUndefined();
    expect(restored.overrides).toBeUndefined();
  });

  it("받은 세팅을 고친 뒤 다시 내보내도 원래 사람의 이름과 출처 칸은 파일에 실리지 않는다(C10-24 3)", () => {
    const receivedEdited: UserTheme = {
      id: "mine-7",
      name: "내 바다 안개",
      base: "dawnsky",
      signal: null,
      overrides: { dark: { ink: "#F1F2F4" } },
      origin: { kind: "received", from: "박도윤", receivedAtMs: 1_700_000_000_000, edited: true },
    };
    const appearance: WebAppearance = { ...DEFAULT_APPEARANCE, theme: "user:mine-7" };
    const exported = exportWebThemeFile(appearance, receivedEdited, receivedEdited.name);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.text).not.toContain("박도윤");
    expect(exported.text).not.toContain("origin");
    expect(exported.text).not.toContain("receivedAtMs");
    expect(exported.text).not.toContain("author");
  });
});
