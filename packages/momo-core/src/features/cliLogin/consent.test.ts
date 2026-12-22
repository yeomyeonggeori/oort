import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import { NetworkError, networkErrorMessage } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as esCatalog } from "../../i18n/generated/es-419";
import { catalog as frCatalog } from "../../i18n/generated/fr-FR";
import { catalog as jaCatalog } from "../../i18n/generated/ja-JP";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { catalog as zhHansCatalog } from "../../i18n/generated/zh-Hans";
import { catalog as zhHantCatalog } from "../../i18n/generated/zh-Hant";
import { createLocaleService, resolveLocaleContext } from "../../i18n";
import { createMessageCopy } from "../../testkit";
import {
  buildCliApprove,
  buildCliDeny,
  classifyCliDecisionError,
  CLI_CONSENT_ALL_CAPPED_KEY,
  CLI_CONSENT_CREDENTIAL_LIMIT_KEY,
  CLI_CONSENT_RERUN_KEY,
  CLI_CONSENT_RETRY_LATER_KEY,
  CLI_CONSENT_SCOPE_CHANGED_KEY,
  CLI_ERROR_SCOPE_CAPPED,
  CLI_ERROR_SCOPE_DENIED,
  CLI_PRESET_SEND_CAPPED_KEY,
  CLI_PRESET_SEND_ROLE_DENIED_KEY,
  CLI_PRESET_SEND_UNAVAILABLE_KEY,
  CLI_READ_ONLY_SCOPES,
  CLI_READ_SEND_SCOPES,
  CLI_SCOPE_GROUP_ORDER,
  CLI_SCOPES,
  CLI_WORK_SCOPES,
  cliCanApprove,
  cliCanDeny,
  cliConsentFailureMessage,
  cliConsentLifetime,
  cliConsentRoleLabel,
  cliConsentScreen,
  cliCustomScopeChoices,
  cliGrantedScopes,
  cliGrantedScopesForPreview,
  cliHasApprovableScope,
  CliLoginApiError,
  cliRetryWhen,
  cliScopeGroupState,
  cliScopePresetChoices,
  cliScopeSentenceKeys,
  CliRedirectRefusedError,
  displayDeviceName,
  effectiveCliPreset,
  initialCliCustomGroups,
  nextCliCustomGroups,
  normalizeCliCustomGroups,
  parseCliConsentPreview,
  parseCliDecision,
  safeCliRedirect,
  type CliConsentPreview,
  type CliDecisionOutcome,
  type CliScope,
} from "./consent";

// =============================================================================
// oort CLI 브라우저 로그인 동의: 파서·허용 범위·돌아갈 곳 방어·오류 분류·화면 선택.
// 전부 순수 함수라 DOM 없이 호출자가 보는 결과(반환값·던진 오류)만 단정한다.
// =============================================================================

const WRITE: CliScope = "dev:messages:write";

// 문장은 사전(`cliLogin.json`)에 있다(#6064). 시험은 제품과 같은 한국어 생성물로 키를 풀어 예전 한국어를 그대로 단정한다.
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
const { formatMessage } = createLocaleService({
  ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"] }),
  catalog: koCatalog,
});
const koScopes = (granted: readonly CliScope[]): string[] =>
  cliScopeSentenceKeys(granted).map((key) => ko(key));
const failureText = (outcome: CliDecisionOutcome): string => {
  if (outcome.kind !== "failure") throw new Error("not a failure: " + outcome.kind);
  return cliConsentFailureMessage(formatMessage, outcome.action, outcome.error);
};

function wirePreview(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientName: "oort CLI",
    clientId: "oort-cli",
    issuer: "https://oort.dalmuri.example",
    serverHost: "oort.dalmuri.example",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    workspaceName: "달무리 스튜디오",
    memberDisplayName: "이도현",
    role: "owner",
    deviceName: "oort CLI · macOS",
    requestedScopes: [...CLI_SCOPES],
    approvableScopes: [...CLI_SCOPES],
    cappedScopes: [],
    roleDeniedScopes: [],
    canSend: true,
    expiresAtMs: 1_000_000,
    accessMinutes: 15,
    idleDays: 30,
    maxDays: 90,
    ...overrides,
  };
}

function preview(overrides: Partial<CliConsentPreview> = {}): CliConsentPreview {
  return { ...parseCliConsentPreview(wirePreview()), ...overrides };
}

function apiError(
  status: number,
  code?: string,
  retryAfterSeconds?: number
): CliLoginApiError {
  return new CliLoginApiError(status, "server sentence", code, retryAfterSeconds);
}

describe("parseCliConsentPreview", () => {
  it("서버 사실을 이름 붙은 필드로 다시 짓는다", () => {
    const parsed = parseCliConsentPreview(wirePreview());
    expect(parsed).toEqual({
      workScopes: [],
      clientName: "oort CLI",
      serverHost: "oort.dalmuri.example",
      workspaceName: "달무리 스튜디오",
      memberDisplayName: "이도현",
      role: "owner",
      deviceName: "oort CLI · macOS",
      requestedScopes: [...CLI_SCOPES],
      approvableScopes: [...CLI_SCOPES],
      cappedScopes: [],
      roleDeniedScopes: [],
      channelRestricted: false,
      canSend: true,
      expiresAtMs: 1_000_000,
      accessMinutes: 15,
      idleDays: 30,
      maxDays: 90,
    });
  });

  it("모르는 필드는 버린다(비밀값이 섞여 와도 타입에 실리지 않는다)", () => {
    const parsed = parseCliConsentPreview(
      wirePreview({ code: "leak", accessToken: "leak", clientId: "oort-cli" })
    );
    expect(Object.keys(parsed)).not.toContain("code");
    expect(Object.keys(parsed)).not.toContain("accessToken");
  });

  it("모르는 범위는 거르고 정규 순서로 중복 없이 남긴다", () => {
    const parsed = parseCliConsentPreview(
      wirePreview({
        requestedScopes: [
          "dev:inbox:read",
          "dev:admin",
          "messages:read",
          "dev:identity",
          "dev:inbox:read",
          "dev:channels:read",
        ],
        approvableScopes: [
          "dev:inbox:read",
          "dev:admin",
          "dev:identity",
          "dev:channels:read",
        ],
        canSend: false,
      })
    );
    expect(parsed.requestedScopes).toEqual([
      "dev:identity",
      "dev:channels:read",
      "dev:inbox:read",
    ]);
    expect(parsed.approvableScopes).toEqual([
      "dev:identity",
      "dev:channels:read",
      "dev:inbox:read",
    ]);
  });

  it("아는 범위가 하나도 없으면 읽지 못한 응답이다", () => {
    expect(() =>
      parseCliConsentPreview(
        wirePreview({
          requestedScopes: ["dev:admin"],
          approvableScopes: [],
          canSend: false,
        })
      )
    ).toThrow(WireShapeError);
  });

  it("보내기는 서버가 허락했고 승인 가능 범위에 쓰기가 있을 때만 true이고 서로 다르면 던진다", () => {
    const readOnly = [
      "dev:identity",
      "dev:channels:read",
      "dev:messages:read",
      "dev:inbox:read",
    ];
    expect(
      parseCliConsentPreview(
        wirePreview({ requestedScopes: readOnly, approvableScopes: readOnly, canSend: false })
      ).canSend
    ).toBe(false);
    expect(parseCliConsentPreview(wirePreview({ canSend: true })).canSend).toBe(true);
    expect(() =>
      parseCliConsentPreview(
        wirePreview({ requestedScopes: readOnly, approvableScopes: readOnly, canSend: true })
      )
    ).toThrow(WireShapeError);
    expect(() =>
      parseCliConsentPreview(wirePreview({ canSend: false }))
    ).toThrow(WireShapeError);
  });

  it.each([
    "clientName",
    "serverHost",
    "workspaceName",
    "memberDisplayName",
    "role",
    "requestedScopes",
    "approvableScopes",
    "cappedScopes",
    "roleDeniedScopes",
    "canSend",
    "expiresAtMs",
    "accessMinutes",
    "idleDays",
    "maxDays",
  ])("%s 가 빠진 응답은 반쯤 그리지 않고 던진다", (key) => {
    const wire = wirePreview();
    delete wire[key];
    expect(() => parseCliConsentPreview(wire)).toThrow(WireShapeError);
  });

  it("객체가 아닌 응답과 잘못된 칸 형식도 던진다", () => {
    expect(() => parseCliConsentPreview(null)).toThrow(WireShapeError);
    expect(() => parseCliConsentPreview("x")).toThrow(WireShapeError);
    expect(() => parseCliConsentPreview(wirePreview({ canSend: "yes" }))).toThrow(
      WireShapeError
    );
    expect(() => parseCliConsentPreview(wirePreview({ deviceName: 7 }))).toThrow(
      WireShapeError
    );
  });

  it("기기 이름이 없거나 null 이면 null 이다", () => {
    expect(parseCliConsentPreview(wirePreview({ deviceName: null })).deviceName).toBeNull();
    const wire = wirePreview();
    delete wire.deviceName;
    expect(parseCliConsentPreview(wire).deviceName).toBeNull();
  });

  it("알려진 역할만 받고 모르거나 빠진 역할은 WireShapeError 로 거절한다", () => {
    expect(parseCliConsentPreview(wirePreview({ role: "admin" })).role).toBe("admin");
    expect(cliConsentRoleLabel(parseCliConsentPreview(wirePreview({ role: "admin" })))).toBe("관리자");
    const guestWire = wirePreview({
      role: "guest",
      approvableScopes: [...CLI_READ_ONLY_SCOPES],
      roleDeniedScopes: CLI_SCOPES.filter((s) => !CLI_READ_ONLY_SCOPES.includes(s)),
      canSend: false,
    });
    expect(parseCliConsentPreview(guestWire).role).toBe("guest");
    expect(cliConsentRoleLabel(parseCliConsentPreview(guestWire))).toBe("게스트");
    expect(() => parseCliConsentPreview(wirePreview({ role: "root" }))).toThrow(WireShapeError);
    expect(() => parseCliConsentPreview(wirePreview({ role: "__proto__" }))).toThrow(WireShapeError);
    const wire = wirePreview();
    delete wire.role;
    expect(() => parseCliConsentPreview(wire)).toThrow(WireShapeError);
    expect(cliConsentRoleLabel({ role: null })).toBeNull();
    expect("roleLabel" in parseCliConsentPreview(wirePreview())).toBe(false);
  });
});

describe("displayDeviceName", () => {
  it("보이는 순서를 뒤집는 방향 문자와 너비 없는 문자를 걷어낸다", () => {
    expect(displayDeviceName("oort CLI ‮skcolb‬")).toBe("oort CLI skcolb");
    expect(displayDeviceName("ma​c⁦book⁩﻿")).toBe("macbook");
  });

  it("제어 문자와 줄바꿈은 공백 한 칸으로 모은다", () => {
    expect(displayDeviceName("  oort\tCLI \n macOS  ")).toBe("oort CLI macOS");
    expect(displayDeviceName("a\u0000b\u007Fc")).toBe("abc");
  });

  it("남는 것이 없으면 이름이 없는 것과 같다", () => {
    expect(displayDeviceName("")).toBeNull();
    expect(displayDeviceName(" ‮​ ")).toBeNull();
  });

  it("보통의 이름은 그대로 둔다", () => {
    expect(displayDeviceName("oort CLI · macOS")).toBe("oort CLI · macOS");
    expect(displayDeviceName("이도현의 작업실 맥")).toBe("이도현의 작업실 맥");
  });
});

describe("허용 범위 프리셋", () => {
  it("읽기만은 요청 ∩ 읽기이고, 읽기와 보내기는 요청 ∩ 읽기+보내기다", () => {
    expect(cliGrantedScopes([...CLI_SCOPES], "read")).toEqual([...CLI_READ_ONLY_SCOPES]);
    expect(cliGrantedScopes([...CLI_SCOPES], "read-send")).toEqual([...CLI_READ_SEND_SCOPES]);
    expect(cliGrantedScopes(["dev:identity", WRITE], "read")).toEqual(["dev:identity"]);
  });

  it("읽기만 본문은 approvedScopes 키 자체를 싣지 않는다", () => {
    const body = buildCliApprove({
      request: "signed.envelope",
      currentPassword: "pw",
      preset: "read",
      requestedScopes: [...CLI_SCOPES],
    });
    expect(body).toEqual({ request: "signed.envelope", currentPassword: "pw" });
    expect("approvedScopes" in body).toBe(false);
  });

  it("읽기와 보내기 본문은 요청 범위 전체를 싣는다", () => {
    const requested: CliScope[] = ["dev:identity", "dev:messages:read", WRITE];
    const body = buildCliApprove({
      request: "signed.envelope",
      currentPassword: "pw",
      preset: "read-send",
      requestedScopes: requested,
    });
    expect(body.approvedScopes).toEqual(requested);
    expect(body.approvedScopes).not.toBe(requested);
  });

  it("거절 본문은 요청 봉투 하나뿐이다(비밀번호도 범위도 없다)", () => {
    expect(buildCliDeny("signed.envelope")).toEqual({ request: "signed.envelope" });
  });

  it("보낼 수 없는 요청에서는 읽기와 보내기가 이유와 함께 막힌다", () => {
    const withoutWrite = CLI_SCOPES.filter((scope) => scope !== WRITE);
    const blocked = cliScopePresetChoices(formatMessage, {
      role: "owner",
      canSend: false,
      requestedScopes: withoutWrite,
      approvableScopes: withoutWrite,
      cappedScopes: [],
      roleDeniedScopes: [],
    });
    expect(blocked.map((choice) => choice.id)).toEqual(["read", "read-send", "custom"]);
    expect(blocked[0]?.disabled).toBeUndefined();
    expect(blocked[1]?.disabled).toBe(true);
    expect(blocked[1]?.detail).toBe(ko(CLI_PRESET_SEND_UNAVAILABLE_KEY));
    expect(blocked[1]?.detail).toBe("이 로그인 요청에는 메시지 보내기가 들어 있지 않아서 고를 수 없어요.");
    expect(blocked[2]?.disabled).toBeUndefined();
    const open = cliScopePresetChoices(formatMessage, {
      role: "owner",
      canSend: true,
      requestedScopes: [...CLI_SCOPES],
      approvableScopes: [...CLI_SCOPES],
      cappedScopes: [],
      roleDeniedScopes: [],
    });
    expect(open[1]?.disabled).toBeUndefined();
    expect(open[1]?.detail).not.toBe(ko(CLI_PRESET_SEND_UNAVAILABLE_KEY));
  });

  it("프리셋 설명은 이 요청이 실제로 담은 범위를 풀어쓴다", () => {
    const requested: CliScope[] = [
      "dev:identity",
      "dev:channels:read",
      "dev:messages:read",
      "dev:messages:write",
    ];
    const [read, readSend] = cliScopePresetChoices(formatMessage, {
      role: "owner",
      canSend: true,
      requestedScopes: requested,
      approvableScopes: requested,
      cappedScopes: [],
      roleDeniedScopes: [],
    });
    const all = koScopes([...CLI_SCOPES]);
    const [identity, channels, messages, write, inbox] = [
      all[0],
      all[1],
      all[2],
      all[3],
      all[4],
    ] as string[];
    // 읽기만: 요청 ∩ 읽기. 받은 편지함은 요청에 없어서 없고, 쓰기는 이 프리셋 밖이다.
    for (const line of [identity, channels, messages]) expect(read?.detail).toContain(line);
    for (const line of [inbox, write]) expect(read?.detail).not.toContain(line);
    // 읽기와 보내기: 요청 전체. 요청에 없는 받은 편지함은 여기에도 없다.
    for (const line of [identity, channels, messages, write]) {
      expect(readSend?.detail).toContain(line);
    }
    expect(readSend?.detail).not.toContain(inbox);
  });

  it("고를 수 없게 된 프리셋은 읽기만으로 돌아간다", () => {
    expect(effectiveCliPreset("read-send", { canSend: false })).toBe("read");
    expect(effectiveCliPreset("read-send", { canSend: true })).toBe("read-send");
    expect(effectiveCliPreset("read", { canSend: true })).toBe("read");
  });

  it("범위를 사람 말로 정규 순서로 풀어쓴다", () => {
    const read = koScopes(cliGrantedScopes([...CLI_SCOPES], "read"));
    const send = koScopes(cliGrantedScopes([...CLI_SCOPES], "read-send"));
    expect(read).toHaveLength(4);
    expect(send).toHaveLength(5);
    expect(new Set(send).size).toBe(5);
    expect(send.filter((line) => !read.includes(line))).toHaveLength(1);
  });
});

describe("safeCliRedirect: 따라가도 되는 콜백", () => {
  const OK =
    "http://127.0.0.1:24681/callback?code=abc&state=xyz&iss=https%3A%2F%2Foort.dalmuri.example";

  it("루프백 콜백(허용)과 error 콜백(거절)을 직렬화한 주소로 돌려준다", () => {
    expect(safeCliRedirect(OK)).toBe(OK);
    const denied =
      "http://127.0.0.1:24685/callback?error=access_denied&state=xyz&iss=https%3A%2F%2Foort.dalmuri.example";
    expect(safeCliRedirect(denied)).toBe(denied);
  });

  it("검사한 것과 브라우저가 여는 것이 같은 한 줄이다(파서가 지우는 문자는 돌려주는 값에 없다)", () => {
    const tricky = "http://127.0.0.1:24681/call\tback?code=a\nb";
    const safe = safeCliRedirect(tricky);
    expect(safe).toBe("http://127.0.0.1:24681/callback?code=ab");
    expect(safe).not.toContain("\t");
    expect(safe).not.toContain("\n");
  });

  it.each([
    ["localhost", "http://localhost:24681/callback?code=a"],
    ["IPv6 루프백", "http://[::1]:24681/callback?code=a"],
    ["https", "https://127.0.0.1:24681/callback?code=a"],
    ["다른 경로", "http://127.0.0.1:24681/other?code=a"],
    ["끝 슬래시", "http://127.0.0.1:24681/callback/?code=a"],
    ["하위 경로", "http://127.0.0.1:24681/callback/extra?code=a"],
    ["포트 없음", "http://127.0.0.1/callback?code=a"],
    ["기본 포트", "http://127.0.0.1:80/callback?code=a"],
    ["계정 정보", "http://user@127.0.0.1:24681/callback?code=a"],
    ["계정 정보와 비밀번호", "http://user:pw@127.0.0.1:24681/callback?code=a"],
    ["@ 뒤의 다른 호스트", "http://127.0.0.1:24681@evil.test/callback?code=a"],
    ["이어 붙인 호스트", "http://127.0.0.1.evil.test:24681/callback?code=a"],
    ["백슬래시 우회", "http://127.0.0.1:24681\\@evil.test/callback?code=a"],
    ["다른 호스트", "http://evil.test:24681/callback?code=a"],
    ["조각", "http://127.0.0.1:24681/callback?code=a#frag"],
    ["프로토콜 상대", "//127.0.0.1:24681/callback?code=a"],
    ["javascript", "javascript:alert(1)"],
    ["data", "data:text/html,x"],
    ["빈 문자열", ""],
    ["주소가 아님", "not a url"],
  ])("%s 는 따라가지 않는다", (_name, url) => {
    expect(safeCliRedirect(url)).toBeNull();
  });
});

describe("parseCliDecision", () => {
  it("안전한 콜백이면 그 주소를 돌려준다", () => {
    const url = "http://127.0.0.1:24681/callback?code=abc&state=xyz&iss=i";
    expect(parseCliDecision({ redirectTo: url })).toEqual({ redirectTo: url });
  });

  it("칸이 없거나 비면 읽지 못한 응답이다", () => {
    expect(() => parseCliDecision({})).toThrow(WireShapeError);
    expect(() => parseCliDecision({ redirectTo: "" })).toThrow(WireShapeError);
    expect(() => parseCliDecision({ redirectTo: 7 })).toThrow(WireShapeError);
    expect(() => parseCliDecision(null)).toThrow(WireShapeError);
  });

  it("안전하지 않은 주소는 거절 오류로 던진다", () => {
    expect(() =>
      parseCliDecision({ redirectTo: "https://evil.test/callback?code=abc" })
    ).toThrow(CliRedirectRefusedError);
    expect(() =>
      parseCliDecision({ redirectTo: "http://localhost:24681/callback?code=abc" })
    ).toThrow(CliRedirectRefusedError);
  });
});

describe("classifyCliDecisionError", () => {
  it("401 은 다시 로그인으로 되돌린다", () => {
    expect(classifyCliDecisionError("approve", apiError(401))).toEqual({
      kind: "session-expired",
    });
  });

  it("틀린 비밀번호는 폼에 남아 비밀번호만 다시 받는다", () => {
    expect(
      classifyCliDecisionError("approve", apiError(403, "current_password_incorrect"))
    ).toEqual({ kind: "wrong-password" });
  });

  it.each([
    [403, "current_password_unavailable", "password-unavailable"],
    [403, "dev_access_denied", "access-denied"],
    [403, undefined, "access-denied"],
    [404, "dev_login_request_not_found", "not-found"],
    [404, undefined, "not-found"],
    [409, "dev_login_already_decided", "already-decided"],
    [409, undefined, "already-decided"],
  ] as const)("%i %s 는 종료 화면 %s 로 접힌다", (status, code, terminal) => {
    expect(classifyCliDecisionError("approve", apiError(status, code))).toEqual({
      kind: "terminal",
      terminal,
    });
  });

  it("로그인 기기 한도는 종료가 아니라 폼 위 안내다", () => {
    expect(
      classifyCliDecisionError("approve", apiError(409, "dev_credential_limit"))
    ).toMatchObject({ kind: "failure" });
    expect(
      failureText(classifyCliDecisionError("approve", apiError(409, "dev_credential_limit")))
    ).toBe(ko(CLI_CONSENT_CREDENTIAL_LIMIT_KEY));
  });

  it("429 와 503 은 서버가 알려 준 기다릴 시간을 말한다", () => {
    const limited = classifyCliDecisionError("approve", apiError(429, undefined, 42));
    expect(limited.kind).toBe("failure");
    expect(failureText(limited)).toBe(
      "허용을 저장하지 못했어요. 요청이 너무 잦아요. 42초 뒤에 다시 시도해 주세요."
    );
    const busy = classifyCliDecisionError("approve", apiError(503, undefined, 2));
    expect(failureText(busy)).toBe(
      "허용을 저장하지 못했어요. 서버가 잠깐 바빠요. 2초 뒤에 다시 시도해 주세요."
    );
  });

  it("기다릴 시간을 모르면 일반 문구로 말한다", () => {
    for (const status of [429, 503]) {
      const outcome = classifyCliDecisionError("approve", apiError(status));
      expect(failureText(outcome)).toContain(ko(CLI_CONSENT_RETRY_LATER_KEY));
    }
  });

  it("거절 실패는 거절이라고, 허용 실패는 허용이라고 말한다", () => {
    const approve = classifyCliDecisionError("approve", apiError(500));
    const deny = classifyCliDecisionError("deny", apiError(500));
    expect(approve.kind === "failure" && deny.kind === "failure").toBe(true);
    expect(approve).not.toEqual(deny);
  });

  it("400 은 터미널에서 다시 시작하라고 말한다", () => {
    const outcome = classifyCliDecisionError("approve", apiError(400));
    expect(failureText(outcome)).toBe(
      "허용을 저장하지 못했어요. 터미널에서 oort login을 다시 실행해 주세요."
    );
    expect(failureText(outcome)).toContain(ko(CLI_CONSENT_RERUN_KEY));
  });

  it("네트워크 실패는 그 문장을 그대로 싣고 폼에 남는다", () => {
    const network = new NetworkError("unreachable", 15_000);
    const outcome = classifyCliDecisionError("approve", network);
    expect(outcome.kind).toBe("failure");
    expect(failureText(outcome)).toContain(networkErrorMessage(ko, network));
  });

  it("200 인데 읽을 수 없는 응답과 안전하지 않은 돌아갈 곳은 다시 시도시키지 않는다", () => {
    const expected = { kind: "terminal", terminal: "redirect-refused" };
    expect(classifyCliDecisionError("approve", new WireShapeError())).toEqual(expected);
    expect(classifyCliDecisionError("deny", new CliRedirectRefusedError())).toEqual(
      expected
    );
  });

  it("서버 문장은 어느 경우에도 화면 문구에 이어 붙지 않는다", () => {
    const outcomes = [
      classifyCliDecisionError("approve", apiError(500)),
      classifyCliDecisionError("approve", apiError(429, undefined, 5)),
      classifyCliDecisionError("approve", apiError(409, "dev_credential_limit")),
    ];
    for (const outcome of outcomes) {
      expect(failureText(outcome)).not.toContain("server sentence");
    }
  });

  it("ApiError 가 아닌 오류는 일반 실패다", () => {
    const outcome = classifyCliDecisionError("approve", new Error("boom"));
    expect(outcome.kind).toBe("failure");
    expect(failureText(outcome)).not.toContain("boom");
    expect(
      classifyCliDecisionError("approve", new ApiError(401, "x")).kind
    ).toBe("session-expired");
  });
});

describe("cliRetryWhen", () => {
  it("초는 초로, 길면 분으로 올려 말한다", () => {
    expect(cliRetryWhen(formatMessage, 1)).toBe("1초 뒤");
    expect(cliRetryWhen(formatMessage, 41.2)).toBe("42초 뒤");
    expect(cliRetryWhen(formatMessage, 90)).toBe("90초 뒤");
    expect(cliRetryWhen(formatMessage, 91)).toBe("약 2분 뒤");
    expect(cliRetryWhen(formatMessage, 600)).toBe("약 10분 뒤");
  });

  it("모르거나 쓸 수 없는 값은 null 이다", () => {
    expect(cliRetryWhen(formatMessage, undefined)).toBeNull();
    expect(cliRetryWhen(formatMessage, 0)).toBeNull();
    expect(cliRetryWhen(formatMessage, Number.NaN)).toBeNull();
    expect(cliRetryWhen(formatMessage, -3)).toBeNull();
  });
});

describe("cliConsentScreen", () => {
  const NOW = 500_000;
  const base = {
    decisionTerminal: null,
    returning: false,
    previewPending: false,
    previewError: null,
    data: preview(),
    nowMs: NOW,
  } as const;

  it("정상이고 만료 전이면 폼이다", () => {
    expect(cliConsentScreen(base)).toEqual({ kind: "form" });
  });

  it("불러오는 동안과 데이터가 아직 없을 때는 로딩이다", () => {
    expect(cliConsentScreen({ ...base, previewPending: true, data: null })).toEqual({
      kind: "loading",
    });
    expect(cliConsentScreen({ ...base, data: null })).toEqual({ kind: "loading" });
  });

  it("결정이 낸 종료와 돌아가는 중은 preview 상태보다 앞선다", () => {
    expect(
      cliConsentScreen({ ...base, decisionTerminal: "already-decided" })
    ).toEqual({ kind: "terminal", terminal: "already-decided" });
    expect(cliConsentScreen({ ...base, returning: true })).toEqual({ kind: "returning" });
    expect(
      cliConsentScreen({
        ...base,
        returning: true,
        decisionTerminal: "redirect-refused",
      })
    ).toEqual({ kind: "terminal", terminal: "redirect-refused" });
  });

  it("preview 의 401 은 재시도 배너 대신 로딩으로 덮는다(로그인으로 되돌리는 중)", () => {
    expect(
      cliConsentScreen({ ...base, data: null, previewError: apiError(401) })
    ).toEqual({ kind: "loading" });
  });

  it("preview 의 404·409·403 은 종료다", () => {
    expect(
      cliConsentScreen({ ...base, data: null, previewError: apiError(404) })
    ).toEqual({ kind: "terminal", terminal: "not-found" });
    expect(
      cliConsentScreen({ ...base, data: null, previewError: apiError(403, "dev_access_denied") })
    ).toEqual({ kind: "terminal", terminal: "access-denied" });
  });

  it("preview 의 503·네트워크·읽지 못한 응답은 다시 시도 배너다", () => {
    for (const previewError of [
      apiError(503, undefined, 3),
      new NetworkError("timeout", 15_000),
      new WireShapeError(),
    ]) {
      const screen = cliConsentScreen({ ...base, data: null, previewError });
      expect(screen.kind).toBe("retry");
    }
    const busy = cliConsentScreen({
      ...base,
      data: null,
      previewError: apiError(503, undefined, 3),
    });
    expect(busy.kind === "retry" && cliConsentFailureMessage(formatMessage, "preview", busy.error)).toBe(
      "로그인 요청을 불러오지 못했어요. 서버가 잠깐 바빠요. 3초 뒤에 다시 시도해 주세요."
    );
  });

  it("만료된 요청에는 폼을 세우지 않는다", () => {
    expect(cliConsentScreen({ ...base, nowMs: 1_000_000 })).toEqual({
      kind: "terminal",
      terminal: "expired",
    });
    expect(cliConsentScreen({ ...base, nowMs: 999_999 }).kind).toBe("form");
  });
});

describe("cliCanApprove / cliCanDeny", () => {
  const idle = { hasPassword: true, offline: false, busy: false, decided: false };

  it("허용은 비밀번호가 있고 막는 것이 없을 때만 누를 수 있다", () => {
    expect(cliCanApprove(idle)).toBe(true);
    expect(cliCanApprove({ ...idle, hasPassword: false })).toBe(false);
    expect(cliCanApprove({ ...idle, offline: true })).toBe(false);
    expect(cliCanApprove({ ...idle, busy: true })).toBe(false);
    expect(cliCanApprove({ ...idle, decided: true })).toBe(false);
  });

  it("거절은 비밀번호 없이도 누를 수 있고, 나머지는 같다", () => {
    expect(cliCanDeny({ offline: false, busy: false, decided: false })).toBe(true);
    expect(cliCanDeny({ offline: true, busy: false, decided: false })).toBe(false);
    expect(cliCanDeny({ offline: false, busy: true, decided: false })).toBe(false);
    expect(cliCanDeny({ offline: false, busy: false, decided: true })).toBe(false);
  });
});

describe("cliConsentLifetime", () => {
  it("서버가 준 숫자를 그대로 말한다", () => {
    const life = (input: { maxDays: number; idleDays: number; accessMinutes: number }): string => {
      const ref = cliConsentLifetime(input);
      return ko(ref.key, ref.values);
    };
    const text = life({ maxDays: 90, idleDays: 30, accessMinutes: 15 });
    expect(text).toBe(
      "연결은 최대 90일 유지되고, 30일 동안 쓰지 않으면 끊겨요. 로그인 상태는 15분마다 자동으로 갱신돼요. 비밀번호를 바꾸면 이 연결도 바로 끊겨요."
    );
    for (const value of ["90", "30", "15"]) expect(text).toContain(value);
    const other = life({ maxDays: 7, idleDays: 3, accessMinutes: 5 });
    expect(other).not.toContain("90");
    for (const value of ["7", "3", "5"]) expect(other).toContain(value);
  });
});

describe("cliConsentRoleLabel (#6473)", () => {
  it("영어 사전을 넘기면 역할 이름이 영어로 나오고 한글이 남지 않는다", () => {
    const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
    for (const [role, expected] of [
      ["owner", "Owner"],
      ["admin", "Admin"],
      ["member", "Member"],
      ["guest", "Guest"],
    ] as const) {
      const overrides =
        role === "guest"
          ? {
              role,
              approvableScopes: [...CLI_READ_ONLY_SCOPES],
              roleDeniedScopes: CLI_SCOPES.filter((s) => !CLI_READ_ONLY_SCOPES.includes(s)),
              canSend: false,
            }
          : { role };
      const parsed = parseCliConsentPreview(wirePreview(overrides));
      expect(parsed.role).toBe(role);
      const label = cliConsentRoleLabel(parsed, en);
      expect(label).toBe(expected);
      expect(label).not.toMatch(/[가-힣]/);
    }
    expect(() => parseCliConsentPreview(wirePreview({ role: "custom_role" }))).toThrow(
      WireShapeError
    );
    expect(cliConsentRoleLabel({ role: null }, en)).toBeNull();
  });
});

describe("허용할 범위 고르기 · 상한 대조 · 게스트 · 계약 전 업무 (#7455)", () => {
  it("preview 파서는 10개 범위와 approvable · capped · roleDenied · channelRestricted 를 교집합으로 정규화한다", () => {
    const parsed = parseCliConsentPreview(
      wirePreview({
        requestedScopes: [
          "dev:identity",
          "dev:channels:read",
          "dev:messages:read",
          "dev:messages:write",
          "dev:inbox:read",
          "dev:search",
          "dev:work:read",
          "dev:work:write",
        ],
        approvableScopes: [
          "dev:identity",
          "dev:channels:read",
          "dev:messages:read",
          "dev:inbox:read",
          "dev:search",
          "dev:members:read",
          "dev:work:read",
        ],
        cappedScopes: ["dev:messages:write", "dev:dms:open"],
        roleDeniedScopes: [],
        canSend: false,
      })
    );
    expect(parsed.requestedScopes).toEqual([
      "dev:identity",
      "dev:channels:read",
      "dev:messages:read",
      "dev:messages:write",
      "dev:inbox:read",
      "dev:search",
    ]);
    expect(parsed.approvableScopes).toEqual([
      "dev:identity",
      "dev:channels:read",
      "dev:messages:read",
      "dev:inbox:read",
      "dev:search",
    ]);
    expect(parsed.cappedScopes).toEqual(["dev:messages:write"]);
    expect(parsed.canSend).toBe(false);
    // 업무 둘은 계약 전이라 어떤 배열에도 실리지 않는다.
    for (const workScope of CLI_WORK_SCOPES) {
      expect(parsed.requestedScopes).not.toContain(workScope);
      expect(parsed.approvableScopes).not.toContain(workScope);
    }
  });

  it("업무 범위만 청한 요청과 잘못된 상한 · 역할 배열은 WireShapeError 로 막는다", () => {
    expect(() =>
      parseCliConsentPreview(wirePreview({ requestedScopes: [...CLI_WORK_SCOPES] }))
    ).toThrow(WireShapeError);
    expect(() =>
      parseCliConsentPreview(wirePreview({ approvableScopes: "bad" }))
    ).toThrow(WireShapeError);
    expect(() =>
      parseCliConsentPreview(wirePreview({ cappedScopes: [1, 2] }))
    ).toThrow(WireShapeError);
    expect(() =>
      parseCliConsentPreview(wirePreview({ roleDeniedScopes: null }))
    ).toThrow(WireShapeError);
    expect(() =>
      parseCliConsentPreview(wirePreview({ channelRestricted: "yes" }))
    ).toThrow(WireShapeError);
  });

  it("직접 고르기에서 요청 밖 · 상한 밖 · 역할 밖 · 업무 계약 전을 각각 잠그고 다른 까닭을 보인다", () => {
    const p = parseCliConsentPreview(
      wirePreview({
        role: "member",
        requestedScopes: [
          "dev:identity",
          "dev:channels:read",
          "dev:messages:read",
          "dev:inbox:read",
          "dev:messages:write",
          "dev:search",
          "dev:reactions:write",
        ],
        approvableScopes: [
          "dev:identity",
          "dev:channels:read",
          "dev:messages:read",
          "dev:inbox:read",
          "dev:search",
        ],
        cappedScopes: ["dev:messages:write"],
        roleDeniedScopes: ["dev:reactions:write"],
        canSend: false,
      })
    );
    expect(cliScopeGroupState(p, "read")).toBe("allowed");
    expect(cliScopeGroupState(p, "search")).toBe("allowed");
    expect(cliScopeGroupState(p, "send")).toBe("capped");
    expect(cliScopeGroupState(p, "reactions")).toBe("role-denied");
    expect(cliScopeGroupState(p, "dms")).toBe("not-requested");
    expect(cliScopeGroupState(p, "members")).toBe("not-requested");
    expect(cliScopeGroupState(p, "work_read")).toBe("pre-contract");
    expect(cliScopeGroupState(p, "work_write")).toBe("pre-contract");

    const choices = cliCustomScopeChoices(formatMessage, p);
    expect(choices.map((c) => c.id)).toEqual([...CLI_SCOPE_GROUP_ORDER]);
    const byId = Object.fromEntries(choices.map((c) => [c.id, c]));
    expect(byId.read?.disabled).toBe(false);
    expect(byId.search?.disabled).toBe(false);
    expect(byId.send?.disabled).toBe(true);
    expect(byId.dms?.disabled).toBe(true);
    expect(byId.work_read?.disabled).toBe(true);
    expect(byId.work_write?.disabled).toBe(true);
    // 요청 밖과 상한 밖과 업무 계약 전의 까닭 문구가 서로 다르다.
    expect(new Set([byId.send?.detail, byId.dms?.detail, byId.work_read?.detail]).size).toBe(3);

    // 상한으로 막힌 보내기 프리셋은 요청 없음과 다른 상한 차단 까닭을 말한다.
    const presets = cliScopePresetChoices(formatMessage, p);
    expect(presets.map((c) => c.id)).toEqual(["read", "read-send", "custom"]);
    expect(presets[1]?.disabled).toBe(true);
    expect(presets[1]?.detail).toBe(ko(CLI_PRESET_SEND_CAPPED_KEY));
  });

  it("읽기에 딸린 범위를 고르면 읽기도 켜지고, 읽기를 끄면 딸린 범위만 함께 꺼진다(멤버 보기는 독립)", () => {
    const p = parseCliConsentPreview(wirePreview());
    expect(initialCliCustomGroups(p)).toEqual(["read"]);

    // 빈 선택에서 검색을 켜면 읽기도 자동으로 켜진다.
    expect(nextCliCustomGroups(p, [], ["search"])).toEqual(["read", "search"]);
    // 빈 선택에서 보내기 · 반응 · 새 DM · 읽음 처리 각각도 읽기를 켠다.
    for (const dep of ["send", "reactions", "dms", "read_state"] as const) {
      expect(nextCliCustomGroups(p, [], [dep])).toEqual(["read", dep]);
    }
    // 멤버 보기는 읽기에 딸리지 않아서 혼자 켜도 읽기가 강제되지 않는다.
    expect(nextCliCustomGroups(p, [], ["members"])).toEqual(["members"]);
    // 읽기를 끄면 딸린 범위(검색)는 꺼지고 독립 항목(멤버 보기)은 남는다.
    expect(nextCliCustomGroups(p, ["read", "search", "members"], ["search", "members"])).toEqual([
      "members",
    ]);
  });

  it("고른 채널만 쓰는 요청에서는 새 DM · 멤버 보기 추가가 0건이고 잠긴 까닭을 보인다", () => {
    const p = parseCliConsentPreview(
      wirePreview({
        channelRestricted: true,
        requestedScopes: [...CLI_SCOPES],
        approvableScopes: [...CLI_SCOPES],
      })
    );
    expect(p.approvableScopes).not.toContain("dev:dms:open");
    expect(p.approvableScopes).not.toContain("dev:members:read");
    expect(cliScopeGroupState(p, "dms")).toBe("channel-restricted");
    expect(cliScopeGroupState(p, "members")).toBe("channel-restricted");
    expect(cliScopeGroupState(p, "search")).toBe("allowed");

    // 직접 고르기에서 강제로 넣어도 0건.
    expect(normalizeCliCustomGroups(p, ["read", "dms", "members", "work_read", "work_write"])).toEqual([
      "read",
    ]);
    const body = buildCliApprove({
      request: "req",
      currentPassword: "pw",
      preset: "custom",
      preview: p,
      customGroups: ["read", "search", "dms", "members", "work_read", "work_write"],
    });
    expect(body.approvedScopes).toEqual([
      "dev:identity",
      "dev:channels:read",
      "dev:messages:read",
      "dev:inbox:read",
      "dev:search",
    ]);
    expect(body.approvedScopes).not.toContain("dev:dms:open");
    expect(body.approvedScopes).not.toContain("dev:members:read");
  });

  it("게스트는 읽기만 1개이고, 허용 교집합도 읽기 밖으로 넓어지지 않는다", () => {
    const guest = parseCliConsentPreview(
      wirePreview({
        role: "guest",
        requestedScopes: [...CLI_SCOPES],
        approvableScopes: [...CLI_READ_ONLY_SCOPES],
        cappedScopes: [],
        roleDeniedScopes: CLI_SCOPES.filter((s) => !CLI_READ_ONLY_SCOPES.includes(s)),
        canSend: false,
      })
    );
    expect(guest.canSend).toBe(false);
    expect(guest.approvableScopes).toEqual([...CLI_READ_ONLY_SCOPES]);
    expect(effectiveCliPreset("custom", guest)).toBe("read");
    expect(effectiveCliPreset("read-send", guest)).toBe("read");

    const presets = cliScopePresetChoices(formatMessage, guest);
    expect(presets.map((c) => c.id)).toEqual(["read"]);
    expect(presets).toHaveLength(1);

    const granted = cliGrantedScopesForPreview(guest, "custom", ["read", "send", "search"]);
    expect(granted).toEqual([...CLI_READ_ONLY_SCOPES]);

    const body = buildCliApprove({
      request: "req",
      currentPassword: "pw",
      preset: "custom",
      preview: guest,
      customGroups: ["read", "send", "search"],
    });
    expect(body).toEqual({ request: "req", currentPassword: "pw" });
  });

  it("읽기 일부가 상한에 막혔을 때 읽기만 허용은 허용된 교집합만 싣고, 전부 막히면 승인 불가다", () => {
    const partialRead = parseCliConsentPreview(
      wirePreview({
        requestedScopes: [...CLI_READ_ONLY_SCOPES],
        approvableScopes: ["dev:identity", "dev:channels:read", "dev:messages:read"],
        cappedScopes: ["dev:inbox:read"],
        canSend: false,
      })
    );
    expect(cliHasApprovableScope(partialRead)).toBe(true);
    const body = buildCliApprove({
      request: "req",
      currentPassword: "pw",
      preset: "read",
      preview: partialRead,
    });
    expect(body.approvedScopes).toEqual([
      "dev:identity",
      "dev:channels:read",
      "dev:messages:read",
    ]);

    const allCapped = parseCliConsentPreview(
      wirePreview({
        requestedScopes: [...CLI_READ_SEND_SCOPES],
        approvableScopes: ["dev:identity"],
        cappedScopes: [
          "dev:channels:read",
          "dev:messages:read",
          "dev:messages:write",
          "dev:inbox:read",
        ],
        canSend: false,
      })
    );
    expect(cliHasApprovableScope(allCapped)).toBe(false);
    expect(cliGrantedScopesForPreview(allCapped, "read")).toEqual([]);
    expect(
      cliCanApprove({
        hasPassword: true,
        hasScopes: false,
        offline: false,
        busy: false,
        decided: false,
      })
    ).toBe(false);
    const presets = cliScopePresetChoices(formatMessage, allCapped);
    expect(presets[2]?.disabled).toBe(true);
    expect(presets[2]?.detail).toBe(ko(CLI_CONSENT_ALL_CAPPED_KEY));
  });

  it("역할 상한으로 보내기가 막힌 경우 역할 차단 까닭을 말한다", () => {
    const roleBlocked = parseCliConsentPreview(
      wirePreview({
        role: "member",
        requestedScopes: [...CLI_READ_SEND_SCOPES],
        approvableScopes: [...CLI_READ_ONLY_SCOPES],
        cappedScopes: [],
        roleDeniedScopes: ["dev:messages:write"],
        canSend: false,
      })
    );
    const presets = cliScopePresetChoices(formatMessage, roleBlocked);
    expect(presets[1]?.disabled).toBe(true);
    expect(presets[1]?.detail).toBe(ko(CLI_PRESET_SEND_ROLE_DENIED_KEY));
  });

  it("승인 사이 상한 · 역할 변경 거절(400 dev_scope_capped · dev_scope_denied)은 다시 확인할 안내로 분류한다", () => {
    for (const code of [CLI_ERROR_SCOPE_CAPPED, CLI_ERROR_SCOPE_DENIED]) {
      const err = apiError(400, code);
      expect(classifyCliDecisionError("approve", err)).toEqual({
        kind: "scope-changed",
        error: err,
      });
      const text = cliConsentFailureMessage(formatMessage, "approve", err);
      expect(text).toBe(ko(CLI_CONSENT_SCOPE_CHANGED_KEY));
      expect(text).not.toContain("server sentence");
    }
  });

  it("정책 배열이나 유효한 역할이 빠지거나 보내기 판정이 충돌하면 파서와 코어 판정이 모두 fail-closed 로 막는다", () => {
    // (1) 세 정책 배열이 전부 빠진 옛 응답은 canSend: false 여도 요청 목록을 허용으로 간주하지 않고 던진다.
    const legacyNoPolicy = wirePreview({ canSend: false });
    delete legacyNoPolicy.approvableScopes;
    delete legacyNoPolicy.cappedScopes;
    delete legacyNoPolicy.roleDeniedScopes;
    expect(() => parseCliConsentPreview(legacyNoPolicy)).toThrow(WireShapeError);

    // (2) 보내기 판정 충돌: approvableScopes 에 쓰기가 있는데 canSend: false.
    expect(() =>
      parseCliConsentPreview(
        wirePreview({
          requestedScopes: [...CLI_SCOPES],
          approvableScopes: [...CLI_SCOPES],
          cappedScopes: [],
          roleDeniedScopes: [],
          canSend: false,
        })
      )
    ).toThrow(WireShapeError);

    // (3) 보내기 판정 충돌: 쓰기가 상한/역할에 막혀 approvableScopes 에 없는데 canSend: true.
    expect(() =>
      parseCliConsentPreview(
        wirePreview({
          requestedScopes: [...CLI_SCOPES],
          approvableScopes: [...CLI_READ_ONLY_SCOPES],
          cappedScopes: ["dev:messages:write"],
          roleDeniedScopes: [],
          canSend: true,
        })
      )
    ).toThrow(WireShapeError);

    // (4) 게스트인데 쓰기 허용/canSend: true 를 싣는 모순 응답도 거절한다.
    expect(() =>
      parseCliConsentPreview(
        wirePreview({
          role: "guest",
          requestedScopes: [...CLI_SCOPES],
          approvableScopes: [...CLI_SCOPES],
          cappedScopes: [],
          roleDeniedScopes: [],
          canSend: true,
        })
      )
    ).toThrow(WireShapeError);
    expect(() =>
      parseCliConsentPreview(
        wirePreview({
          role: "guest",
          requestedScopes: [...CLI_SCOPES],
          approvableScopes: [...CLI_SCOPES],
          cappedScopes: [],
          roleDeniedScopes: [],
          canSend: false,
        })
      )
    ).toThrow(WireShapeError);

    // (5) 메모리에서 코어 판정 함수를 직접 불러도 정책 배열 누락 · 역할 무효 · 보내기 충돌은 승인 0건이다.
    const missingPolicy = {
      role: "owner" as const,
      requestedScopes: [...CLI_SCOPES],
      canSend: false,
    };
    expect(cliHasApprovableScope(missingPolicy)).toBe(false);
    expect(cliScopeGroupState(missingPolicy, "read")).not.toBe("allowed");
    expect(cliScopeGroupState(missingPolicy, "search")).not.toBe("allowed");
    expect(cliScopeGroupState(missingPolicy, "members")).not.toBe("allowed");
    expect(
      cliGrantedScopesForPreview(missingPolicy, "custom", ["read", "search", "reactions", "dms", "members"])
    ).toEqual([]);
    expect(cliGrantedScopesForPreview(missingPolicy, "read")).toEqual([]);

    const sendConflict = {
      role: "owner" as const,
      requestedScopes: [...CLI_SCOPES],
      approvableScopes: [...CLI_SCOPES],
      cappedScopes: [] as CliScope[],
      roleDeniedScopes: [] as CliScope[],
      canSend: false,
    };
    expect(cliHasApprovableScope(sendConflict)).toBe(false);
    expect(cliScopeGroupState(sendConflict, "send")).not.toBe("allowed");
    expect(cliGrantedScopesForPreview(sendConflict, "custom", ["read", "send"])).toEqual([]);
    expect(cliGrantedScopesForPreview(sendConflict, "read")).toEqual([]);
    const conflictPresets = cliScopePresetChoices(formatMessage, sendConflict);
    expect(conflictPresets.every((choice) => choice.disabled === true)).toBe(true);

    const invalidRole = {
      ...preview(),
      role: null,
    };
    expect(cliHasApprovableScope(invalidRole)).toBe(false);
    expect(cliGrantedScopesForPreview(invalidRole, "read")).toEqual([]);

    // (6) 화면 selector 도 불완전/충돌 데이터로는 폼을 열지 않고 다시 조회로 보낸다.
    const conflictedData: CliConsentPreview = {
      ...preview(),
      canSend: false,
    };
    expect(
      cliConsentScreen({
        decisionTerminal: null,
        returning: false,
        previewPending: false,
        previewError: null,
        data: conflictedData,
        nowMs: 500_000,
      }).kind
    ).toBe("retry");
  });

  it("새 문구 키 39개가 일곱 언어 사전에 모두 있고 비한국어 사전에 한글이 0자다", () => {
    const newKeys = [
      "cliLogin.consent.allCapped",
      "cliLogin.consent.scopeChanged",
      "cliLogin.consent.recheckAction",
      "cliLogin.preset.customLabel",
      "cliLogin.preset.customDetail",
      "cliLogin.preset.sendCapped",
      "cliLogin.preset.sendRoleDenied",
      "cliLogin.preset.readCapped",
      "cliLogin.preset.readUnavailable",
      "cliLogin.preset.guestNote",
      "cliLogin.scope.search",
      "cliLogin.scope.reactionsWrite",
      "cliLogin.scope.dmsOpen",
      "cliLogin.scope.readStateWrite",
      "cliLogin.scope.membersRead",
      "cliLogin.custom.legend",
      "cliLogin.custom.hint",
      "cliLogin.custom.pickAtLeastOne",
      "cliLogin.custom.readLabel",
      "cliLogin.custom.readDetail",
      "cliLogin.custom.sendLabel",
      "cliLogin.custom.sendDetail",
      "cliLogin.custom.searchLabel",
      "cliLogin.custom.searchDetail",
      "cliLogin.custom.reactionsLabel",
      "cliLogin.custom.reactionsDetail",
      "cliLogin.custom.dmsLabel",
      "cliLogin.custom.dmsDetail",
      "cliLogin.custom.readStateLabel",
      "cliLogin.custom.readStateDetail",
      "cliLogin.custom.membersLabel",
      "cliLogin.custom.membersDetail",
      "cliLogin.custom.workReadLabel",
      "cliLogin.custom.workWriteLabel",
      "cliLogin.custom.notRequested",
      "cliLogin.custom.capped",
      "cliLogin.custom.roleDenied",
      "cliLogin.custom.channelRestricted",
      "cliLogin.custom.workUnavailable",
    ] as const;
    const locales = [
      ["ko-KR", koCatalog],
      ["en-US", enCatalog],
      ["ja-JP", jaCatalog],
      ["zh-Hans", zhHansCatalog],
      ["zh-Hant", zhHantCatalog],
      ["es-419", esCatalog],
      ["fr-FR", frCatalog],
    ] as const;
    for (const [locale, catalog] of locales) {
      const fmt = createMessageCopy({ messageLocale: locale, catalog });
      for (const key of newKeys) {
        expect(Object.hasOwn(catalog, key), `${locale} missing ${key}`).toBe(true);
        const text = fmt(key);
        expect(text.trim().length, `${locale} blank ${key}`).toBeGreaterThan(0);
        expect(text, `${locale} em-dash in ${key}`).not.toMatch(/[—–]/);
        if (locale !== "ko-KR") {
          expect(text, `${locale} Hangul in ${key}`).not.toMatch(/[가-힣]/);
        }
      }
    }
  });
});
