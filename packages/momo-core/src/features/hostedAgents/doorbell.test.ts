import { describe, expect, it } from "vitest";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import { ApiError } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import {
  applyDoorbellRegistration,
  DOORBELL_HOURLY_CAP,
  DOORBELL_MANUAL_RING_COOLDOWN_SECONDS,
  DOORBELL_MANUAL_RING_HOURLY_LIMIT,
  DOORBELL_MIN_GAP_SECONDS,
  DOORBELL_TEST_TIMEOUT_MS,
  doorbellFailureMessage,
  doorbellLastStatusLabel,
  doorbellLastStatusTone,
  doorbellProjection,
  doorbellRegistrationFormVisible,
  doorbellSecretIssue,
  doorbellServerState,
  doorbellUrlIssue,
  evaluateDoorbellTest,
  isDoorbellGateClosed,
  parseHostedDoorbellResponse,
  type HostedDoorbellRegistration,
} from "./doorbell";
import { toHostedConnection, type HostedAgentConnection } from "./model";

const CONNECTION = "00000000-0000-7000-8000-0000000000c1";
const AGENT = "00000000-0000-7000-8000-0000000000a1";
const SECRET = "crsr_live_this_must_not_appear";

function connection(
  overrides: Partial<HostedAgentConnection> = {}
): HostedAgentConnection {
  return {
    id: CONNECTION,
    agentMemberId: AGENT,
    status: "active",
    authMode: "static_bearer",
    audience: "/v1/mcp/agent-port",
    approvedChannelIds: [],
    approvedScopes: ["agent:port:connect"],
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  };
}

describe("투영", () => {
  it("URL 과 마스킹이 둘 다 있어야 등록된 것이다", () => {
    expect(doorbellProjection(connection())).toBeNull();
    expect(
      doorbellProjection(connection({ doorbellUrl: "https://hooks.example/a" }))
    ).toBeNull();
    expect(
      doorbellProjection(connection({ doorbellSecretMasked: "••••abcd" }))
    ).toBeNull();
    expect(
      doorbellProjection(
        connection({
          doorbellUrl: "https://hooks.example/a",
          doorbellSecretMasked: "••••abcd",
          doorbellLastFiredAtMs: 9,
          doorbellLastStatus: "ok_200",
        })
      )
    ).toEqual({
      url: "https://hooks.example/a",
      secretMasked: "••••abcd",
      lastFiredAtMs: 9,
      lastStatus: "ok_200",
    });
  });
});

describe("RED PROOF 응답 파서는 시크릿 원문을 싣지 못한다", () => {
  it("서버가 secret 칸을 실어도 결과 타입에 남지 않는다", () => {
    const parsed = parseHostedDoorbellResponse({
      connectionId: CONNECTION,
      url: "https://hooks.example/a",
      secretMasked: "••••abcd",
      registeredAtMs: 2,
      secret: SECRET,
      doorbellSecret: SECRET,
    });
    expect(Object.keys(parsed).sort()).toEqual([
      "connectionId",
      "registeredAtMs",
      "secretMasked",
      "url",
    ]);
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
    expect(parsed.secretMasked).toBe("••••abcd");
  });

  it("필수 칸이 없으면 반쯤 그린 등록으로 읽지 않는다", () => {
    expect(() =>
      parseHostedDoorbellResponse({
        connectionId: CONNECTION,
        url: "https://hooks.example/a",
        secretMasked: "••••abcd",
      })
    ).toThrow(WireShapeError);
  });
});

describe("등록을 커넥션 줄에 반영", () => {
  const registered: HostedDoorbellRegistration = {
    connectionId: CONNECTION,
    url: "https://hooks.example/b",
    secretMasked: "••••wxyz",
    registeredAtMs: 8,
  };

  it("옛 발화 칸을 남기지 않는다", () => {
    const next = applyDoorbellRegistration(
      connection({
        doorbellUrl: "https://hooks.example/a",
        doorbellSecretMasked: "••••abcd",
        doorbellLastFiredAtMs: 9,
        doorbellLastStatus: "ok_200",
      }),
      registered
    );
    expect(next.doorbellUrl).toBe("https://hooks.example/b");
    expect(next.doorbellSecretMasked).toBe("••••wxyz");
    expect(next.doorbellLastFiredAtMs).toBeUndefined();
    expect(next.doorbellLastStatus).toBeUndefined();
    expect(JSON.stringify(next)).not.toContain(SECRET);
  });

  it("해제는 네 칸을 모두 뗀다", () => {
    const next = applyDoorbellRegistration(
      connection({
        doorbellUrl: "https://hooks.example/a",
        doorbellSecretMasked: "••••abcd",
        doorbellLastFiredAtMs: 9,
        doorbellLastStatus: "ok_200",
      }),
      null
    );
    expect(next.doorbellUrl).toBeUndefined();
    expect(next.doorbellSecretMasked).toBeUndefined();
    expect(next.doorbellLastFiredAtMs).toBeUndefined();
    expect(next.doorbellLastStatus).toBeUndefined();
  });
});

describe("입력 규칙", () => {
  it("https 만 받는다", () => {
    expect(doorbellUrlIssue("")).toBe("https 주소를 입력하세요.");
    expect(doorbellUrlIssue("http://hooks.example/a")).toBe(
      "https 주소만 등록돼요."
    );
    expect(doorbellUrlIssue("not a url")).toBe("https 주소를 입력하세요.");
    expect(doorbellUrlIssue("https://hooks.example/a")).toBeNull();
  });

  it("시크릿은 비면 안 되고 상한을 넘으면 안 된다", () => {
    expect(doorbellSecretIssue("")).toBe("sender key를 입력하세요.");
    expect(doorbellSecretIssue("   ")).toBe("sender key를 입력하세요.");
    expect(doorbellSecretIssue("crsr_ok")).toBeNull();
    expect(doorbellSecretIssue("x".repeat(4097))).toBe(
      "sender key가 너무 길어요."
    );
  });
});

describe("게이트 닫힘과 실패 문구", () => {
  it("본문 없는 404 만 게이트 닫힘으로 읽는다", () => {
    expect(isDoorbellGateClosed(new ApiError(404, "HTTP 404"))).toBe(true);
    expect(isDoorbellGateClosed(new ApiError(404, ""))).toBe(true);
    expect(
      isDoorbellGateClosed(new ApiError(404, "doorbell is not registered"))
    ).toBe(false);
    expect(
      isDoorbellGateClosed(new ApiError(404, "hosted connection not found"))
    ).toBe(false);
    expect(isDoorbellGateClosed(new ApiError(400, "HTTP 400"))).toBe(false);
  });

  const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });

  it("계약 문구는 한국어 문장으로 사상되고 wire 원문은 화면에 남지 않는다", () => {
    const empty = doorbellFailureMessage(
      ko,
      "register",
      new ApiError(400, "doorbell secret must not be empty")
    );
    expect(empty).toBe(
      "초인종을 등록하지 못했어요. sender key가 비어 있어요. 값을 넣고 다시 시도하세요."
    );
    const notActive = doorbellFailureMessage(
      ko,
      "register",
      new ApiError(409, "doorbell requires an active hosted connection")
    );
    expect(notActive).toContain("활성 연결에서만");
    expect(notActive).not.toContain("hosted connection");
    const gone = doorbellFailureMessage(
      ko,
      "unregister",
      new ApiError(404, "doorbell is not registered")
    );
    expect(gone).toContain("등록된 초인종이 없어요");
    expect(gone).not.toContain("not registered");
    const ssrf = doorbellFailureMessage(
      ko,
      "register",
      new ApiError(400, "webhook URL resolves to a private or reserved address")
    );
    expect(ssrf).toContain("사설망·예약 대역");
    expect(ssrf).not.toContain("private or reserved");
    // 목록 밖 400 은 일반 안내로 떨어지고, 역시 wire 를 되뱉지 않는다.
    const unknown = doorbellFailureMessage(
      ko,
      "register",
      new ApiError(400, "some future contract message")
    );
    expect(unknown).toContain("입력값이 서버 계약과 맞지 않아요");
    expect(unknown).not.toContain("some future contract message");
  });

  it("시크릿 원문을 실패 문구에 잇지 않는다", () => {
    const message = doorbellFailureMessage(
      ko,
      "register",
      new ApiError(500, SECRET)
    );
    expect(message).not.toContain(SECRET);
    expect(message).toContain("초인종을 등록하지 못했어요.");
  });

  it("아무도 답하지 않은 것과 서버가 거절한 것은 다른 문장이다", () => {
    const network = doorbellFailureMessage(
      ko,
      "register",
      new NetworkError("timeout", 15_000)
    );
    expect(network).toContain("초인종을 등록하지 못했어요.");
    expect(network).toContain("15초");
    expect(
      doorbellFailureMessage(ko, "unregister", new WireShapeError())
    ).toContain("서버 응답을 확인하지 못했어요");
  });

  it("영어(en-US)에서는 모든 실패·검증 안내가 사전 문구로 나오고 한글이 0자다", () => {
    const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
    const samples = [
      doorbellFailureMessage(en, "ring", new ApiError(401, "unauthorized")),
      doorbellFailureMessage(en, "ring", new ApiError(403, "forbidden")),
      doorbellFailureMessage(en, "ring", new ApiError(404, "doorbell is not registered")),
      doorbellFailureMessage(en, "ring", new ApiError(404, "hosted connection not found")),
      doorbellFailureMessage(
        en,
        "ring",
        new ApiError(409, "doorbell requires an active hosted connection")
      ),
      doorbellFailureMessage(en, "ring", new ApiError(429, "rate limited")),
      doorbellFailureMessage(en, "ring", new ApiError(500, "internal")),
      doorbellFailureMessage(en, "ring", new WireShapeError()),
      doorbellFailureMessage(en, "ring", new NetworkError("timeout", 15_000)),
      doorbellFailureMessage(
        en,
        "register",
        new ApiError(400, "webhook URL resolves to a private or reserved address")
      ),
      doorbellFailureMessage(en, "register", new ApiError(400, "unknown contract")),
      doorbellFailureMessage(en, "unregister", new ApiError(404, "doorbell is not registered")),
      doorbellUrlIssue("", en),
      doorbellUrlIssue("http://hooks.example/a", en),
      doorbellUrlIssue(`https://hooks.example/${"a".repeat(2050)}`, en),
      doorbellSecretIssue("", en),
      doorbellSecretIssue("x".repeat(4097), en),
    ];
    for (const text of samples) {
      expect(text).toBeTruthy();
      expect(text).not.toMatch(/[가-힣]/);
    }
  });
});

describe("마지막 상태 톤", () => {
  it("ok_ 만 성공이다", () => {
    expect(doorbellLastStatusTone("ok_200")).toBe("ok");
    expect(doorbellLastStatusTone("http_500")).toBe("warn");
    expect(doorbellLastStatusTone("ssrf")).toBe("warn");
    expect(doorbellLastStatusTone(undefined)).toBe("muted");
  });

  it("칩 본문은 한국어 낱말이다", () => {
    expect(doorbellLastStatusLabel("ok_200")).toBe("성공");
    expect(doorbellLastStatusLabel("http_500")).toBe("실패");
    expect(doorbellLastStatusLabel(undefined)).toBe("없음");
  });
});

describe("서버 꺼짐과 확인 불가 구별 및 벨 시험 2단계 판정 (#7467)", () => {
  it("서버 꺼짐(빈 404 수신)과 확인 불가(쓰기·시험 전)를 구별한다", () => {
    expect(doorbellServerState(null, false)).toBe("cannot_confirm");
    expect(doorbellServerState(null, true)).toBe("server_off");
    expect(
      doorbellServerState(
        { url: "https://hooks.example/a", secretMasked: "••••abcd" },
        false
      )
    ).toBe("registered");
  });

  it("쓸 수 있음이 확인되지 않거나 서버가 꺼져 있으면 등록 양식을 가린다 (#7989)", () => {
    expect(doorbellRegistrationFormVisible("cannot_confirm")).toBe(false);
    expect(doorbellRegistrationFormVisible("cannot_confirm", false)).toBe(false);
    expect(doorbellRegistrationFormVisible("server_off", false)).toBe(false);
    expect(doorbellRegistrationFormVisible("server_off", true)).toBe(false);
    expect(doorbellRegistrationFormVisible("cannot_confirm", true)).toBe(true);
    expect(doorbellRegistrationFormVisible("registered", false)).toBe(true);
    expect(doorbellRegistrationFormVisible("registered", true)).toBe(true);
  });

  it("두드림 도착(ok_200)만 있고 lastWorkSignalAtMs가 없으면 읽음 성공은 0건이다", () => {
    const req = 1_700_000_000_000;
    const result = evaluateDoorbellTest(
      { requestedAtMs: req, startedAtMs: req },
      connection({
        doorbellLastFiredAtMs: req + 500,
        doorbellLastStatus: "ok_200",
        liveness: {
          state: "alive_idle",
          lastPingAtMs: req + 800,
          // lastWorkSignalAtMs 없음 (또는 요청 이전)
          lastWorkSignalAtMs: req - 1_000,
        },
      }),
      req + 2_000
    );
    expect(result.knock).toBe("delivered");
    expect(result.knockStatus).toBe("ok_200");
    expect(result.agentRead).toBe("waiting");
    expect(result.settled).toBe(false);
  });

  it("기존 작업 진행 보고(lastWorkSignalAtMs)만 새로 오면 받은함 읽기 미확인으로 남는다", () => {
    const req = 1_700_000_000_000;
    // 현재 응답처럼 분리 필드가 없거나, lastInboxReadAtMs는 이전 그대로이고 lastWorkSignalAtMs만 오른 경우
    const mergedOnly = evaluateDoorbellTest(
      { requestedAtMs: req, startedAtMs: req, baselineWorkSignalAtMs: req - 5_000 },
      connection({
        doorbellLastFiredAtMs: req + 500,
        doorbellLastStatus: "ok_200",
        liveness: {
          state: "responsive",
          lastWorkSignalAtMs: req + 1_500,
        },
      }),
      req + 2_000
    );
    expect(mergedOnly.knock).toBe("delivered");
    expect(mergedOnly.agentRead).toBe("unconfirmed");
    expect(mergedOnly.workSignalOnly).toBe(true);
    expect(mergedOnly.settled).toBe(false);

    const progressOnlyWithStaleRead = evaluateDoorbellTest(
      {
        requestedAtMs: req,
        startedAtMs: req,
        baselineWorkSignalAtMs: req - 5_000,
        baselineReadEvidenceAtMs: req - 5_000,
      },
      connection({
        doorbellLastFiredAtMs: req + 500,
        doorbellLastStatus: "ok_200",
        liveness: {
          state: "responsive",
          lastWorkSignalAtMs: req + 1_500,
          lastInboxReadAtMs: req - 5_000,
        },
      }),
      req + 2_000
    );
    expect(progressOnlyWithStaleRead.knock).toBe("delivered");
    expect(progressOnlyWithStaleRead.agentRead).toBe("unconfirmed");
    expect(progressOnlyWithStaleRead.workSignalOnly).toBe(true);
    expect(progressOnlyWithStaleRead.settled).toBe(false);
  });

  it("두드림이 실패하면 작업 신호나 읽기 시각이 새로 와도 읽음 성공으로 표시하지 않는다", () => {
    const req = 1_700_000_000_000;
    const failedWithWork = evaluateDoorbellTest(
      { requestedAtMs: req, startedAtMs: req, baselineWorkSignalAtMs: req - 5_000 },
      connection({
        doorbellLastFiredAtMs: req + 500,
        doorbellLastStatus: "http_500",
        liveness: {
          state: "responsive",
          lastWorkSignalAtMs: req + 1_500,
        },
      }),
      req + 2_000
    );
    expect(failedWithWork.knock).toBe("failed");
    expect(failedWithWork.agentRead).toBe("unconfirmed");
    expect(failedWithWork.settled).toBe(true);

    const failedWithRead = evaluateDoorbellTest(
      { requestedAtMs: req, startedAtMs: req, baselineReadEvidenceAtMs: req - 5_000 },
      connection({
        doorbellLastFiredAtMs: req + 500,
        doorbellLastStatus: "http_500",
        liveness: {
          state: "responsive",
          lastWorkSignalAtMs: req + 1_500,
          lastInboxReadAtMs: req + 1_500,
        },
      }),
      req + 2_000
    );
    expect(failedWithRead.knock).toBe("failed");
    expect(failedWithRead.agentRead).toBe("unconfirmed");
    expect(failedWithRead.settled).toBe(true);
  });

  it("두드림 도착과 분리된 실제 읽기 근거(lastInboxReadAtMs 또는 lastClaimAtMs)가 있어야 읽음 성공이다", () => {
    const req = 1_700_000_000_000;
    const inboxRead = evaluateDoorbellTest(
      {
        requestedAtMs: req,
        startedAtMs: req,
        baselineWorkSignalAtMs: req - 5_000,
        baselineReadEvidenceAtMs: req - 5_000,
      },
      connection({
        doorbellLastFiredAtMs: req + 500,
        doorbellLastStatus: "ok_200",
        liveness: {
          state: "responsive",
          lastWorkSignalAtMs: req + 1_500,
          lastInboxReadAtMs: req + 1_500,
        },
      }),
      req + 2_000
    );
    expect(inboxRead.knock).toBe("delivered");
    expect(inboxRead.agentRead).toBe("confirmed");
    expect(inboxRead.workSignalOnly).toBe(false);
    expect(inboxRead.settled).toBe(true);

    const claimed = evaluateDoorbellTest(
      {
        requestedAtMs: req,
        startedAtMs: req,
        baselineReadEvidenceAtMs: req - 5_000,
      },
      connection({
        doorbellLastFiredAtMs: req + 500,
        doorbellLastStatus: "ok_200",
        liveness: {
          state: "responsive",
          lastWorkSignalAtMs: req + 1_600,
          lastClaimAtMs: req + 1_600,
        },
      }),
      req + 2_000
    );
    expect(claimed.knock).toBe("delivered");
    expect(claimed.agentRead).toBe("confirmed");
    expect(claimed.settled).toBe(true);
  });

  it("시간 초과 뒤에도 두드림 도착과 읽음 미확인을 따로 유지한다", () => {
    const req = 1_700_000_000_000;
    const result = evaluateDoorbellTest(
      { requestedAtMs: req, startedAtMs: req },
      connection({
        doorbellLastFiredAtMs: req + 500,
        doorbellLastStatus: "ok_200",
      }),
      req + DOORBELL_TEST_TIMEOUT_MS
    );
    expect(result.timedOut).toBe(true);
    expect(result.knock).toBe("delivered");
    expect(result.agentRead).toBe("timed_out");
    expect(result.settled).toBe(false);
  });

  it("커넥션 파서가 liveness의 작업·읽기·수거 시각을 보존하고 등록 반영도 유지한다", () => {
    const parsed = toHostedConnection({
      id: CONNECTION,
      agentMemberId: AGENT,
      status: "active",
      authMode: "static_bearer",
      audience: "/v1/mcp/agent-port",
      approvedChannelIds: [],
      approvedScopes: ["agent:port:connect"],
      createdAtMs: 1,
      updatedAtMs: 1,
      liveness: {
        state: "responsive",
        lastSignalAtMs: 100,
        lastWorkSignalAtMs: 90,
        lastInboxReadAtMs: 85,
        lastClaimAtMs: 80,
        lastPingAtMs: 100,
      },
    });
    expect(parsed?.liveness?.lastWorkSignalAtMs).toBe(90);
    expect(parsed?.liveness?.lastInboxReadAtMs).toBe(85);
    expect(parsed?.liveness?.lastClaimAtMs).toBe(80);
    const updated = applyDoorbellRegistration(parsed!, {
      connectionId: CONNECTION,
      url: "https://hooks.example/a",
      secretMasked: "••••abcd",
      registeredAtMs: 200,
    });
    expect(updated.liveness?.lastWorkSignalAtMs).toBe(90);
    expect(updated.liveness?.lastInboxReadAtMs).toBe(85);
    expect(updated.liveness?.lastClaimAtMs).toBe(80);
  });

  it("자동 울림(시간당 150회 · 10초 간격)과 수동 시험(60초 · 시간당 5회) 한도를 구분해 안내한다", () => {
    expect(DOORBELL_HOURLY_CAP).toBe(150);
    expect(DOORBELL_MIN_GAP_SECONDS).toBe(10);
    expect(DOORBELL_MANUAL_RING_COOLDOWN_SECONDS).toBe(60);
    expect(DOORBELL_MANUAL_RING_HOURLY_LIMIT).toBe(5);
    const koNotice = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog })(
      "settings.doorbell.limitNotice"
    );
    expect(koNotice).toContain("150회");
    expect(koNotice).toContain("정책 기준");
    expect(koNotice).toContain("서버 설정");
    expect(koNotice).toContain("10초");
    expect(koNotice).toContain("일반 글");
    expect(koNotice).toContain("내용");
    expect(koNotice).toContain("대기 건수");
    expect(koNotice).toContain("자동 울림");
    expect(koNotice).toContain("수동");
    expect(koNotice).toContain("60초");
    expect(koNotice).toContain("5회");

    const enNotice = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog })(
      "settings.doorbell.limitNotice"
    );
    expect(enNotice).toContain("Automatic");
    expect(enNotice).toContain("policy baseline");
    expect(enNotice).toContain("150");
    expect(enNotice).toContain("server configuration");
    expect(enNotice).toContain("10-second");
    expect(enNotice).toContain("manual");
    expect(enNotice).toContain("60 seconds");
    expect(enNotice).toContain("5 per hour");
    expect(enNotice).not.toMatch(/[가-힣]/);
  });
});
