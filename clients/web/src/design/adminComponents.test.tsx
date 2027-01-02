// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Bot } from "lucide-react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { compileTokensCss } from "@/design/appearance/compileTokensTestKit";
import { CardHead } from "@/design/ui/card-head";
import { PermissionIndicator, PERMISSION_INDICATOR_SCOPES } from "@/design/ui/permission-indicator";
import { StatusChip, STATUS_CHIP_TONES, type StatusChipTone } from "@/design/ui/status-chip";
import { CHIP_CLASS, StatusChip as ReexportedStatusChip } from "@/features/common/chip";
import { InlineBanner } from "@/features/common/States";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "../../../..");
const TOKENS_CSS = readFileSync(join(HERE, "tokens.css"), "utf8");
const LEDGER_MD = readFileSync(join(REPO_ROOT, "docs/design-system/components.md"), "utf8");

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let koLocale: AppLocale;
let enLocale: AppLocale;
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  koLocale = await koreanLocale();
  enLocale = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mount(node: React.ReactNode, locale: AppLocale = koLocale): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(createElement(LocaleProvider, { locale, children: node }));
  });
  return host;
}

describe("관리 화면 공용 부품 ② (시안 10 H9, #6625)", () => {
  it("StatusChip: 다섯 톤 모두 테두리 없는 옅은 면 채움 · 높이 20 · 좌우 8 · 모서리 10 · 글자 12/500 · 낱말 필수", () => {
    expect(ReexportedStatusChip).toBe(StatusChip);
    expect(CHIP_CLASS).toContain("rounded-sm");

    const tones: Array<[StatusChipTone, string, string]> = [
      ["ok", "연결됨", "bg-ok-soft"],
      ["warn", "확인 필요", "bg-warn-soft"],
      ["neutral", "보통", "bg-muted-soft"],
      ["agent", "나만 써요", "bg-agent-soft"],
      ["danger", "연결 끊김", "bg-danger-soft"],
    ];
    expect(Object.keys(STATUS_CHIP_TONES).sort()).toEqual(["agent", "danger", "neutral", "ok", "warn"]);

    const el = mount(
      createElement(
        "div",
        null,
        tones.map(([tone, label]) =>
          createElement(StatusChip, { key: tone, tone, testId: `chip-${tone}`, children: label })
        )
      )
    );

    for (const [tone, label, fill] of tones) {
      const chip = el.querySelector<HTMLElement>(`[data-testid="chip-${tone}"]`);
      expect(chip, tone).not.toBeNull();
      expect(chip?.getAttribute("data-status-chip")).toBe(tone);
      expect(chip?.textContent?.trim()).toBe(label);
      const classes = chip?.className.split(/\s+/) ?? [];
      expect(classes).toEqual(
        expect.arrayContaining(["min-h-admin-chip", "px-2", "rounded-md", "text-meta", "font-medium", fill])
      );
      expect(classes.some((c) => c.startsWith("border"))).toBe(false);
    }
  });

  it("CardHead: 아이콘 칸 36×36(모서리 10 · --surface-muted) · 사이 8 · 이름 15/600 · 수 칩 · 오른쪽 끝 자리", () => {
    const el = mount(
      createElement(CardHead, {
        icon: createElement(Bot, { "aria-hidden": "true" }),
        title: "에이전트",
        titleId: "head-agents",
        count: "3명",
        trailing: createElement(PermissionIndicator, { scope: "workspaceAdmin", canChange: false }),
        testId: "card-head",
      })
    );
    const head = el.querySelector<HTMLElement>('[data-testid="card-head"]')!;
    const iconBox = head.querySelector<HTMLElement>("[data-card-head-icon]")!;
    const title = head.querySelector<HTMLElement>("[data-card-head-title]")!;
    const countChip = head.querySelector<HTMLElement>('[data-status-chip="neutral"]')!;
    const trailing = head.querySelector<HTMLElement>("[data-card-head-trailing]")!;

    expect(head.className.split(/\s+/)).toContain("gap-2");
    expect(iconBox.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["size-admin-tile", "rounded-md", "bg-surface-muted"])
    );
    expect(title.tagName).toBe("H2");
    expect(title.id).toBe("head-agents");
    expect(title.textContent).toBe("에이전트");
    expect(title.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["text-body", "font-semibold", "text-ink"])
    );
    expect(countChip.textContent).toBe("3명");
    expect(countChip.hasAttribute("data-numeric")).toBe(true);
    expect(trailing.textContent).toBe("소유자·관리자만 바꿔요");
  });

  it("InlineBanner variant=band: 모서리 14 · 안쪽 10×12 · 아이콘 16 · 글 14 + 보조 12 흐림 · 챙길 것/알림 면 · 오른쪽 행동 하나", () => {
    const onAction = vi.fn();
    const el = mount(
      createElement(
        "div",
        null,
        createElement(InlineBanner, {
          variant: "band",
          tone: "warn",
          message: "확인이 필요해요.",
          detail: "다시 인증하면 바로 이어서 쓸 수 있어요.",
          actionLabel: "확인하기",
          onAction,
          testId: "band-warn",
        }),
        createElement(InlineBanner, {
          variant: "band",
          tone: "neutral",
          message: "안내 한 줄이에요.",
          detail: "보조 설명이에요.",
          testId: "band-neutral",
        })
      )
    );

    const warn = el.querySelector<HTMLElement>('[data-testid="band-warn"]')!;
    expect(warn.getAttribute("data-inline-banner-variant")).toBe("band");
    expect(warn.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["rounded-lg", "py-admin-band-y", "px-3", "text-label", "bg-warn-soft"])
    );
    expect(warn.className.split(/\s+/)).not.toContain("border-b");
    expect(warn.querySelector<HTMLElement>("[data-inline-banner-icon] svg")?.getAttribute("class")).toContain("size-4");
    expect(warn.querySelector<HTMLElement>("[data-inline-banner-detail]")?.className).toContain("text-meta");
    expect(warn.querySelector<HTMLElement>("[data-inline-banner-detail]")?.className).toContain("text-ink-muted");
    const buttons = warn.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    act(() => buttons[0]?.click());
    expect(onAction).toHaveBeenCalledTimes(1);

    const neutral = el.querySelector<HTMLElement>('[data-testid="band-neutral"]')!;
    expect(neutral.className.split(/\s+/)).toContain("bg-surface-muted");
    expect(neutral.querySelectorAll("button")).toHaveLength(0);
  });

  it("PermissionIndicator: 바꿀 수 있는 사람과 아직 모르는 때에는 아무것도 서지 않는다 (#8092)", () => {
    for (const canChange of [true, null]) {
      const el = mount(
        createElement("div", null, ...(["operator", "workspaceAdmin"] as const).map((scope) => createElement(PermissionIndicator, { key: scope, scope, canChange })))
      );
      expect(el.firstElementChild!.childNodes, String(canChange)).toHaveLength(0);
      act(() => root?.unmount());
      el.remove();
      root = null;
      host = null;
    }
  });

  it("PermissionIndicator: 자물쇠 12 + 글 12 흐림, 낱말은 정확히 둘뿐이고 섞이지 않는다", () => {
    expect(Object.keys(PERMISSION_INDICATOR_SCOPES).sort()).toEqual(["operator", "workspaceAdmin"]);

    const koEl = mount(
      createElement(
        "div",
        null,
        createElement(PermissionIndicator, { scope: "operator", canChange: false, testId: "perm-op" }),
        createElement(PermissionIndicator, { scope: "workspaceAdmin", canChange: false, testId: "perm-ws" })
      ),
      koLocale
    );
    const op = koEl.querySelector<HTMLElement>('[data-testid="perm-op"]')!;
    const ws = koEl.querySelector<HTMLElement>('[data-testid="perm-ws"]')!;

    expect(op.textContent).toBe("운영자만 바꿔요");
    expect(ws.textContent).toBe("소유자·관리자만 바꿔요");
    expect(op.className.split(/\s+/)).toEqual(expect.arrayContaining(["text-meta", "text-ink-muted"]));
    expect(op.querySelector("svg")?.getAttribute("class")).toContain("size-3");
    expect(ws.querySelector("svg")?.getAttribute("class")).toContain("size-3");

    act(() => root?.unmount());
    koEl.remove();
    root = null;
    host = null;

    const enEl = mount(
      createElement(
        "div",
        null,
        createElement(PermissionIndicator, { scope: "operator", canChange: false, testId: "perm-op" }),
        createElement(PermissionIndicator, { scope: "workspaceAdmin", canChange: false, testId: "perm-ws" })
      ),
      enLocale
    );
    expect(enEl.querySelector('[data-testid="perm-op"]')?.textContent).toBe("Only the operator can change this");
    expect(enEl.querySelector('[data-testid="perm-ws"]')?.textContent).toBe("Only owners and admins can change this");
    expect(enEl.textContent).not.toMatch(/[가-힣]/);
  });
});

describe("관리 화면 토큰 컴파일 · 장부 · 7개 언어 사전 (#6625)", () => {
  it("tokens.css가 관리 화면 치수 토큰과 admin-head-edge 유틸을 실제 CSS로 컴파일한다", async () => {
    const css = await compileTokensCss([
      "min-h-admin-chip",
      "size-admin-tile",
      "py-admin-band-y",
      "gap-admin-card-gap",
      "p-admin-body",
      "px-admin-body",
      "gap-admin-head-gap",
      "max-w-admin-max",
      "size-admin-hero-avatar",
      "admin-head-edge",
      "rounded-md",
      "rounded-lg",
      "rounded-2xl",
      "px-2",
      "px-3",
      "text-meta",
      "text-label",
      "text-body",
      "text-title",
      "font-medium",
      "font-semibold",
    ]);

    expect(TOKENS_CSS).toMatch(/--spacing-admin-chip:\s*20px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-admin-tile:\s*36px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-admin-band-y:\s*10px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-admin-card-gap:\s*10px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-admin-body:\s*20px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-admin-head-gap:\s*6px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-admin-max:\s*960px;/);
    expect(TOKENS_CSS).toMatch(/--spacing-admin-hero-avatar:\s*44px;/);
    expect(css).toMatch(/\.admin-head-edge[\s\S]*border-block-end:\s*0/);
    expect(css).toMatch(/\.admin-head-edge[\s\S]*box-shadow:\s*var\(--head-edge\)/);
    expect(css).toMatch(/\.min-h-admin-chip[\s\S]*min-height:\s*var\(--spacing-admin-chip\)/);
    expect(css).toMatch(/\.size-admin-tile[\s\S]*width:\s*var\(--spacing-admin-tile\)/);
    expect(css).toMatch(/\.py-admin-band-y[\s\S]*padding-block:\s*var\(--spacing-admin-band-y\)/);
    expect(css).toMatch(/\.max-w-admin-max[\s\S]*max-width:\s*var\(--spacing-admin-max\)/);
  });

  it("components.md의 「관리 화면」 절이 부품 파일 · 견본 · 시험을 가리키고, 「공용 부품이 없는 일」에서 섹션 머리와 칩/배지 부품이 빠졌다", () => {
    expect(LEDGER_MD).toContain("## 관리 화면 — 웹 규격");
    for (const ref of [
      "clients/web/src/design/ui/card-head.tsx",
      "clients/web/src/design/ui/status-chip.tsx",
      "clients/web/src/design/ui/permission-indicator.tsx",
      "clients/web/src/features/common/States.tsx",
      "AdminComponentsGallery",
      "adminComponents.test.tsx",
      "aiHubOverview.browser.test.ts",
      "chipVessel.test.ts",
    ]) {
      expect(LEDGER_MD, ref).toContain(ref);
    }

    const missingLine = LEDGER_MD.split("\n").find((line) =>
      line.includes("공용 부품이 **없는** 일은")
    );
    expect(missingLine).toBeDefined();
    expect(missingLine).not.toContain("칩/배지 부품");
    expect(missingLine).not.toContain("섹션 머리");
  });

  it("새 사전 키가 일곱 언어 장부(common.json · aiHub.json) 모두에 비어 있지 않은 글로 들어 있다", () => {
    const locales = ["en-US", "ko-KR", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const;
    const commonKeys = [
      "common.permission.operatorOnly",
      "common.permission.workspaceAdminOnly",
      "common.galleryAdmin.heading",
      "common.galleryAdmin.cardHeadLabel",
      "common.galleryAdmin.statusChipLabel",
      "common.galleryAdmin.noticeBandLabel",
      "common.galleryAdmin.permissionLabel",
    ] as const;
    const aiHubKeys = [
      "aiHub.overview.createAgent",
      "aiHub.overview.open",
      "aiHub.overview.personalOnly",
      "aiHub.overview.statusListLabel",
      "aiHub.overview.agentsDescription",
      "aiHub.overview.modelsDescription",
      "aiHub.overview.externalDescription",
      "aiHub.overview.nudgeTitle",
      "aiHub.overview.nudgeDetail",
      "aiHub.overview.nudgeAction",
      "aiHub.hero.answeringTitle",
      "aiHub.hero.cohostedSubtitle",
      "aiHub.hero.openDm",
      "aiHub.hero.viewAgent",
      "aiHub.hero.modelSelectLabel",
      "aiHub.hero.otherAgents",
      "aiHub.hero.noAgents",
    ] as const;

    for (const locale of locales) {
      const common = JSON.parse(
        readFileSync(join(REPO_ROOT, "packages/momo-core/src/i18n/catalogs", locale, "common.json"), "utf8")
      ) as Record<string, string>;
      for (const key of commonKeys) {
        expect(typeof common[key], `${locale} ${key}`).toBe("string");
        expect(common[key].trim().length, `${locale} ${key}`).toBeGreaterThan(0);
      }
      const aiHub = JSON.parse(
        readFileSync(join(REPO_ROOT, "packages/momo-core/src/i18n/catalogs", locale, "aiHub.json"), "utf8")
      ) as Record<string, string>;
      for (const key of aiHubKeys) {
        expect(typeof aiHub[key], `${locale} ${key}`).toBe("string");
        expect(aiHub[key].trim().length, `${locale} ${key}`).toBeGreaterThan(0);
      }
    }
  });
});
