import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog } from "@momo/core/i18n";
import {
  DEFAULT_SETTINGS_SECTION,
  LEGACY_SECTION_ALIAS,
  SCOPE_LABEL_KEYS,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  isReachableSettingsSection,
  reachableSettingsSections,
  resolveSettingsSection,
  settingsGroupLabel,
  settingsScopeLabel,
  settingsSectionLabel,
} from "./settingsNav";

const WEB_SRC = join(dirname(fileURLToPath(import.meta.url)), "../..");
const koreanCatalog = await loadMessageCatalog("ko-KR");

const idsIn = (group: (typeof SETTINGS_SECTIONS)[number]["group"]) =>
  SETTINGS_SECTIONS.filter((item) => item.group === group).map((item) => item.id);

describe("settingsNav (#3578 S1 · #4141 · #4663 · #4937 · ADR-0241: 18행, 세 그룹)", () => {
  it("개인 / 워크스페이스 / 앱·연결 세 그룹에 18행이다", () => {
    expect(DEFAULT_SETTINGS_SECTION).toBe("profile");
    expect(SETTINGS_GROUPS).toEqual(["personal", "workspace", "app"]);
    expect(SETTINGS_SECTIONS).toHaveLength(18);
    expect(idsIn("personal")).toEqual(["profile", "appearance", "notifications", "shortcuts", "devices", "security", "aiConsent", "myReports", "blockedPeople"]);
    expect(idsIn("workspace")).toEqual(["workspace", "members", "memory", "usage", "code"]);
    expect(idsIn("app")).toEqual(["updates", "releaseNotes", "devTools", "aiHub"]);
    // 업데이트 소식은 사전 키로 읽는다(`labelKey`): 한국어·영어 문구 서비스가 자기 말로 답한다(#4937).
    const korean = createMessageService({ messageLocale: "ko-KR", catalog: koreanCatalog });
    const english = createMessageService({ messageLocale: "en-US" });
    expect(SETTINGS_GROUPS.map((group) => settingsGroupLabel(group, korean))).toEqual([
      "개인",
      "워크스페이스",
      "앱·연결",
    ]);
    expect(SETTINGS_SECTIONS.map((item) => settingsSectionLabel(item, korean))).toEqual([
      "프로필",
      "모양",
      "알림",
      "단축키",
      "기기",
      "보안",
      "AI와 내 글",
      "내가 한 신고",
      "차단한 사람",
      "워크스페이스",
      "멤버와 초대",
      "기억 열기",
      "사용량",
      "실행 호스트",
      "업데이트",
      "업데이트 소식",
      "명령줄·AI 도구",
      "AI",
    ]);
    expect(settingsSectionLabel(SETTINGS_SECTIONS.find((item) => item.id === "shortcuts")!, english)).toBe("Shortcuts");
    expect(settingsSectionLabel(SETTINGS_SECTIONS.find((item) => item.id === "releaseNotes")!, english)).toBe("What's new");
    expect(settingsSectionLabel(SETTINGS_SECTIONS.find((item) => item.id === "memory")!, english)).toBe("Open Memory");
  });

  it("명령줄·AI 도구 행은 설정 안의 페이지이고 어느 빌드에서나 도착한다 (#4663)", () => {
    const row = SETTINGS_SECTIONS.find((item) => item.id === "devTools");
    expect(row).toMatchObject({ labelKey: "settings.navD.sectionDevTools", group: "app", scope: "account" });
    // 링크 행(AI 허브로 나가는 문)이 아니고, 데스크톱 전용도 서버 표면 의존도 아니다.
    expect(row?.link).toBeUndefined();
    expect(row?.desktopOnly).toBeUndefined();
    expect(row?.surface).toBeUndefined();
    // 그룹의 끝은 계속 바깥으로 나가는 문이다.
    expect(idsIn("app").at(-1)).toBe("aiHub");
    expect(resolveSettingsSection("devTools")).toEqual({ kind: "section", id: "devTools", alias: null });
    expect(isReachableSettingsSection("devTools")).toBe(true);
    expect(reachableSettingsSections().map((item) => item.id)).toContain("devTools");
  });

  it("모든 행은 범위 칩을 갖고, 링크 행(기억 열기 · AI 허브)만 칩이 없다", () => {
    for (const item of SETTINGS_SECTIONS) {
      if (item.link) {
        expect(item.scope, item.id).toBeUndefined();
      } else {
        expect(item.scope, item.id).toBeDefined();
        expect(SCOPE_LABEL_KEYS[item.scope!], item.id).toBeTruthy();
      }
    }
    expect(SETTINGS_SECTIONS.filter((item) => item.link).map((item) => item.id)).toEqual(["memory", "aiHub"]);
  });

  it("「내가 한 신고」는 신고를 받는 서버에서만 선다. 묻지 않고 부른 쪽에는 없다 (ADR-0241 D11)", () => {
    const ids = (canReport?: boolean) => reachableSettingsSections(undefined, canReport).map((item) => item.id);
    expect(ids()).not.toContain("myReports");
    expect(ids(false)).not.toContain("myReports");
    expect(ids(true)).toContain("myReports");
    expect(isReachableSettingsSection("myReports")).toBe(false);
  });

  it("「차단한 사람」은 차단이 있는 서버에서만 서고, 신고가 있는지와는 상관없다 (ADR-0241 D6)", () => {
    const ids = (canReport: boolean, canBlock?: boolean) => reachableSettingsSections(undefined, canReport, false, canBlock).map((item) => item.id);
    expect(ids(true)).not.toContain("blockedPeople");
    expect(ids(true, false)).not.toContain("blockedPeople");
    expect(ids(false, true)).toContain("blockedPeople");
    expect(ids(false, true)).not.toContain("myReports");
  });

  it("눈에서 뺀 범위는 프로필 · AI와 내 글 · 내가 한 신고 · 차단한 사람 · 업데이트 소식뿐이고, 그 값(범위)은 그대로 있다(#4109 · #4937)", () => {
    expect(SETTINGS_SECTIONS.filter((item) => item.scopeVisible === false).map((item) => item.id)).toEqual([
      "profile",
      "aiConsent",
      "myReports",
      "blockedPeople",
      "releaseNotes",
    ]);
    expect(SETTINGS_SECTIONS.find((item) => item.id === "releaseNotes")?.scope).toBe("device");
    expect(SETTINGS_SECTIONS.find((item) => item.id === "profile")?.scope).toBe("workspace-member");
  });

  it("범위 문장에 em-dash가 없다", () => {
    const korean = createMessageService({ messageLocale: "ko-KR", catalog: koreanCatalog });
    for (const scope of Object.keys(SCOPE_LABEL_KEYS) as Array<keyof typeof SCOPE_LABEL_KEYS>) {
      expect(settingsScopeLabel(scope, korean)).not.toMatch(/[—–]/);
    }
  });

  it("합친 옛 구획은 별칭으로 새 페이지에 닿는다", () => {
    expect(LEGACY_SECTION_ALIAS).toEqual({
      account: "profile",
      "link-previews": "appearance",
      terminal: "shortcuts",
      vault: "security",
    });
    expect(resolveSettingsSection("account")).toEqual({ kind: "section", id: "profile", alias: "account" });
    expect(resolveSettingsSection("link-previews")).toEqual({ kind: "section", id: "appearance", alias: "link-previews" });
    expect(resolveSettingsSection("terminal")).toEqual({ kind: "section", id: "shortcuts", alias: "terminal" });
    expect(resolveSettingsSection("devices")).toEqual({ kind: "section", id: "devices", alias: null });
  });

  it("AI 허브로 옮겨 간 옛 구획은 허브 경로로 푼다", () => {
    expect(resolveSettingsSection("agents")).toEqual({ kind: "ai-hub", path: "/ai/external/agents" });
    expect(resolveSettingsSection("plugins")).toEqual({ kind: "ai-hub", path: "/ai/external/apps" });
    expect(resolveSettingsSection("webhooks")).toEqual({ kind: "ai-hub", path: "/ai/external/incoming" });
    expect(resolveSettingsSection("events")).toEqual({ kind: "ai-hub", path: "/ai/external/outgoing" });
    // 옛 「AI 연결」(`ai`)은 허브 AI 계정 구획으로 간다(#4141).
    expect(resolveSettingsSection("ai")).toEqual({ kind: "ai-hub", path: "/ai/accounts" });
    // 옛 「설정 › 기억」(`memory`)은 기억 화면 하위 화면(`/memory/settings`)으로 간다(#6679).
    expect(resolveSettingsSection("memory")).toEqual({ kind: "memory-settings", path: "/memory/settings" });
    expect(resolveSettingsSection("memory-settings")).toEqual({ kind: "memory-settings", path: "/memory/settings" });
    // 허브로 가는 링크 행은 가는 곳이지 `?section=` 값이 아니다.
    expect(resolveSettingsSection("aiHub")).toEqual({ kind: "unknown" });
  });

  it("모르는 이름·빈 값은 unknown이다", () => {
    expect(resolveSettingsSection("invites")).toEqual({ kind: "unknown" });
    expect(resolveSettingsSection("")).toEqual({ kind: "unknown" });
    expect(resolveSettingsSection(null)).toEqual({ kind: "unknown" });
  });

  it("도착 가능 판정은 별칭과 옮겨 간 이름을 참으로, 모르는 이름을 거짓으로 답한다", () => {
    for (const id of ["profile", "account", "link-previews", "terminal", "agents", "ai", "memory"]) {
      expect(isReachableSettingsSection(id), id).toBe(true);
    }
    expect(isReachableSettingsSection("invites")).toBe(false);
    // 브라우저(데스크톱 아님)에는 업데이트·코드 실행 호스트가 목차에 없다.
    const reachable = reachableSettingsSections().map((item) => item.id);
    expect(reachable).not.toContain("updates");
    expect(reachable).not.toContain("code");
    expect(isReachableSettingsSection("updates")).toBe(false);
    expect(isReachableSettingsSection("code")).toBe(false);
  });

  it("목차 별칭의 목적지는 모두 목차에 있는 id다", () => {
    for (const target of Object.values(LEGACY_SECTION_ALIAS)) {
      expect(SETTINGS_SECTIONS.some((item) => item.id === target)).toBe(true);
    }
  });

  it("lays the phone nav in one scrolling row instead of a capped column (#3064)", () => {
    const css = readFileSync(join(WEB_SRC, "design/tokens.css"), "utf8");
    // 폰에서 미는 줄은 목록 안쪽의 섹션 줄이다: 나가는 단추는 그 밖에 선다(#8057).
    const start = css.indexOf("@utility settings-nav-strip {");
    let depth = 0;
    let end = css.indexOf("{", start);
    for (; end < css.length; end += 1) {
      if (css[end] === "{") depth += 1;
      else if (css[end] === "}") {
        depth -= 1;
        if (depth === 0) {
          end += 1;
          break;
        }
      }
    }
    const utility = css.slice(start, end);
    const phone = utility.slice(utility.indexOf("@media (width < 600px)"));
    expect(phone).toContain("display: flex");
    expect(phone).toContain("overflow-x: auto");
    expect(phone).toContain("overflow-y: hidden");
    // The capped column is what stacked two scroll panes on a 390 phone.
    expect(utility).not.toContain("max-block-size");
    expect(css).not.toContain("--spacing-settings-nav");
  });

  it("넓은 창의 목록에는 세로선이 없다 (허공에 뜬 구분선 회귀)", () => {
    const css = readFileSync(join(WEB_SRC, "design/tokens.css"), "utf8");
    const start = css.indexOf("@utility settings-nav {");
    const wide = css.slice(start, css.indexOf("@media (width < 600px)", start));
    expect(wide).not.toMatch(/border-inline-end|border-right/);
    // 설정 면은 평면 `--pane`이 아니라 창 바닥(그라데이션) 위의 떠 있는 판이다.
    const surface = css.slice(css.indexOf("&[data-settings-surface]"), css.indexOf("/* 폰 (B6)."));
    expect(surface).not.toContain("background: var(--pane)");
  });

  it("AppShell swaps app chrome for the settings surface", () => {
    const shell = readFileSync(join(WEB_SRC, "app/AppShell.tsx"), "utf8");
    expect(shell).toContain('routePath === "/settings"');
    expect(shell).toContain("data-settings-surface");
    expect(shell).toContain("{!isSettingsSurface && (");
    expect(shell).toContain("<Sidebar");
  });
});
