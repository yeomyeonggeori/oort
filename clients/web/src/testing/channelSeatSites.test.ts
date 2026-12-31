import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// =============================================================================
// 채널에 멤버를 넣는 자리를 온 앱(웹 · 맥 · 폰 · 공용 코어)에서 훑는다 (#8092).
//
// 관리자가 팀의 바깥 에이전트를 앉히는 것은 그 채널의 허락이기도 하다(ADR-0162 증보 20). 그래서 누르기 전에 무엇을 읽게 되는지가 서야
// 한다. 넣는 요청은 코어의 `seatChannelMember` 하나를 지나고, 그것은 두 앱의 `useChannelSeats.ts`만 부르며, 거기서 앉히는 화면은 그
// 한 줄도 함께 그린다. 빨강이면 새 화면에서 `useChannelSeats`(고른 채널 하나에 여러 멤버)나 `useSeating`(그 밖)을 쓰면 된다.
// =============================================================================

const APP = fileURLToPath(new URL("../../../../", import.meta.url));
const ROOTS = ["clients/web/src", "clients/mobile/src", "packages/momo-core/src"];

const REQUESTS = new Set(["addChannelMember", "seatChannelMember"]);
const SEATS = new Set(["add", "seat"]);
const SAYS = new Set(["line", "reads"]);
const HOOKS = /\/useChannelSeats$/;

interface Found {
  /** 멤버 넣기 요청을 부르거나 그 주소를 짓는다. 이름으로 부르는 것은 별명 · 이름 공간 · 대괄호까지 센다. */
  requests: string[];
  /** `useChannelSeats.ts`를 받아 앉힌다. */
  seats: boolean;
  /** 거기서 나온 한 줄을 쓴다. */
  says: boolean;
}

function look(path: string, code: string): Found {
  const found: Found = { requests: [], seats: false, says: false };
  if (!/ChannelMember|members|useChannelSeats/.test(code)) return found;
  const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const requests = new Set<string>();
  let hooked = false;
  const words = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && HOOKS.test(node.moduleSpecifier.text)) hooked = true;
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && REQUESTS.has(node.text)) requests.add(node.text);
    if (ts.isPropertyAccessExpression(node)) words.add(node.name.text);
    if (ts.isBindingElement(node)) words.add((node.propertyName ?? node.name).getText(file));
    const text = ts.isStringLiteralLike(node)
      ? node.text
      : ts.isTemplateExpression(node)
        ? node.head.text + node.templateSpans.map((span) => `{}${span.literal.text}`).join("")
        : "";
    // `…/members/me`와 `…/members/{id}`는 스스로 들어가기 · 나가기 · 빼기다. `screens/…`는 지도(ADR-0230)가 화면을 부르는 이름이라 요청이 아니다.
    if (/\/members(\?.*)?$/.test(text) && !text.startsWith("screens/")) requests.add("POST …/members");
    ts.forEachChild(node, visit);
  };
  visit(file);
  found.requests = [...requests].sort();
  found.seats = hooked && [...SEATS].some((word) => words.has(word));
  found.says = [...SAYS].some((word) => words.has(word));
  return found;
}

function files(rel: string): string[] {
  return readdirSync(join(APP, rel), { withFileTypes: true }).flatMap((entry) => {
    const path = `${rel}/${entry.name}`;
    if (entry.isDirectory()) return ["__tests__", "testing", "generated"].includes(entry.name) ? [] : files(path);
    return /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec|d)\.[cm]?[jt]sx?$/.test(path) ? [path] : [];
  });
}

const app = ROOTS.flatMap(files).map((path) => ({ path, ...look(path, readFileSync(join(APP, path), "utf8")) }));

describe("채널에 멤버를 넣는 자리", () => {
  it("넣는 요청은 코어의 함수 하나를 지나고, 그것은 두 앱의 useChannelSeats.ts만 부른다", () => {
    expect(app.filter((row) => row.requests.length > 0).map((row) => `${row.path}: ${row.requests.join(", ")}`).sort()).toEqual([
      "clients/mobile/src/features/hostedAgents/useChannelSeats.ts: seatChannelMember",
      "clients/web/src/features/hostedAgents/useChannelSeats.ts: seatChannelMember",
      "packages/momo-core/src/features/hostedAgents/channelSeat.ts: POST …/members, addChannelMember, seatChannelMember",
      // 프로젝트의 멤버다. 채널에 앉히지 않고 아무 권한도 열지 않는다(ADR-0236 D4).
      "packages/momo-core/src/features/projects/api.ts: POST …/members",
      "packages/momo-core/src/lib/api.ts: POST …/members, addChannelMember",
    ]);
  });

  it("앉히는 화면은 무엇을 읽게 되는지 한 줄도 함께 쓴다", () => {
    const seating = app.filter((row) => row.seats);
    expect(seating.map((row) => row.path)).toEqual(
      expect.arrayContaining([
        "clients/web/src/features/agentHub/AgentChannelsSection.tsx",
        "clients/web/src/features/channels/AddChannelMemberDialog.tsx",
        "clients/web/src/features/hostedAgents/OutsideSeatRow.tsx",
        "clients/mobile/src/shell/ChannelMemberAddSheet.tsx",
        "clients/mobile/src/shell/ChannelAgentInviteTab.tsx",
      ])
    );
    expect(seating.filter((row) => !row.says).map((row) => row.path)).toEqual([]);
  });
});

describe("이 훑기가 잡는 것", () => {
  const requests = (code: string) => look("screen.tsx", code).requests;

  it("별명 · 이름 공간 · 대괄호 · 다시 내보내기로 불러도 잡는다", () => {
    expect(requests('import { addChannelMember as put } from "@momo/core/lib/api"; put(ws, ch, id);')).toEqual(["addChannelMember"]);
    expect(requests("api.addChannelMember(ws, ch, id);")).toEqual(["addChannelMember"]);
    expect(requests('api["seatChannelMember"](ws, ch, id, member);')).toEqual(["seatChannelMember"]);
    expect(requests('export { addChannelMember } from "@momo/core/lib/api";')).toEqual(["addChannelMember"]);
  });

  it("주소를 직접 지어도 잡고, 주석과 다른 주소는 두고 간다", () => {
    expect(requests("request(`/v1/workspaces/${ws}/channels/${ch}/members`, { method: 'POST' });")).toEqual(["POST …/members"]);
    expect(requests('request(channelPath + "/members", { method: "POST" });')).toEqual(["POST …/members"]);
    expect(requests("// addChannelMember(ws, ch, id) → POST /channels/{ch}/members")).toEqual([]);
    expect(requests("request(`/channels/${ch}/members/me`); request(`/channels/${ch}/members/${id}`); go('/settings?section=members');")).toEqual([]);
  });

  it("앉히기만 하고 한 줄을 쓰지 않는 화면을 가른다", () => {
    const hook = 'import { useSeating } from "@/features/hostedAgents/useChannelSeats";';
    expect(look("a.tsx", `${hook} const { seat } = useSeating(true); seat(ch, id, member);`)).toMatchObject({ seats: true, says: false });
    expect(look("b.tsx", `${hook} const { seat, reads } = useSeating(true); seat(ch, id, member); reads(member, name);`)).toMatchObject({ seats: true, says: true });
    expect(look("c.tsx", 'import type { ChannelSeats } from "./useChannelSeats"; seats.add(id);')).toMatchObject({ seats: true, says: false });
  });
});
