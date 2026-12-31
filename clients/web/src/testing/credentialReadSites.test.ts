import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// =============================================================================
// ADR-0227 D4 · 마3-15 (#6176): 「토큰 · 주소를 읽는 자리 표」.
//
// 토큰이 실리는 요청은 `@momo/core/lib/requestBinding` 의 묶음(토큰 · 서버 · 고정 origin을 한 틱에 읽음)을
// 지나야 한다. 이 시험은 웹과 코어의 제품 소스에서 전역 토큰 · 서버 읽기(`getAccessToken()` · `getRefreshToken()` ·
// `getPersistedSession()` · `apiBase()`)를 부르는 자리를 AST로 세어, 아래 표와 정확히 같은지 본다.
// 표 밖의 새 읽기 · 늘어난 읽기 · 낡은 줄 모두 빨개진다. 줄을 더하려면 「왜 묶음을 지나지 않아도 되는지」를 적는다.
// =============================================================================

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = join(HERE, "..");
const CORE_SRC = join(HERE, "../../../../packages/momo-core/src");
const SKIP = /(?:^|\/)(?:testing|__tests__|generated)(?:\/|$)|\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.d\.ts$/;
const READERS = new Set(["getAccessToken", "getRefreshToken", "getPersistedSession", "apiBase"]);

type Counts = Partial<Record<"getAccessToken" | "getRefreshToken" | "getPersistedSession" | "apiBase", number>>;
interface Site {
  readonly counts: Counts;
  readonly why: string;
}

const NO_TOKEN = "토큰을 싣지 않는다(열쇠 · 화면 판정 · 인증 없는 요청)";
const SITES: Readonly<Record<string, Site>> = {
  "core:lib/requestBinding.ts": { counts: { getAccessToken: 1, apiBase: 1 }, why: "묶음 그 자체: 토큰 · 서버 · 고정을 한 틱에 읽는다" },
  "core:lib/api.ts": {
    counts: { apiBase: 6, getPersistedSession: 3, getRefreshToken: 11, getAccessToken: 6 },
    why: "요청 층 본체: 회전(같은 틱에 서버 · 고정을 함께 읽음) · 401 뒤 다시 보내기(같은 세션 확인 뒤, 잡아 둔 서버로) · 단발 요청 401 만료 판정(토큰을 보내지 않고 갱신 토큰 유무만 확인, #7876) · 로그인 · 로그아웃 캡처 · 복원(시작한 로그인과 지금이 같은지 보기만 하고 보내지 않음) · 쉬는 칸의 나가기(그 칸의 포트에서 읽고 그 칸의 묶음으로만 보냄, #7188)",
  },
  "core:lib/sessionStamp.ts": {
    counts: { getPersistedSession: 2, apiBase: 2 },
    why: "요청이 어느 세션 · 계정으로 나갔는지의 도장(#5816, ADR-0227 I-2). 토큰을 싣지 않는다",
  },
  "core:runtime/host.ts": { counts: { apiBase: 1 }, why: "호스트 포트의 정의" },
  "core:features/approvals/profileChange.ts": { counts: { getPersistedSession: 2 }, why: NO_TOKEN },
  "core:features/connection/restProbe.ts": { counts: { apiBase: 1 }, why: NO_TOKEN },
  "core:features/workspace/idleAccountCheck.ts": {
    counts: { getAccessToken: 1 },
    why: "쉬는 칸 확인(ADR-0227 D10, #6829): 지금 칸이 아닌 칸의 포트에서 토큰을 읽고, 같은 틱에 그 칸의 묶음(bindingOfAccount)으로 장부의 origin과 맞춘 뒤 GET 둘에만 싣는다",
  },
  "web:lib/session.ts": {
    counts: { apiBase: 4, getPersistedSession: 7, getAccessToken: 1, getRefreshToken: 5 },
    why: "세션 저장소 호스트: 칸마다의 저장소를 지금 칸으로 내보이고, 토큰이 속한 서버를 저장 · 복원 · 계정 더하기 때 읽는다. 복원한 신원과 칸 세대를 맞추고 삭제 대상 핸들을 비교한다. 호스트 정리와, 다른 탭의 로그아웃을 알리는 자리(#4253)는 세션 유무만 확인한다",
  },
  "web:lib/serverBase.ts": { counts: { getRefreshToken: 1, apiBase: 1 }, why: "서버 주소 호스트: 서버를 바꾸기 전에 지금 세션을 끝낸다" },
  "web:lib/realtime.ts": { counts: { apiBase: 1 }, why: "실시간 주소의 루프백 다듬기. 토큰은 코어의 요청 문을 지난다" },
  "web:features/appRuns/appRuns.ts": { counts: { getPersistedSession: 2 }, why: NO_TOKEN },
  "web:features/expressions/transport.ts": { counts: { getAccessToken: 1, getRefreshToken: 1 }, why: "묶음을 쓰고, 401 뒤에는 같은 세션의 새 토큰을 잡아 둔 서버로만 보낸다" },
  "web:features/inbox/useMailbox.ts": { counts: { apiBase: 1 }, why: NO_TOKEN },
  "web:features/onboarding/durableSlot.ts": { counts: { getPersistedSession: 1 }, why: NO_TOKEN },
  "web:features/routing/capability.ts": { counts: { apiBase: 1 }, why: NO_TOKEN },
  "web:features/scheduled/useScheduled.ts": { counts: { apiBase: 2 }, why: NO_TOKEN },
  "web:features/workbench/local/runningPanes.ts": {
    counts: { getAccessToken: 1, getPersistedSession: 1 },
    why: "로컬 터미널의 로그인 여부와 현재 멤버 대조에만 쓴다. 앱에 토큰을 넘기지 않고 기기 조회는 코어 요청 문을 지난다",
  },
  "web:features/timeline/useMentionRenotify.ts": { counts: { apiBase: 1 }, why: NO_TOKEN },
};

function scan(root: string, tag: string, rel = "", out: Record<string, Counts> = {}): Record<string, Counts> {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      scan(root, tag, path, out);
      continue;
    }
    if (!/\.tsx?$/.test(entry.name) || SKIP.test(path)) continue;
    const source = ts.createSourceFile(path, readFileSync(join(root, path), "utf8"), ts.ScriptTarget.Latest, true);
    const counts: Counts = {};
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
        if (name && READERS.has(name)) {
          const key = name as keyof Counts;
          counts[key] = (counts[key] ?? 0) + 1;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (Object.keys(counts).length > 0) out[`${tag}:${path}`] = counts;
  }
  return out;
}

describe("토큰 · 주소를 읽는 자리 표 (ADR-0227 D4)", () => {
  it("전역 읽기가 표의 자리 · 횟수와 정확히 같다", () => {
    const found = { ...scan(CORE_SRC, "core"), ...scan(WEB_SRC, "web") };
    const expected = Object.fromEntries(Object.entries(SITES).map(([file, site]) => [file, site.counts]));
    expect(found).toEqual(expected);
  });
});
