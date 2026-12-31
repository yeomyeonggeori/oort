import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// =============================================================================
// ADR-0227 D5 · 마3-14 (#6176): 저장소 접근 분류표 — 「계정 것 / 기기 것」.
//
//   account  그 워크스페이스에서 그 사람이 남긴 것. 칸으로 가르고, 칸을 지울 때 0이 된다.
//   device   이 기기의 모양과 손버릇. 계정을 지워도 남는다.
//   session  계정 묶음 자체(칸마다의 세션 기록 · 장부 · 돌리기 잠금).
//
// 웹과 코어의 제품 소스에서 브라우저 저장소(`localStorage` · `sessionStorage` · `indexedDB` · `caches`)에 닿는 파일을
// AST로 모아 아래 표와 정확히 같은지 본다. 표에 없는 새 접근 · 낡은 줄은 빨개진다 — 새 저장소는 갈래를 정하고 들어온다.
// 분류는 1차(파일 · 열쇠 이름과 머리말로 정함)이고, 계정 것을 칸으로 가르는 일은 다음 걸음이다(인계 참조).
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = join(HERE, "..");
const CORE_SRC = join(HERE, "../../../../packages/momo-core/src");
const SKIP = /(?:^|\/)(?:testing|__tests__|generated)(?:\/|$)|\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.d\.ts$/;
const STORAGE = new Set(["localStorage", "sessionStorage", "indexedDB", "caches"]);

type Kind = "account" | "device" | "session";
/**
 * How an account row is emptied when its account is erased (ADR-0227 D5 · I-5) — the row's evidence:
 *   subscribes   the file listens to `subscribeAccountErased` itself;
 *   accountData  `app/accountData.ts` (which listens) calls into it for the erased account.
 * Absent on an account row: not yet emptied per account (the hand-over's list of what is left).
 */
type Erased = "subscribes" | "accountData";
const TABLE: Readonly<Record<string, { kind: Kind; what: string; erased?: Erased }>> = {
  "web:lib/session.ts": { kind: "session", what: "칸마다의 세션 기록 · 탭의 지금 칸 · 장부(ADR-0227 D2)" },
  "web:lib/rotationLock.ts": { kind: "session", what: "칸마다의 돌리기 임대 열쇠(첫 칸은 앞 판 이름)" },
  "web:features/aiConsent/ConsentProvider.tsx": { kind: "device", what: "옛 서버에서만 쓰는 이 기기의 허락(서버 · 공간 · 사람별)" },
  "web:lib/serverBase.ts": { kind: "device", what: "이 기기가 고른 서버 주소" },
  "web:features/auth/claimHandoff.ts": { kind: "device", what: "소유자 비밀번호 받기 동안의 탭 임시 값" },
  "web:features/auth/heldInvite.ts": { kind: "device", what: "이 탭이 30분 들고 있는 초대 — 참여 · 로그인 · 로그아웃 · 닫기 때 지움(ADR-0243 D9)" },
  "web:features/auth/recentServers.ts": { kind: "device", what: "로그인 화면이 기억하는 서버 주소" },
  "web:features/auth/rememberedLogin.ts": { kind: "device", what: "로그인 화면이 기억하는 서버 · 이메일" },
  "web:app/shortcutBindings.ts": { kind: "device", what: "단축키 손버릇" },
  "web:app/sidebarCollapseStore.ts": { kind: "device", what: "창의 목록 칸 접힘(창 자리)" },
  "web:design/theme.ts": { kind: "device", what: "테마" },
  "web:design/themeCache.ts": { kind: "device", what: "테마 캐시" },
  "web:design/userThemes.ts": { kind: "device", what: "내 테마 목록 — 이 기기에만 저장(ADR-0174 D3)" },
  "web:design/tabLock.ts": { kind: "device", what: "내 테마 쓰기의 탭 사이 잠금" },
  "web:design/buttonShape.ts": { kind: "device", what: "단추 모양 — 이 기기에만 저장, 테마와 따로(ADR-0186 증보 v10 C10-16)" },
  "web:design/wallpaper/crashGuard.ts": { kind: "device", what: "움직이는 배경 그리기 시작 표시(빠져나갈 길, ADR-0174 증보 둘째 M2)" },
  "web:design/wallpaper/idb.ts": { kind: "device", what: "배경 사진 — ADR-0227 D5는 기기 것, 지금 코드는 로그아웃 때 지움(ADR-0189 증보 3 D4)" },
  "web:features/common/connectionDiag.ts": { kind: "device", what: "연결 진단 기록" },
  "web:features/emoji/frequencyStore.ts": { kind: "device", what: "이모지 손버릇" },
  "web:features/emoji/skinToneStore.ts": { kind: "device", what: "이모지 살색" },
  "web:features/huddles/micDeviceStore.ts": { kind: "device", what: "마이크 장치" },
  "web:features/notifications/closeNotice.ts": { kind: "device", what: "창 닫기 안내를 본 표시" },
  "web:features/pwa/store.ts": { kind: "device", what: "설치 안내" },
  "web:features/pwa/sw.js": { kind: "device", what: "서비스 워커 정적 캐시(데이터 요청은 건드리지 않음)" },
  "web:features/releaseNotes/seenStore.ts": { kind: "device", what: "본 업데이트 소식" },
  "web:features/welcome/onboardingFlowStore.ts": { kind: "device", what: "이 기기에서 온보딩을 본 표시(#6725) — 멈춘 장은 영속 슬롯(계정 것)" },
  "web:features/timeline/LongPressHint.tsx": { kind: "device", what: "길게 누르기 손버릇" },
  "web:features/timeline/linkPreviewPreference.ts": { kind: "device", what: "링크 미리 보기 접힘(모양)" },
  "web:features/timeline/sendLine.ts": { kind: "device", what: "보내기 줄의 탭 주인 id — 탭마다의 임의 값(새로 고쳐도 같은 탭), 계정 정보 아님(#6804)" },
  "web:features/workItems/useActivityViewPref.ts": { kind: "device", what: "업무 목록 눈 단추(활동 보기) 켬/끔" },
  "web:features/workTab/jobs/useWorkJobs.ts": { kind: "device", what: "업무 탭 보기 방식" },
  "web:features/workbench/local/LocalTerminalHarness.tsx": { kind: "device", what: "이 Mac의 터미널 배치" },
  "web:features/workbench/local/SessionList.tsx": { kind: "device", what: "이 Mac의 터미널 목록 열림" },
  "web:features/workbench/local/dockPlace.ts": { kind: "device", what: "터미널의 자리 · 크기 · 보이는 탭" },
  "web:features/workbench/local/localSessions.ts": { kind: "device", what: "이 Mac의 터미널 세션" },
  "web:features/workbench/local/runningPanes.ts": { kind: "device", what: "이 Mac의 터미널 자리별 목록 숨김 설정" },
  "web:features/workbench/local/startLocation.ts": { kind: "device", what: "터미널 시작 폴더" },
  "web:features/workbench/local/terminalTheme.ts": { kind: "device", what: "터미널 모양" },
  "web:features/workbench/useWorkbenchLayout.ts": { kind: "device", what: "작업대 배치(창 자리)" },
  "web:i18n/boot.ts": { kind: "device", what: "언어" },
  "web:i18n/localeStore.ts": { kind: "device", what: "언어" },
  "web:app/commandUsageStore.ts": { kind: "account", what: "최근 명령(검색 기록과 같은 갈래)", erased: "accountData" },
  "web:features/appRuns/appRuns.ts": { kind: "account", what: "앱이 꺼진 횟수 — 서버마다의 무작위 열쇠와 알림에 답한 멤버(#8174)", erased: "accountData" },
  "web:features/chat/AgentDm.tsx": { kind: "account", what: "이 기기에서 에이전트 옆 자리를 접었는지", erased: "subscribes" },
  "web:features/chat/draftStore.ts": { kind: "account", what: "쓰다 만 글 · 보내지 못한 글", erased: "accountData" },
  "web:features/chat/headerReserveStore.ts": { kind: "account", what: "대화 머리 예약 힌트(첫 방 종류 · 허들 유무) — 칸 · 워크스페이스 열쇠", erased: "accountData" },
  "web:features/downloads/downloadsStore.ts": { kind: "account", what: "받은 파일 기록", erased: "accountData" },
  "web:features/expressions/ExpressionStore.ts": { kind: "account", what: "표현 사용 · 즐겨찾기", erased: "accountData" },
  "web:features/expressions/disk/generation.ts": { kind: "account", what: "표현 그림의 기기 캐시 세대", erased: "accountData" },
  "web:features/expressions/disk/idb.browser.entry.ts": { kind: "account", what: "표현 그림의 기기 캐시(브라우저 시험 번들 입구)" },
  "web:features/expressions/disk/idb.ts": { kind: "account", what: "표현 그림의 기기 캐시", erased: "accountData" },
  "web:features/expressions/suggestSetting.ts": { kind: "account", what: "표현 제안 켬/끔 — 칸 · 워크스페이스:멤버 열쇠", erased: "accountData" },
  "web:features/moderation/hiddenStore.ts": { kind: "account", what: "신고한 글의 번호(ADR-0241 D5) — 칸 열쇠, 값에 워크스페이스:멤버", erased: "accountData" },
  "web:features/hostedAgents/firstMentionStore.ts": { kind: "account", what: "첫 멘션 안내 기록", erased: "accountData" },
  "web:features/onboarding/durableSlot.ts": { kind: "account", what: "온보딩 대기 표지 — 칸 · 워크스페이스:멤버 열쇠", erased: "accountData" },
  "web:features/settings/aiDefaultsStore.ts": { kind: "account", what: "AI 기본값의 개인 행 선택", erased: "subscribes" },
  "web:app/accountData.ts": { kind: "account", what: "계정을 지울 때 그 칸의 AI 기본값 기록을 지움(쓰지 않음)", erased: "subscribes" },
  "web:features/settings/aiMyAccountsModel.ts": { kind: "account", what: "숨긴 기본 AI 계정", erased: "accountData" },
  "web:features/settings/cohostedPrompt.ts": { kind: "account", what: "함께 호스팅 안내 — 칸 · 멤버 열쇠", erased: "accountData" },
  "web:features/settings/deviceLinkLive.ts": { kind: "account", what: "기기 연결 진행 표지(탭)", erased: "accountData" },
  "web:features/sidebar/sidebarDmClosure.ts": { kind: "account", what: "닫은 DM", erased: "accountData" },
  "web:features/sidebar/sidebarSectionPreference.ts": { kind: "account", what: "사이드바 묶음 접힘(ADR-0227 D5 표의 「사이드바 접힘」)", erased: "accountData" },
  "web:features/sidebar/dmClosureCache.ts": { kind: "account", what: "DM 보임 캐시", erased: "accountData" },
  "web:features/projects/projectMemory.ts": { kind: "account", what: "업무 화면 — 프로젝트를 본 공간, 프로젝트마다의 묶기 · 거르기", erased: "accountData" },
  "web:features/quickAsk/askAgentStore.ts": { kind: "account", what: "바로 시키기의 상대 — 칸 · 워크스페이스:멤버 열쇠", erased: "accountData" },
  "web:features/reminders/watermark.ts": { kind: "account", what: "알림 확인 기준점", erased: "accountData" },
  "web:features/notifications/preference.ts": { kind: "account", what: "알림을 껐다는 표시(ADR-0227 D5 표)", erased: "accountData" },
  "web:features/welcome/firstAgentStore.ts": { kind: "account", what: "첫 에이전트 대기 표지", erased: "accountData" },
  "web:features/welcome/phoneLinkCardStore.ts": { kind: "account", what: "폰 연결 카드 — 칸 · 워크스페이스 열쇠", erased: "accountData" },
  "web:features/welcome/startCardsStore.ts": { kind: "account", what: "첫 대화 시작 카드 — 칸 · 워크스페이스 열쇠", erased: "accountData" },
  "web:features/welcome/welcomeKickoff.ts": { kind: "account", what: "환영 시작을 본 표시", erased: "accountData" },
  "web:features/workbench/agent/agentPanes.ts": { kind: "account", what: "작업대 칸 ↔ 에이전트 세션 묶음", erased: "accountData" },
  "web:features/workbench/local/share/repoChannelStore.ts": { kind: "account", what: "저장소 ↔ 채널 공유 — 세대 · 워크스페이스 열쇠", erased: "accountData" },
};

function touchesStorage(source: ts.SourceFile): boolean {
  let hit = false;
  const visit = (node: ts.Node): void => {
    if (hit) return;
    if (ts.isIdentifier(node) && STORAGE.has(node.text)) {
      const parent = node.parent;
      // `x.localStorage` counts only as `window.` / `globalThis.` / `self.`; any other object's field is not the browser's store.
      const field = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const global = field && ts.isIdentifier(parent.expression) && ["window", "globalThis", "self"].includes(parent.expression.text);
      if (!field || global) hit = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hit;
}

function scan(root: string, tag: string, rel = "", out: string[] = []): string[] {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      scan(root, tag, path, out);
      continue;
    }
    if (!/\.(?:tsx?|js)$/.test(entry.name) || SKIP.test(path)) continue;
    const source = ts.createSourceFile(path, readFileSync(join(root, path), "utf8"), ts.ScriptTarget.Latest, true);
    if (touchesStorage(source)) out.push(`${tag}:${path}`);
  }
  return out;
}

/** Web files that call `subscribeAccountErased(…)`, and the web modules `app/accountData.ts` imports. */
function erasers(): { subscribes: Set<string>; accountData: Set<string> } {
  const subscribes = new Set<string>();
  const accountData = new Set<string>();
  const walk = (rel = ""): void => {
    for (const entry of readdirSync(join(WEB_SRC, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!/\.tsx?$/.test(entry.name) || SKIP.test(path)) continue;
      const source = ts.createSourceFile(path, readFileSync(join(WEB_SRC, path), "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "subscribeAccountErased") {
          subscribes.add(`web:${path}`);
        }
        if (path === "app/accountData.ts" && ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const spec = node.moduleSpecifier.text;
          if (spec.startsWith("@/")) accountData.add(`web:${spec.slice(2)}.ts`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  };
  walk();
  return { subscribes, accountData };
}

describe("저장소 접근 분류표 (ADR-0227 D5)", () => {
  it("저장소에 닿는 파일이 표의 줄과 정확히 같다", () => {
    const found = [...scan(CORE_SRC, "core"), ...scan(WEB_SRC, "web")].sort();
    expect(found).toEqual(Object.keys(TABLE).sort());
  });

  // 분류가 실제 지우기와 이어진다: 계정을 지울 때 비워지는 저장소는 모두 「계정 것」이고, 줄의 근거(erased)는 코드가 하는 그대로다.
  it("계정을 지울 때 비워지는 저장소 줄은 모두 계정 것이고, 줄마다 적은 근거가 코드와 같다", () => {
    const { subscribes, accountData } = erasers();
    const emptied = Object.keys(TABLE).filter((file) => subscribes.has(file) || accountData.has(file));
    expect(emptied.filter((file) => TABLE[file]!.kind === "device")).toEqual([]);
    const claimed = Object.entries(TABLE).filter(([, row]) => row.erased !== undefined);
    expect(claimed.filter(([file, row]) => !(row.erased === "subscribes" ? subscribes : accountData).has(file))).toEqual([]);
    // Every account row the erasers reach says how; a row they reach that says nothing is a stale table.
    expect(emptied.filter((file) => TABLE[file]!.kind === "account" && TABLE[file]!.erased === undefined)).toEqual([]);
  });

  // 마3b (#6368): 브라우저 시험 번들 입구 하나를 뺀 모든 계정 저장소가 칸별 폐기 경로에 연결돼 있어야 한다.
  it("시험 번들 입구를 뺀 모든 계정 저장소 줄은 폐기 근거(erased)를 갖는다", () => {
    const TEST_ENTRY = new Set(["web:features/expressions/disk/idb.browser.entry.ts"]);
    const missing = Object.entries(TABLE)
      .filter(([file, row]) => row.kind === "account" && !TEST_ENTRY.has(file) && row.erased === undefined)
      .map(([file]) => file);
    expect(missing).toEqual([]);
  });
});
