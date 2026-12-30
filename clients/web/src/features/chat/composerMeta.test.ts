import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { composerMetaMode, keepPhoneDmHint } from "./composerMeta";

const source = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

const composer = source("./Composer.tsx");
const typingLine = source("./TypingLine.tsx");
const tokens = readFileSync(
  fileURLToPath(new URL("../../design/tokens.css", import.meta.url)),
  "utf8"
);

describe("컴포저 공유 액션 슬롯 (U-8 · #1749)", () => {
  it("할 말이 없으면 빈 슬롯이고, 넓은 화면의 1:1 안내는 이 슬롯에 선다", () => {
    const idle = { hasDmHint: false, isMobile: false };
    expect(composerMetaMode(idle)).toBe("empty");
    expect(composerMetaMode({ ...idle, isMobile: true })).toBe("empty");
    expect(composerMetaMode({ ...idle, hasDmHint: true })).toBe("hint");
  });

  it("폰 DM 안내는 공유 슬롯 밖에서 상시 유지한다", () => {
    const phoneDm = { hasDmHint: true, isMobile: true };
    expect(keepPhoneDmHint(phoneDm)).toBe(true);
    expect(composerMetaMode(phoneDm)).toBe("empty");
  });

  it("링크 자리표시가 남아 있으면 폰에서도 힌트 슬롯을 연다", () => {
    expect(
      composerMetaMode({
        hasDmHint: false,
        isMobile: true,
        hasPendingLink: true,
      })
    ).toBe("hint");
  });

  it("힌트·빈 판은 액션 행의 가로 슬롯만 쓰고 예약 세로 행을 만들지 않는다", () => {
    expect(composer).toContain(
      '"min-w-0 flex-1 truncate text-right text-meta text-ink-muted"'
    );
    expect(composer).toContain(
      'data-composer-meta-slot={sharedRow ? "" : undefined}'
    );
    expect(composer).toMatch(/data-testid="composer-meta-empty"\s+data-composer-meta-slot=""/);
    // 액션 행은 한 부품(`ComposerCard`)이 그리고(#5324) 가운데 슬롯(`meta`)에 힌트 줄을 채널 입력창이 넘긴다.
    expect(composer).toMatch(/meta=\{[\s\S]*?<ComposerHint[\s\S]*?composer-meta-empty/);
    expect(readFileSync(fileURLToPath(new URL("./ComposerCard.tsx", import.meta.url)), "utf8")).toMatch(
      /\$\{testIdPrefix\}-actions[\s\S]*?\{tools\}[\s\S]*?\{meta\}[\s\S]*?\{send\}/
    );
    expect(composer).toContain("COMPOSER_FORMAT_LINK_HINT");
    expect(composer).toContain("composerFormatHasPendingLink");
    expect(composer).toContain('data-testid="composer-link-hint"');
  });
});

describe("작성 중 표시는 입력창 밖에 선다", () => {
  it("카드 아래에는 보내기가 막힐 때만 안내를 둔다", () => {
    expect(composer).not.toContain("useTypists");
    expect(composer).toContain("<TypingLine blocked={offline ? blockedLine : null} />");
    expect(typingLine).toContain("if (!blocked) return null");
    expect(typingLine.match(/role="status"/g)).toHaveLength(1);
    expect(tokens).toContain("block-size: calc(var(--text-meta--line-height) + 2 * var(--spacing-1))");
  });
});
