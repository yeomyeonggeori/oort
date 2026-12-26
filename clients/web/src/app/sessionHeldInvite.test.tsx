// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ACCOUNT_LEDGER_KEY } from "@momo/core/lib/accountSet";
import type { LoginResponse } from "@momo/core/lib/api";
import { holdInvite, pageInvite, releaseInvite } from "@/features/auth/heldInvite";
import { applyLogin, clearSession, markAuthExpired, slotStorageKeys } from "@/lib/session";
import { useRestoredSession, type SessionLifecycle } from "@/app/session";

// ADR-0243 D9: 이 탭이 들고 있는 초대와 계정 경계. 로그아웃하면 다음 사람에게 앞 사람의 초대가 서지 않는다. 만료는 같은 사람이 다시
// 로그인하러 온 것이라 남는다: 죽은 토큰으로 연 초대 주소가 여기서 사라지면 안 된다(I-10). 같은 브라우저의 다른 탭에서 나가거나 들어온 것도
// 똑같은 경계다.

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  logout: vi.fn(async () => undefined),
}));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const CODE = "Ab3-_xYz0123456789abcdefghij01";
const LOGIN = {
  accessToken: "access",
  refreshToken: "refresh",
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  member: {
    id: "00000000-0000-7000-8000-0000000001ff",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    kind: "human",
    displayName: "이도현",
    handle: "dohyun",
  },
} as unknown as LoginResponse;

let root: Root | null = null;
let lifecycle: SessionLifecycle | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  lifecycle = null;
  releaseInvite();
  clearSession("signed-out");
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function open() {
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root?.render(createElement(() => ((lifecycle = useRestoredSession()), null)));
  });
}

async function signedInWithInvite() {
  await open();
  await act(async () => lifecycle?.signIn(LOGIN));
  holdInvite(CODE);
  expect(pageInvite()?.inviteCode).toBe(CODE);
}

describe("이 탭이 들고 있는 초대와 계정 경계", () => {
  it("로그아웃하면 지운다", async () => {
    await signedInWithInvite();
    await act(async () => lifecycle?.signOut());
    expect(pageInvite()).toBeNull();
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(CODE);
  });

  it("로그인이 만료돼 로그인 화면으로 돌아가는 것은 지우지 않는다", async () => {
    await signedInWithInvite();
    await act(async () => markAuthExpired());
    expect(lifecycle?.status).toBe("anonymous");
    expect(pageInvite()?.inviteCode).toBe(CODE);
  });
});

const RECORD = slotStorageKeys(1).session;
interface Line {
  state?: string;
  removing?: true;
}

/** 다른 탭이 두 저장소에 적은 것이 이 탭에 닿은 모습. 적은 차례대로 알린다. */
async function fromOtherTab(...writes: [key: string, value: string | null][]) {
  await act(async () => {
    for (const [key, newValue] of writes) {
      if (newValue === null) localStorage.removeItem(key);
      else localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
    }
  });
}
/** 장부의 지금 줄을 고친 것. `null`이면 줄이 빠진 장부다. */
const ledgerWith = (change: Line | null) => {
  const ledger = JSON.parse(localStorage.getItem(ACCOUNT_LEDGER_KEY)!) as { rows: Line[] };
  return JSON.stringify({ ...ledger, rows: change ? ledger.rows.map((row) => ({ ...row, ...change })) : [] });
};
const recordWith = (change: object) => JSON.stringify({ ...(JSON.parse(localStorage.getItem(RECORD)!) as object), ...change });

describe("같은 브라우저의 다른 탭에서 바뀐 계정", () => {
  const kept = () => JSON.stringify({ ...sessionStorage });
  /** 두 탭이 함께 로그인해 있고, 이 탭에 초대가 서 있다. */
  const bothSignedIn = async () => {
    applyLogin(LOGIN);
    await signedInWithInvite();
    expect(localStorage.getItem(RECORD)).not.toBeNull();
  };

  // 나가는 탭은 줄에 「지우는 중」을 먼저 적고 기록을 지운 뒤 줄을 뺀다. 이 탭이 언제 읽느냐에 따라 셋 가운데 하나로 보인다.
  it.each([
    ["지우는 중이라는 줄", () => [[ACCOUNT_LEDGER_KEY, ledgerWith({ removing: true })], [RECORD, null]]],
    ["줄이 빠진 장부가 먼저", () => [[ACCOUNT_LEDGER_KEY, ledgerWith(null)], [RECORD, null]]],
    ["장부가 없던 앞 판", () => [[ACCOUNT_LEDGER_KEY, null], [RECORD, null]]],
  ] as [string, () => [string, string | null][]][])("로그아웃하면(%s) 이 탭의 초대도 지운다", async (_, writes) => {
    await bothSignedIn();
    await fromOtherTab(...writes());
    expect(lifecycle?.status).toBe("anonymous");
    expect(kept()).not.toContain(CODE);
  });

  it.each([
    ["줄이 아직 그대로", {}],
    ["다시 로그인이 필요하다는 줄", { state: "reauth" }],
  ])("만료를 다른 탭이 먼저 만난 것(%s)은 지우지 않는다: 같은 사람이 이어서 참여한다", async (_, line) => {
    await bothSignedIn();
    localStorage.setItem(ACCOUNT_LEDGER_KEY, ledgerWith(line));
    await fromOtherTab([RECORD, null]);
    expect(lifecycle?.status).toBe("anonymous");
    expect(pageInvite()?.inviteCode).toBe(CODE);
  });

  it("토큰만 새로 받은 것은 아무 일도 아니다", async () => {
    await bothSignedIn();
    await fromOtherTab([RECORD, recordWith({ refreshToken: "refresh-2" })]);
    expect(lifecycle?.status).toBe("signed-in");
    expect(pageInvite()?.inviteCode).toBe(CODE);
  });

  it("다른 사람이 들어와 이 탭이 새로 시작할 때도 지운다", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    await bothSignedIn();
    await fromOtherTab([RECORD, recordWith({ refreshToken: "refresh-9", member: { ...LOGIN.member, id: "00000000-0000-7000-8000-0000000002ff" } })]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(kept()).not.toContain(CODE);
  });

  it("로그인 전인 이 탭에 초대가 서 있을 때, 다른 탭에서 들어오면 지운다", async () => {
    applyLogin(LOGIN);
    const signedIn: [string, string | null][] = [ACCOUNT_LEDGER_KEY, RECORD].map((key) => [key, localStorage.getItem(key)]);
    clearSession("signed-out");
    await open();
    expect(lifecycle?.status).toBe("anonymous");
    holdInvite(CODE);
    await fromOtherTab(...signedIn);
    expect(kept()).not.toContain(CODE);
  });
});
