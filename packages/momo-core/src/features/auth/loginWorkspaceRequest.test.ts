import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, login } from "../../lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { signInFailureCopy } from "./connectModel";
import { createMessageService, loadMessageCatalog, type MessageKey } from "../../i18n";
import { failureMessageText } from "./failureMessage";

const LOGIN_RESPONSE_WIRE = {
  accessToken: "at-1",
  refreshToken: "rt-1",
  realtimeWebSocketUrl: "wss://api.example.test/connection/websocket",
  member: {
    id: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    kind: "human",
    displayName: "Test Member",
    handle: "test-member",
  },
};

function stubSession(): SessionPort {
  return {
    getAccessToken: () => null,
    getRefreshToken: () => null,
    getPersistedSession: () => null,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  installCoreHost({
    apiBase: () => "https://api.example.test",
    absoluteApiBase: () => "https://api.example.test",
    buildMode: () => "test",
    session: stubSession(),
  });
  fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify(LOGIN_RESPONSE_WIRE), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

function lastRequestBody(): Record<string, unknown> {
  const init = fetchMock.mock.calls.at(-1)?.[1] as { body?: string } | undefined;
  return JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
}

describe("login workspace request body (ADR-0227 D9 #6493)", () => {
  it("omits workspace when empty or blank so the body matches pre-#6493 requests", async () => {
    for (const blank of [undefined, "", "   "]) {
      await login("member@example.test", "secret", blank);
      const body = lastRequestBody();
      expect(body).toEqual({ email: "member@example.test", password: "secret" });
      expect("workspace" in body).toBe(false);
    }
  });

  it("sends a typed workspace name verbatim without lowercasing or trimming", async () => {
    await login("member@example.test", "secret", "  My-Team  ");
    expect(lastRequestBody()).toEqual({
      email: "member@example.test",
      password: "secret",
      workspace: "  My-Team  ",
    });
  });

  it("sends a typed UUID verbatim without modifying case or surrounding spaces", async () => {
    const rawId = " 019FA000-1111-7222-8333-444455556666 ";
    await login("member@example.test", "secret", rawId);
    expect(lastRequestBody().workspace).toBe(rawId);
  });
});

describe("signInFailureCopy (ADR-0227 D9 #6493)", () => {
  it("maps 401 to the single uniform sentence, 400 to name-or-ID format, and 429 to rate-limit copy", async () => {
    const ko = createMessageService({
      messageLocale: "ko-KR",
      catalog: await loadMessageCatalog("ko-KR"),
    });
    const text = (err: ApiError) => failureMessageText(ko.formatMessage, signInFailureCopy(err).message);

    expect(text(new ApiError(401, "invalid credentials"))).toBe(
      "이메일, 비밀번호, 워크스페이스 가운데 맞지 않는 것이 있어요."
    );

    const badShape = text(
      new ApiError(400, "workspace must be a workspace id (uuid) or a workspace name (lowercase)")
    );
    expect(badShape).toContain("이름 또는 ID 형식");
    expect(badShape).not.toContain("워크스페이스 ID 형식");

    const throttled = signInFailureCopy(new ApiError(429, "too many attempts"));
    expect(failureMessageText(ko.formatMessage, throttled.message)).toBe(
      "시도가 너무 많아요. 잠시 뒤에 다시 해 보세요."
    );
    expect(throttled.retryable).toBe(false);
  });

  it("ships all seven language catalogs for every #6493/#6515 login workspace and runtime-badge key and removes dead keys", async () => {
    const locales = ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const;
    const keys: readonly MessageKey[] = [
      "auth.signIn.invalidCredentials",
      "auth.signIn.workspaceIdFormat",
      "auth.signIn.tooManyAttempts",
      "auth.signIn.defaultWorkspaceHint",
      "auth.signIn.workspaceNameHint",
      "auth.signIn.otherWorkspace",
      "auth.signIn.workspaceId",
      "auth.signIn.workspacePlaceholder",
      "auth.field.optionalMarker",
      "app.runtimeBadge.desktopTitle",
      "app.runtimeBadge.webTitle",
    ];
    for (const locale of locales) {
      const catalog = await loadMessageCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} missing ${key}`).toBeDefined();
      }
      const raw = catalog as Record<string, unknown>;
      expect(raw["auth.signIn.passwordRetry"], `${locale} still has dead key`).toBeUndefined();
      expect(raw["connect.phoneSignIn.otherWorkspace"], `${locale} still has split toggle key`).toBeUndefined();

      const svc = createMessageService({ messageLocale: locale, catalog });
      const defaultHint = svc.formatMessage("auth.signIn.defaultWorkspaceHint");
      const webHint = svc.formatMessage("auth.signIn.workspaceNameHint", { defaultHint });
      expect(webHint.endsWith(defaultHint), `${locale} web hint should end with shared default hint`).toBe(true);
      expect(webHint.length, `${locale} web hint should include leading name sentence`).toBeGreaterThan(defaultHint.length);
    }

    const ko = createMessageService({
      messageLocale: "ko-KR",
      catalog: await loadMessageCatalog("ko-KR"),
    });
    expect(ko.formatMessage("auth.signIn.otherWorkspace")).toBe("다른 워크스페이스로 로그인");
    expect(ko.formatMessage("auth.signIn.workspaceId")).toBe("워크스페이스");
    const koDefaultHint = ko.formatMessage("auth.signIn.defaultWorkspaceHint");
    expect(koDefaultHint).toBe("비워 두면 이 서버의 기본 워크스페이스로 들어가요.");
    expect(ko.formatMessage("auth.signIn.workspaceNameHint", { defaultHint: koDefaultHint })).toBe(
      "만들 때 정한 영문 이름이에요. 비워 두면 이 서버의 기본 워크스페이스로 들어가요."
    );
  });
});
