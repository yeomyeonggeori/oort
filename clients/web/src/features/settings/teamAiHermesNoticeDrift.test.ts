import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TEAM_AI_NOTICE_VERSION } from "@momo/core/features/settings/teamAiRoles";

// =============================================================================
// 드리프트 가드: 설정 화면의 Hermes 고지와 서버 고지의 글자 (ADR-0201 증보 v4 P10, #5375 수리 1회차 · 검수 M6).
//
// 켤 때 서버는 「이 고지 판(`TEAM_AI_NOTICE_VERSION`)을 보였다」고 기록한다. 그 판의 글은 서버 `momo_agent::team_ai_roles::NOTICE_HERMES`
// 이고, 화면이 실제로 보이는 글은 사전 `teamAi.roles.noticeHermes`(ko-KR)다. 둘을 잇는 것이 없으면 한쪽만 고쳐도 시험이
// 초록이라, 기록이 가리키는 글과 화면 글이 조용히 갈라진다. 그래서 글자와 판을 함께 본다.
//
// 지금 두 글은 **끝 구절 하나만** 다르다: 서버 「운영자 설정이에요.」 ↔ 화면 「서버 운영자가 정해요.」. 화면 쪽 글자는 디자인
// 검사의 옛 용어 목록(`LEGACY_TERM_MAP`의 「운영자 설정」 → 「팀 AI 키」)이 막아 서버 글자를 그대로 쓸 수 없다(이 수리
// 회차에 실측: 사전을 서버 글자로 바꾸면 core `legacy_term` 1건으로 빨갛다). 그래서 이 시험은 그 차이를 **선언한 한 곳**으로
// 묶는다: 화면 글의 끝 구절을 서버 끝 구절로 바꾸면 서버 글과 글자까지 같아야 한다. 앞의 두 문장, 끝 구절, 어느 쪽이든
// 다른 글자가 바뀌면 빨갛다. 차이를 없애기로 정하면(서버 글을 바꾸거나 화면 예외를 두거나) 아래 두 상수를 같은 값으로 둔다.
//
// 서버 글은 매번 Rust 소스에서 읽는다(선례: `features/auth/passwordRuleDrift.test.ts` — 코어 시험은 `node:fs`를 쓸 수 없다).
// 닿는 범위: PR CI의 node 레인은 `clients/web/`·`packages/` 경로에서만 켜져, `server-rust/`만 바꾼 PR에서는 CI에서 돌지 않는다.
// 로컬 웹 시험·`scripts/verify_merge_tree.sh` 웹 스위트·웹/코어를 건드리는 PR에서 돈다.
// =============================================================================

/** 서버 고지의 끝 구절(ADR P10 글자 그대로). */
const SERVER_ENDING = "운영자 설정이에요.";
/** 화면 고지의 끝 구절(옛 용어 검사를 지나는 같은 뜻의 표기). */
const SCREEN_ENDING = "서버 운영자가 정해요.";

/**
 * `2026-12-28.v3`이 더한 문장(ADR-0240 D2, #8158). 그 판의 서버와 화면은 두 PR로 따로 합쳐진다: 하나만 있는 트리에서 허락하는 차이는
 * **이 한 문장과 바로 앞 판**뿐이고, 판이 같아지면 글자까지 같아야 한다.
 */
const ICONS = { sentence: "앱 아이콘은 내가 쓴 글 그대로 전해져요. ", since: "2026-12-28.v3", before: "2026-11-06.v2" };

const ROLES_SOURCE = readFileSync(
  new URL("../../../../../server-rust/crates/momo-agent/src/team_ai_roles.rs", import.meta.url),
  "utf8"
);
const CATALOGS = new URL("../../../../../packages/momo-core/src/i18n/catalogs/", import.meta.url);
const catalog = (locale: string) => JSON.parse(readFileSync(new URL(`${locale}/teamAi.json`, CATALOGS), "utf8")) as Record<string, string>;
const KO_TEAM_AI = catalog("ko-KR");

/** `const NOTICE_HERMES: &str = "…";`의 문자열 값(줄 이음 `\` + 줄바꿈 + 앞 공백을 Rust처럼 지운다). 못 읽으면 실패한다. */
function serverNoticeHermes(): string {
  const match = /^const NOTICE_HERMES: &str = "((?:[^"\\]|\\[\s\S])*)";/m.exec(ROLES_SOURCE);
  if (match === null) {
    throw new Error(
      "team_ai_roles.rs에서 `const NOTICE_HERMES: &str = \"…\";`를 찾지 못했다. 상수 이름이나 모양이 바뀌었다면 이 시험의 읽기도 같이 고친다."
    );
  }
  const raw = match[1] ?? "";
  const text = raw.replace(/\\\n[ \t]*/g, "");
  if (text.includes("\\")) throw new Error(`NOTICE_HERMES에 이 시험이 풀지 않는 이스케이프가 있다: ${text}`);
  return text;
}

describe("설정 화면의 Hermes 고지는 서버 고지(NOTICE_HERMES)와 선언한 끝 구절만 다르다", () => {
  it("화면 글의 끝 구절을 서버 끝 구절로 바꾸면 서버 글과 글자까지 같고, 판도 같다", () => {
    const server = serverNoticeHermes();
    const shown = KO_TEAM_AI["teamAi.roles.noticeHermes"] ?? "";
    expect(server.endsWith(SERVER_ENDING)).toBe(true);
    expect(shown.endsWith(SCREEN_ENDING)).toBe(true);
    const screen = `${shown.slice(0, shown.length - SCREEN_ENDING.length)}${SERVER_ENDING}`;
    const serverVersion = /^pub const NOTICE_VERSION: &str = "([^"]+)";/m.exec(ROLES_SOURCE)?.[1];
    if (serverVersion === TEAM_AI_NOTICE_VERSION) {
      expect(screen).toBe(server);
      return;
    }
    const [older, newer] = serverVersion === ICONS.before ? [server, screen] : [screen, server];
    expect([serverVersion, TEAM_AI_NOTICE_VERSION].sort()).toEqual([ICONS.before, ICONS.since]);
    expect(newer).not.toBe(older);
    expect(newer.replace(ICONS.sentence, "")).toBe(older);
  });
});

/**
 * 고지 기록은 언어를 적지 않는다: 어느 언어의 화면이든 「이 판을 보였다」가 남는다. 그래서 한국어에만 있는 문장은 다른 언어 화면의 기록을
 * 거짓으로 만든다(#8158). 옮긴 글이라 글자까지 견줄 수는 없고, `since` 판이 더한 문장이 언어마다 있는지를 본다. 고지를 옮기지 않은 언어는
 * 영어로 선다. 새로 옮기면 여기에 그 언어의 문장을 더한다.
 */
const ICONS_IN: Readonly<Record<string, string>> = {
  "ko-KR": "앱 아이콘은 내가 쓴 글 그대로 전해져요.",
  "en-US": "A request for an app icon is passed on exactly as it was written.",
};

describe("앱 아이콘 문장(2026-12-28.v3)은 판과 함께 있다", () => {
  it("고지를 옮긴 언어는 모두 이 표에 있다", () => {
    const translated = readdirSync(CATALOGS).filter((locale) => "teamAi.roles.noticeHermes" in catalog(locale));
    expect(translated.sort()).toEqual(Object.keys(ICONS_IN).sort());
  });

  // 화면이 아직 앞 판이면 문장도 아직 없다(서버 쪽 PR만 합쳐진 트리).
  it.each(Object.entries(ICONS_IN))("%s 고지는 그 판부터 그 문장을 말한다", (locale, sentence) => {
    expect(catalog(locale)["teamAi.roles.noticeHermes"]?.includes(sentence)).toBe(TEAM_AI_NOTICE_VERSION >= ICONS.since);
  });

  it("API 문서가 적은 고지 판은 서버가 받는 판(NOTICE_VERSIONS)과 차례까지 같다", () => {
    const list = (text: string | undefined) => [...(text ?? "").matchAll(/"([^"]+)"/g)].map((one) => one[1]);
    const server = list(/^pub const NOTICE_VERSIONS: \[&str; \d+\] = \[([^\]]*)\];/m.exec(ROLES_SOURCE)?.[1]);
    const openapi = readFileSync(new URL("../../../../../docs/api/openapi.yaml", import.meta.url), "utf8");
    const documented = [...openapi.matchAll(/\n( +)noticeVersion:\n\1 +type: string\n(?:\1 +.*\n)*?\1 +enum: \[([^\]]*)\]/g)].map((one) => list(one[2]));
    expect(server.length).toBeGreaterThan(1);
    expect(documented).toEqual([server]);
  });
});
