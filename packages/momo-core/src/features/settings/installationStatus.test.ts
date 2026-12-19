import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountOriginRefused } from "../../lib/accountSet";
import { ApiError } from "../../lib/api";
import { AuthRedirectRefused, NetworkError } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost } from "../../runtime/host";
import {
  STATUS_TOKEN_HEADER,
  assertInstallationAlertWriteAllowed,
  buildInstallationStatusUrl,
  classifyAlertWriteFailure,
  classifyStatusReadFailure,
  deleteInstallationAlertConfig,
  fetchInstallationAlertConfig,
  fetchInstallationStatus,
  parseDetailedInstallationStatus,
  parseInstallationAlertConfig,
  parsePublicInstallationStatus,
  parseRfc3339Timestamp,
  sanitizeMaskedTarget,
  saveInstallationAlertConfig,
  sendTestInstallationAlert,
  validateAlertTargetUrl,
} from "./installationStatus";

const DETAILED_OK_PAYLOAD = {
  status: "ok",
  version: "0.1.48",
  checked_at: "2026-12-19T05:00:00Z",
  components: {
    database: { status: "ok", migrations_applied: 245 },
    relay: {
      status: "ok",
      pending: 0,
      oldest_pending_seconds: 0,
      recent_failures: 0,
      last_seen_seconds: 3,
    },
    "webhook-sender": {
      status: "ok",
      pending: 2,
      oldest_pending_seconds: 12,
      recent_failures: 1,
      last_seen_seconds: 5,
    },
    notifier: {
      status: "inactive",
      pending: 0,
      oldest_pending_seconds: 0,
      recent_failures: 0,
    },
    "agent-worker": {
      status: "degraded",
      pending: 4,
      oldest_pending_seconds: 95,
      recent_failures: 2,
      last_seen_seconds: 8,
      last_error_code: "queue_lagging",
    },
    scheduler: {
      status: "ok",
      pending: 0,
      oldest_pending_seconds: 0,
      recent_failures: 0,
      last_seen_seconds: 1,
    },
    storage: {
      status: "ok",
      backend: "s3",
    },
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("installationStatus (ADR-0234 · #7472)", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    installCoreHost({
      apiBase: () => "https://oort.example.com",
      absoluteApiBase: () => "https://oort.example.com",
      buildMode: () => "test",
      session: {
        getAccessToken: () => "operator-session-jwt-secret",
        getRefreshToken: () => null,
        getPersistedSession: () => null,
        applyLogin: () => undefined,
        applyRotation: () => undefined,
        clearSession: () => undefined,
        markAuthExpired: () => undefined,
        accountOrigin: () => "https://oort.example.com",
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    resetCoreHost();
  });

  describe("상태 주소와 파싱 (Acceptance 2 · 3)", () => {
    it("buildInstallationStatusUrl은 끝 슬래시를 정리해 /v1/status를 만든다", () => {
      expect(buildInstallationStatusUrl("https://oort.example.com/")).toBe(
        "https://oort.example.com/v1/status"
      );
      expect(buildInstallationStatusUrl()).toBe("https://oort.example.com/v1/status");
    });

    it("공개 요약과 503 down 본문을 정확히 파싱하고, 잘못된 응답은 절대 ok로 접지 않는다", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ status: "down", checked_at: "2026-12-19T05:10:00Z" }, 503)
      );
      const down = await fetchInstallationStatus();
      expect(down).toEqual({
        kind: "public",
        status: "down",
        checkedAt: "2026-12-19T05:10:00Z",
      });

      // 503 with non-JSON body must throw, never resolve as ok
      fetchMock.mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }));
      await expect(fetchInstallationStatus()).rejects.toThrow();

      // 401 invalid token must throw ApiError(401)
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code: "unauthorized" } }, 401));
      await expect(fetchInstallationStatus({ statusToken: "bad-token" })).rejects.toMatchObject({
        status: 401,
      });

      // Network failure must throw NetworkError
      fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await expect(fetchInstallationStatus()).rejects.toBeInstanceOf(NetworkError);

      // Invalid status word must throw WireShapeError
      expect(() =>
        parsePublicInstallationStatus({ status: "healthy", checked_at: "2026-12-19T05:10:00Z" })
      ).toThrow(WireShapeError);
    });

    it("H4: HTTP 상태 코드와 본문 상태·확인 시각이 어긋나면 공개·상세 모두 확인 실패(WireShapeError)가 된다", async () => {
      // 503 + ok (public) -> reject
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ status: "ok", checked_at: "2026-12-19T05:10:00Z" }, 503)
      );
      await expect(fetchInstallationStatus()).rejects.toBeInstanceOf(WireShapeError);

      // 503 + degraded (public) -> reject
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ status: "degraded", checked_at: "2026-12-19T05:10:00Z" }, 503)
      );
      await expect(fetchInstallationStatus()).rejects.toBeInstanceOf(WireShapeError);

      // 200 + down (public) -> reject
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ status: "down", checked_at: "2026-12-19T05:10:00Z" }, 200)
      );
      await expect(fetchInstallationStatus()).rejects.toBeInstanceOf(WireShapeError);

      // 503 + ok (detailed) -> reject
      fetchMock.mockResolvedValueOnce(jsonResponse(DETAILED_OK_PAYLOAD, 503));
      await expect(
        fetchInstallationStatus({ statusToken: "status-token-32bytes-secret" })
      ).rejects.toBeInstanceOf(WireShapeError);

      // 200 + down (detailed) -> reject
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ ...DETAILED_OK_PAYLOAD, status: "down" }, 200)
      );
      await expect(
        fetchInstallationStatus({ statusToken: "status-token-32bytes-secret" })
      ).rejects.toBeInstanceOf(WireShapeError);

      // 503 + down (detailed) -> valid
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ ...DETAILED_OK_PAYLOAD, status: "down" }, 503)
      );
      const detailedDown = await fetchInstallationStatus({
        statusToken: "status-token-32bytes-secret",
      });
      expect(detailedDown.kind).toBe("detailed");
      expect(detailedDown.status).toBe("down");

      // Unparseable or impossible checked_at -> reject (both public and detailed)
      for (const badTs of ["not-a-date", "2026-02-31T00:00:00Z", "2026-13-01T00:00:00Z", "   "]) {
        expect(parseRfc3339Timestamp(badTs)).toBeNull();
        fetchMock.mockResolvedValueOnce(jsonResponse({ status: "ok", checked_at: badTs }, 200));
        await expect(fetchInstallationStatus()).rejects.toBeInstanceOf(WireShapeError);

        fetchMock.mockResolvedValueOnce(
          jsonResponse({ ...DETAILED_OK_PAYLOAD, checked_at: badTs }, 200)
        );
        await expect(
          fetchInstallationStatus({ statusToken: "status-token-32bytes-secret" })
        ).rejects.toBeInstanceOf(WireShapeError);
      }
    });

    it("H1: GET /v1/status는 Authorization 없이 상태 토큰만 승인된 출처로 보내고, 다른 출처·리다이렉트는 거절한다", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(DETAILED_OK_PAYLOAD, 200));

      const detail = await fetchInstallationStatus({
        statusToken: "status-token-32bytes-secret",
        pinnedOrigin: "https://oort.example.com",
      });
      expect(detail.kind).toBe("detailed");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const [reqUrl, init] = fetchMock.mock.calls[0]!;
      expect(reqUrl).toBe("https://oort.example.com/v1/status");
      const headers = new Headers(init?.headers);
      expect(headers.get(STATUS_TOKEN_HEADER)).toBe("status-token-32bytes-secret");
      expect(headers.get("Authorization")).toBeNull();
      expect(init?.redirect).toBe("manual");

      // Different baseUrl origin -> refused before network
      await expect(
        fetchInstallationStatus({
          statusToken: "status-token-32bytes-secret",
          baseUrl: "https://evil.example.com",
        })
      ).rejects.toBeInstanceOf(AccountOriginRefused);

      // Mismatched pinnedOrigin -> refused before network
      await expect(
        fetchInstallationStatus({
          statusToken: "status-token-32bytes-secret",
          pinnedOrigin: "https://other-approved.example.com",
        })
      ).rejects.toBeInstanceOf(AccountOriginRefused);

      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Redirect response -> refused as NetworkError(cause: AuthRedirectRefused)
      fetchMock.mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example.com/steal" },
        })
      );
      const redirectErr = await fetchInstallationStatus({
        statusToken: "status-token-32bytes-secret",
      }).catch((err: unknown) => err);
      expect(redirectErr).toBeInstanceOf(NetworkError);
      expect((redirectErr as NetworkError).cause).toBeInstanceOf(AuthRedirectRefused);
    });

    it("상세 파서는 공간·채널 이름, 오류 원문, URL, 토큰을 모두 폐기하고 모르는 오류 코드는 닫힌 플래그로 접는다", () => {
      const poisoned = {
        ...DETAILED_OK_PAYLOAD,
        workspace_name: "SECRET_WORKSPACE_ALPHA",
        channel_name: "#secret-ops-room",
        raw_error: "FATAL: password authentication failed for user momo_app",
        alert_url: "https://hooks.slack.com/services/T000/B000/SECRET_TOKEN",
        components: {
          ...DETAILED_OK_PAYLOAD.components,
          relay: {
            ...DETAILED_OK_PAYLOAD.components.relay,
            workspace_id: "ws-secret-1",
            error_message: "dial tcp 10.0.0.5:8000: connection refused",
            last_error_code: "raw sql error: relation secret_table does not exist",
          },
          storage: {
            status: "degraded",
            backend: "https://secret-bucket.internal/key?token=abc",
            last_error_code: "storage_unavailable",
          },
        },
      };

      const parsed = parseDetailedInstallationStatus(poisoned);
      const serialized = JSON.stringify(parsed);

      expect(serialized).not.toContain("SECRET_WORKSPACE_ALPHA");
      expect(serialized).not.toContain("#secret-ops-room");
      expect(serialized).not.toContain("password authentication failed");
      expect(serialized).not.toContain("hooks.slack.com");
      expect(serialized).not.toContain("SECRET_TOKEN");
      expect(serialized).not.toContain("connection refused");
      expect(serialized).not.toContain("secret_table");
      expect(serialized).not.toContain("secret-bucket.internal");

      expect(parsed.components.relay.lastErrorCode).toBeNull();
      expect(parsed.components.relay.unknownErrorCode).toBe(true);
      expect(parsed.components.storage.backend).toBeNull();
      expect(parsed.components.storage.lastErrorCode).toBe("storage_unavailable");
    });
  });

  describe("경보 주소 검증과 마스킹 (Acceptance 4)", () => {
    it("HTTPS 공개 주소만 허용하고 HTTP·사설·로컬·자격 포함 주소는 원문 노출 없이 거절한다", () => {
      const ok = validateAlertTargetUrl("https://hooks.slack.com/services/T1/B2/SECRET99");
      expect(ok).toEqual({
        ok: true,
        normalizedUrl: "https://hooks.slack.com/services/T1/B2/SECRET99",
        maskedHost: "hooks.slack.com/…",
      });

      const rejectedCases: Array<[string, string]> = [
        ["", "empty"],
        ["not-a-url", "invalid_url"],
        ["http://hooks.example.com/secret-path", "https_required"],
        ["https://user:pass@hooks.example.com/alert", "credentials_forbidden"],
        ["https://localhost/alert", "private_host_forbidden"],
        ["https://127.0.0.1/alert", "private_host_forbidden"],
        ["https://10.0.0.2/alert", "private_host_forbidden"],
        ["https://172.16.5.1/alert", "private_host_forbidden"],
        ["https://192.168.1.10/alert", "private_host_forbidden"],
        ["https://169.254.169.254/latest/meta-data", "private_host_forbidden"],
        ["https://[::1]/alert", "private_host_forbidden"],
        ["https://service.local/alert", "private_host_forbidden"],
        ["https://db.internal/alert", "private_host_forbidden"],
      ];

      for (const [url, expectedError] of rejectedCases) {
        const res = validateAlertTargetUrl(url);
        expect(res).toEqual({ ok: false, error: expectedError });
        expect(JSON.stringify(res)).not.toContain("secret-path");
        expect(JSON.stringify(res)).not.toContain("user:pass");
      }
    });

    it("parseInstallationAlertConfig는 원문 url/secret/token을 버리고 호스트만 남기며, 모호한 값은 숨긴다", () => {
      const parsed = parseInstallationAlertConfig({
        configured: true,
        format: "slack",
        url: "https://hooks.slack.com/services/T99/B99/SHOULD_NOT_APPEAR",
        secret: "whsec_SHOULD_NOT_APPEAR",
        maskedTarget: "https://hooks.slack.com/services/T99/B99/SHOULD_NOT_APPEAR?token=xyz",
        updatedAt: "2026-12-19T05:00:00Z",
      });

      expect(parsed.configured).toBe(true);
      expect(parsed.format).toBe("slack");
      expect(parsed.maskedTarget).toBe("hooks.slack.com/…");
      expect(JSON.stringify(parsed)).not.toContain("SHOULD_NOT_APPEAR");

      // Without protocol: path and query secrets are stripped, host only remains
      expect(sanitizeMaskedTarget("hooks.discord.com/api/webhooks/123?token=abc")).toBe(
        "hooks.discord.com/…"
      );
      expect(sanitizeMaskedTarget("discord.com/…")).toBe("discord.com/…");
      // Ambiguous, path-only, credential-bearing, or non-host values are hidden (null)
      expect(sanitizeMaskedTarget("/api/webhooks/123/secret")).toBeNull();
      expect(sanitizeMaskedTarget("secret-token-without-host")).toBeNull();
      expect(sanitizeMaskedTarget("user:pass@hooks.discord.com/api")).toBeNull();
      expect(sanitizeMaskedTarget("https://user:pass@hooks.discord.com/api")).toBeNull();
      expect(sanitizeMaskedTarget("ftp://hooks.discord.com/api")).toBeNull();
      expect(sanitizeMaskedTarget("hooks.discord.com extra text")).toBeNull();
    });

    it("H2: 빈 JSON 객체나 계약 밖 응답은 조회·저장·삭제·시험 발송 모두 실패(WireShapeError)로 처리한다", async () => {
      // GET {} -> WireShapeError (never opens operator gate)
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 200));
      await expect(fetchInstallationAlertConfig()).rejects.toBeInstanceOf(WireShapeError);

      // Missing/invalid format or timestamp -> WireShapeError
      expect(() => parseInstallationAlertConfig({})).toThrow(WireShapeError);
      expect(() => parseInstallationAlertConfig({ configured: true })).toThrow(WireShapeError);
      expect(() =>
        parseInstallationAlertConfig({ configured: false, format: "slack" })
      ).toThrow(WireShapeError);
      expect(() =>
        parseInstallationAlertConfig({
          configured: true,
          format: "slack",
          maskedTarget: "hooks.slack.com/…",
          updatedAt: "not-a-timestamp",
        })
      ).toThrow(WireShapeError);

      // PUT {} or { configured: false } -> WireShapeError (never reports save success)
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 200));
      await expect(
        saveInstallationAlertConfig(
          { format: "slack", url: "https://hooks.slack.com/services/T1/B2/SECRET" },
          { hasOperatorSession: true }
        )
      ).rejects.toBeInstanceOf(WireShapeError);

      fetchMock.mockResolvedValueOnce(jsonResponse({ configured: false }, 200));
      await expect(
        saveInstallationAlertConfig(
          { format: "slack", url: "https://hooks.slack.com/services/T1/B2/SECRET" },
          { hasOperatorSession: true }
        )
      ).rejects.toBeInstanceOf(WireShapeError);

      // DELETE {} -> WireShapeError; { configured: false } -> succeeds
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 200));
      await expect(
        deleteInstallationAlertConfig({ hasOperatorSession: true })
      ).rejects.toBeInstanceOf(WireShapeError);

      fetchMock.mockResolvedValueOnce(jsonResponse({ configured: false }, 200));
      await expect(
        deleteInstallationAlertConfig({ hasOperatorSession: true })
      ).resolves.toBeUndefined();

      // POST /test {} or missing boolean `sent` -> WireShapeError; explicit boolean respected
      fetchMock.mockResolvedValueOnce(jsonResponse({}, 200));
      await expect(
        sendTestInstallationAlert({ hasOperatorSession: true })
      ).rejects.toBeInstanceOf(WireShapeError);

      fetchMock.mockResolvedValueOnce(jsonResponse({ sent: false }, 200));
      await expect(sendTestInstallationAlert({ hasOperatorSession: true })).resolves.toEqual({
        sent: false,
      });

      fetchMock.mockResolvedValueOnce(jsonResponse({ sent: true }, 200));
      await expect(sendTestInstallationAlert({ hasOperatorSession: true })).resolves.toEqual({
        sent: true,
      });
    });
  });

  describe("인증 경계: 상태 토큰 읽기 전용 vs 운영자 세션 쓰기 (Acceptance 6)", () => {
    it("음성 대조: 운영자 상태 토큰만으로는 경보 주소 변경·삭제·시험 성공 0건(요청 0건)", async () => {
      expect(() =>
        assertInstallationAlertWriteAllowed({
          hasOperatorSession: false,
          usingStatusTokenOnly: true,
        })
      ).toThrow(ApiError);

      await expect(
        saveInstallationAlertConfig(
          { format: "slack", url: "https://hooks.slack.com/services/T1/B2/SECRET" },
          { hasOperatorSession: true, usingStatusTokenOnly: true }
        )
      ).rejects.toMatchObject({ status: 403, code: "status_token_read_only" });

      await expect(
        deleteInstallationAlertConfig({ hasOperatorSession: false, usingStatusTokenOnly: true })
      ).rejects.toMatchObject({ status: 403, code: "status_token_read_only" });

      await expect(
        sendTestInstallationAlert({ hasOperatorSession: false, usingStatusTokenOnly: false })
      ).rejects.toMatchObject({ status: 403, code: "operator_session_required" });

      expect(fetchMock).toHaveBeenCalledTimes(0);
    });

    it("양성 대조: 승인된 설치 운영자 세션은 경보 주소 변경 1건 성공, X-Oort-Status-Token 0건", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          {
            configured: true,
            format: "discord",
            maskedTarget: "discord.com/…",
            updatedAt: "2026-12-19T05:15:00Z",
          },
          200
        )
      );

      const saved = await saveInstallationAlertConfig(
        { format: "discord", url: "https://discord.com/api/webhooks/12345/secret-token" },
        { hasOperatorSession: true }
      );

      expect(saved.configured).toBe(true);
      expect(saved.format).toBe("discord");
      expect(saved.maskedTarget).toBe("discord.com/…");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const [reqUrl, init] = fetchMock.mock.calls[0]!;
      expect(reqUrl).toBe("https://oort.example.com/v1/installation/alert-config");
      expect(init?.method).toBe("PUT");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer operator-session-jwt-secret");
      expect(headers.get(STATUS_TOKEN_HEADER)).toBeNull();
    });

    it("경보 주소 조회도 운영자 세션 Bearer만 보내고 상태 토큰 헤더는 0건이다", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ configured: false }, 200));
      const cfg = await fetchInstallationAlertConfig();
      expect(cfg.configured).toBe(false);

      const [, init] = fetchMock.mock.calls[0]!;
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer operator-session-jwt-secret");
      expect(headers.get(STATUS_TOKEN_HEADER)).toBeNull();
    });

    it("오류 분류기는 원문 없이 닫힌 분류 코드만 돌려준다", () => {
      expect(classifyStatusReadFailure(new ApiError(401, "bad"))).toBe("invalid_token");
      expect(classifyStatusReadFailure(new ApiError(429, "slow"))).toBe("rate_limited");
      expect(classifyStatusReadFailure(new ApiError(404, "off"))).toBe("disabled");
      expect(classifyStatusReadFailure(new NetworkError("unreachable", 15000))).toBe("network");
      expect(classifyStatusReadFailure(new ApiError(500, "err"))).toBe("unavailable");

      expect(
        classifyAlertWriteFailure(new ApiError(403, "ro", "status_token_read_only"))
      ).toBe("status_token_read_only");
      expect(classifyAlertWriteFailure(new ApiError(403, "no"))).toBe("forbidden");
      expect(classifyAlertWriteFailure(new ApiError(400, "bad"))).toBe("invalid_url");
      expect(classifyAlertWriteFailure(new NetworkError("timeout", 15000))).toBe("network");
    });
  });
});
