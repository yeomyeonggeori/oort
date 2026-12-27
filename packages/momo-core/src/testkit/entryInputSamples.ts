import type { EntryDecision } from "../features/auth/entryInput";

// =============================================================================
// 한 칸 판별 공용 표본 표 (#2808 웹 · #6728 폰).
//
// 코어·웹·폰 시험이 모두 이 한 표를 읽어 `classifyEntry`를 잰다.
// =============================================================================

export const ENTRY_SAMPLE_CODE = "Ab3-_xYz0123456789abcdefghij01"; // 30자 base64url
export const ENTRY_SAMPLE_TOKEN = "A".repeat(20) + "b-_" + "9".repeat(20); // 43자

export type EntryClassifySample = [
  label: string,
  input: string,
  expected: EntryDecision["kind"],
  extra?: Record<string, string>,
];

export const ENTRY_CLASSIFY_SAMPLES: readonly EntryClassifySample[] = [
  // --- 초대 링크
  ["초대 주소 (/join?code=)", `https://team.example.com/join?code=${ENTRY_SAMPLE_CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["초대 글 두 줄 통째로", `아침상자에 초대해요\nhttps://team.example.com/join?code=${ENTRY_SAMPLE_CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["이름이 주소처럼 생긴 초대 글", `https://acme.example에 초대해요\nhttps://team.example.com/join?code=${ENTRY_SAMPLE_CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["말이 바로 붙은 초대 주소", `여기로요 https://team.example.com/join?code=${ENTRY_SAMPLE_CODE}로 들어와요`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["스킴 없이 온 초대 주소", `team.example.com:8443/join?code=${ENTRY_SAMPLE_CODE}`, "invite", { serverUrl: "https://team.example.com:8443", inviteCode: ENTRY_SAMPLE_CODE }],
  // 웹 주소에서는 그 주소의 호스트가 곧 서버다. 붙어 온 server=는 읽지 않는다(ADR-0243 D1).
  ["초대 주소에 붙어 온 server=", `https://team.example.com/join?code=${ENTRY_SAMPLE_CODE}&server=https%3A%2F%2Fother.example.com`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["oort:// 초대", `oort://join?server=https%3A%2F%2Fteam.example.com&code=${ENTRY_SAMPLE_CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["momo:// 옛 스킴 초대", `momo://join?code=${ENTRY_SAMPLE_CODE}&server=https%3A%2F%2Fteam.example.com`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["대문자 스킴 초대", `OORT://join?server=https%3A%2F%2Fteam.example.com&code=${ENTRY_SAMPLE_CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["https 웹 초대 (?code=)", `https://team.example.com/?code=${ENTRY_SAMPLE_CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["https 웹 초대 (해시 쿼리)", `https://team.example.com/#/?code=${ENTRY_SAMPLE_CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["https 웹 초대 (?join= 감싼 링크)", `https://team.example.com/?join=${encodeURIComponent(`oort://join?server=https%3A%2F%2Fother.example.com&code=${ENTRY_SAMPLE_CODE}`)}`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["초대 코드만", ENTRY_SAMPLE_CODE, "invite", { serverUrl: "", inviteCode: ENTRY_SAMPLE_CODE }],
  ["초대 카드 문단 통째로", `여명거리 워크스페이스에 초대해요.\n\n1. oort 앱을 설치하고 아래 링크를 열어요.\n   oort://join?server=https%3A%2F%2Fteam.example.com&code=${ENTRY_SAMPLE_CODE}\n\n2. 링크가 앱에서 열리지 않으면 직접 입력하세요.\n   서버 주소: https://team.example.com\n   초대 코드: ${ENTRY_SAMPLE_CODE}`, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  ["꺾쇠·따옴표로 감싼 초대", `  "<oort://join?server=https%3A%2F%2Fteam.example.com&code=${ENTRY_SAMPLE_CODE}>"  `, "invite", { serverUrl: "https://team.example.com", inviteCode: ENTRY_SAMPLE_CODE }],
  // --- claim 링크
  ["https claim", `https://team.example.com/claim/${ENTRY_SAMPLE_TOKEN}`, "claim", { origin: "https://team.example.com", token: ENTRY_SAMPLE_TOKEN }],
  ["http claim 포트·끝 슬래시", `http://localhost:28080/claim/${ENTRY_SAMPLE_TOKEN}/`, "claim", { origin: "http://localhost:28080", token: ENTRY_SAMPLE_TOKEN }],
  ["대문자 경로 머리 claim", `https://Team.Example.com/CLAIM/${ENTRY_SAMPLE_TOKEN}`, "claim", { origin: "https://team.example.com", token: ENTRY_SAMPLE_TOKEN }],
  ["문장에 섞인 claim", `이 주소를 여세요: https://team.example.com/claim/${ENTRY_SAMPLE_TOKEN}.`, "claim", { origin: "https://team.example.com", token: ENTRY_SAMPLE_TOKEN }],
  ["잘린 claim", "https://team.example.com/claim/abc", "invalid"],
  ["oort://claim (계약 전)", `oort://claim/${ENTRY_SAMPLE_TOKEN}`, "invalid"],
  // --- 서버 주소
  ["맨 도메인", "team.example.com", "server", { base: "https://team.example.com" }],
  ["https 도메인", "https://team.example.com", "server", { base: "https://team.example.com" }],
  ["끝 슬래시", "https://team.example.com/", "server", { base: "https://team.example.com" }],
  ["포트", "team.example.com:28000", "server", { base: "https://team.example.com:28000" }],
  ["http + IP + 포트", "http://10.0.0.5:8080/", "server", { base: "http://10.0.0.5:8080" }],
  ["대소문자", "HTTPS://Team.Example.COM", "server", { base: "https://team.example.com" }],
  ["경로 접두", "https://team.example.com/momo/", "server", { base: "https://team.example.com/momo" }],
  ["localhost", "localhost:8080", "server", { base: "https://localhost:8080" }],
  ["앞뒤 공백·줄바꿈", "  \n team.example.com \t\n", "server", { base: "https://team.example.com" }],
  ["폭 없는 공백", "\u200Bteam.example.com\uFEFF", "server", { base: "https://team.example.com" }],
  ["oort://join 서버만", "oort://join?server=https%3A%2F%2Fteam.example.com", "server", { base: "https://team.example.com" }],
  // --- 그 밖
  ["빈 칸", "   ", "empty"],
  ["낱말 하나", "hello", "invalid"],
  ["한국어 문장", "우리 팀 서버", "invalid"],
  ["ftp 스킴", "ftp://team.example.com", "invalid"],
  ["기기 연결 링크", `oort://link?server=https%3A%2F%2Fteam.example.com&token=${ENTRY_SAMPLE_TOKEN}`, "invalid"],
  ["짧은 코드 모양", "Ab3-_x", "invalid"],
  ["코드가 빠진 초대 주소", "https://team.example.com/join", "invalid"],
  ["코드가 잘린 초대 주소", `https://team.example.com/join?code=${ENTRY_SAMPLE_CODE.slice(0, 9)}`, "invalid"],
  ["사용자 이름으로 호스트를 속이는 주소", `https://team.example.com@other.example.com/join?code=${ENTRY_SAMPLE_CODE}`, "invalid"],
];

export const ENTRY_GLUED_NEXT_INVITE = `https://next.example.com/?code=${ENTRY_SAMPLE_CODE}`;

export const ENTRY_GLUED_INVITE_SAMPLES: readonly [label: string, input: string][] = [
  ["포트 있는 앞 서버", `http://127.0.0.1:6051${ENTRY_GLUED_NEXT_INVITE}`],
  ["포트 없는 https 앞 서버", `https://oort.team-a.example.com${ENTRY_GLUED_NEXT_INVITE}`],
  ["경로가 붙은 앞 서버", `https://team-a.example.com/oort${ENTRY_GLUED_NEXT_INVITE}`],
  ["끝 슬래시가 붙은 앞 서버", `https://team-a.example.com/${ENTRY_GLUED_NEXT_INVITE}`],
  ["스킴 없는 앞 서버", `team-a.example.com${ENTRY_GLUED_NEXT_INVITE}`],
  ["공백으로 이어진 앞 서버", `https://team-a.example.com ${ENTRY_GLUED_NEXT_INVITE}`],
];

export const ENTRY_BROKEN_HOST_SAMPLES: readonly string[] = [
  "https://oort.team-a.example.comhttps",
  "oort.team-a.example.comhttps",
  "https://127.0.0.1https",
  "http://127.0.0.1:6051https",
  "oort.team-a.example.comhttps//next.example.com",
];

export const ENTRY_INTERNAL_HOST_SAMPLES: readonly (readonly [input: string, base: string])[] = [
  ["http://team-oort:8080", "http://team-oort:8080"],
  ["http://my-momo", "http://my-momo"],
  ["http://localhttp:3000", "http://localhttp:3000"],
  ["https://chat.teamoort", "https://chat.teamoort"],
  ["chat.corp-momo", "https://chat.corp-momo"],
];
