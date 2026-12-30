import {
  devAccessError,
  getDevAccessPolicy,
  listDevCredentials,
  revokeDevCredential,
  type CreatedDevCredential,
  type DevAccessFailure,
} from "@momo/core/features/auth/devAccess";
import { uuidEq } from "@momo/core/lib/api";
import { sessionStamp } from "@momo/core/lib/sessionStamp";
import { createDevCredentialFn, type PasswordBox } from "@/features/settings/devAccessQuery";
import {
  attachLeftoverEnded,
  detachRow,
  holdAttachValue,
  listAttached,
  listAttachLeftovers,
  prepareAttach,
  runAttach,
  type AttachAnswer,
  type AttachedList,
  type AttachLeftover,
  type AttachStep,
  type AttachTool,
  type PreparedAttach,
} from "@/lib/tauriRepoAttach";

// 저장소를 프로젝트에 붙이고 떼는 차례 (#8080, ADR-0190 D3-l ~ D3-n). 명령은 셸이 돌리고, 여기는 그 앞뒤를 잇는다: 먼저 셸이 막힐 것을 다 보고,
// 서버에 연결을 만들고, 값을 셸에 한 번 넘기고, 돌린다. 남은 연결은 사람 세션이 있는 여기서 끊는다.
//
// **명령을 여는 것은 `attach` · `again` · `detach` 셋이고, 사람이 단추를 누른 자리에서만 부른다**(`useRepoAttach`). 나머지는 아무것도 돌리지 않는다.
// 연결 값은 `entrust` 안에서만 살고 상태 · 요청 캐시 · 오류 · 로그 어디에도 남지 않는다.

/** 지금 로그인한 사람. 셸이 적어 둔 연결과 견준다. */
export interface AttachPerson {
  workspaceId: string;
  memberId: string;
}

/** 단추 하나가 부탁하는 것. */
export interface AttachPress {
  me: AttachPerson;
  tool: AttachTool;
  folder: string;
  projectId: string;
  onStep: (step: AttachStep) => void;
  /** 창이나 칸을 닫았다. 아직 안 돌린 명령은 돌리지 않는다. 이미 도는 것은 셸이 끝낸다(`stopAttach`). */
  signal: AbortSignal;
}

export type AttachEnd = { list?: AttachedList } & (
  | AttachAnswer
  /** 서버가 연결을 만들지 않았다. 비밀번호가 틀린 것도 여기다. */
  | { outcome: "refused"; failure: DevAccessFailure }
  /** 비밀번호를 물어야 한다. 창을 열고 `attach`로 간다. */
  | { outcome: "needs_password" }
  /** 첫 명령 앞에서 닫았다. */
  | { outcome: "cancelled" }
  /** 셸이 답하지 않았거나 값을 받지 않았다. */
  | { outcome: "failed" }
);

export const isMine = (me: AttachPerson, one: AttachPerson): boolean =>
  uuidEq(me.workspaceId, one.workspaceId) && uuidEq(me.memberId, one.memberId);

/** 요청은 지금 세션으로 나간다. 도는 사이에 계정이 바뀌었으면 남의 이름으로 나갈 뻔한 것이다. */
export const isSignedIn = (me: AttachPerson): boolean =>
  sessionStamp().member === `${me.workspaceId}:${me.memberId}`.toLowerCase();

// ---- 남은 연결 ----------------------------------------------------------------------

const ending = new Set<string>();

/** 셸이 「끊을 것」에 적어 둔 연결을 끊는다. 다른 사람의 것은 그 사람이 돌아왔을 때 끊는다. */
async function endLeftovers(me: AttachPerson, leftovers: readonly AttachLeftover[]): Promise<void> {
  for (const one of leftovers) {
    if (!isMine(me, one) || !isSignedIn(me) || ending.has(one.connectionId)) continue;
    ending.add(one.connectionId);
    const over = await revokeDevCredential(me.workspaceId, one.connectionId).then(
      () => true,
      (error: unknown) => devAccessError(error).kind === "not_found"
    );
    if (over) await attachLeftoverEnded(one.connectionId);
    ending.delete(one.connectionId);
  }
}

/** 로그인했을 때 한 번. 적어 둔 것이 없으면 셸은 아무것도 돌리지 않는다. */
export async function endWrittenDown(me: AttachPerson): Promise<void> {
  await endLeftovers(me, await listAttachLeftovers());
}

// ---- 읽기 ---------------------------------------------------------------------------

/** 이 맥에 붙은 것. 맥 앱이 아니거나 셸이 답하지 않으면 `null`. */
export async function readAttached(me: AttachPerson): Promise<AttachedList | null> {
  const list = await listAttached();
  if (list !== null) void endLeftovers(me, list.leftovers);
  return list;
}

/**
 * 폴더와 도구를 고른 뒤 창이 보일 것: 어디서 통하는지, 막히면 그 까닭. 셸의 준비는 누가 묻는지 모르고 그 폴더의 줄만 준다. 다른 계정의 줄이 서 있는
 * 폴더에는 `oort`가 어느 도구도 붙이지 않으므로(ADR-0216 D32) 연결을 만들기 전에 여기서 막는다.
 */
export async function look({ me, tool, folder, projectId }: Pick<AttachPress, "me" | "tool" | "folder" | "projectId">): Promise<PreparedAttach | null> {
  const prepared = await prepareAttach({ tool, folder, projectId });
  const isAnothers = prepared?.outcome === "ready" && prepared.rows.some((row) => row.state === "on" && !isMine(me, row));
  return isAnothers ? { outcome: "blocked", reason: "other_account" } : prepared;
}

// ---- 단추 셋 --------------------------------------------------------------------------

/** 「붙이기」. `instead`는 「다시」에서 다른 폴더를 골랐을 때의 옛 줄이다: 새 폴더에 붙은 뒤에도 목록에 서 있으면 뗀다. */
export async function attach(press: AttachPress, name: string, password: PasswordBox, instead?: string): Promise<AttachEnd> {
  const { me, projectId, tool, signal } = press;
  const prepared = await look(press);
  if (prepared?.outcome !== "ready") return stopped(prepared);
  let created: CreatedDevCredential;
  try {
    const policy = await getDevAccessPolicy(me.workspaceId);
    if (signal.aborted) return { outcome: "cancelled" };
    created = await createDevCredentialFn(me.workspaceId)({ input: { name, tool, preset: "read", projectId, policy }, password });
  } catch (error) {
    return { outcome: "refused", failure: devAccessError(error) };
  }
  if (!(await entrust(prepared.prepared, me, projectId, created))) return { outcome: "failed" };
  // 만드는 사이에 닫았다. 셸은 값을 지우고, 줄이 된 적 없는 연결이라 명령 없이 여기서 끊는다.
  if (signal.aborted) return { outcome: "cancelled", list: (await detach(me, created.id)).list };
  const end = await finish(me, runAttach(prepared.prepared, press.onStep));
  const isOn = end.outcome === "attached" || end.outcome === "tool_failed";
  if (!isOn || instead === undefined || !end.list?.rows.some((row) => row.connectionId === instead)) return end;
  return { ...end, list: (await detach(me, instead)).list ?? end.list };
}

/** 「다시」. 셸이 값을 들고 있거나, 붙은 채 도구의 항목만 남았으면 비밀번호를 묻지 않는다. `waiting`은 목록에서 읽은 준비의 번호다. */
export async function again(press: AttachPress, waiting?: string): Promise<AttachEnd> {
  if (waiting !== undefined) {
    const end = await finish(press.me, runAttach(waiting, press.onStep));
    // 화면을 다시 읽은 셸은 그 번호를 모른다. 처음부터 다시 본다.
    if (end.outcome !== "unknown" && end.outcome !== "needs_value") return end;
  }
  const prepared = await look(press);
  if (prepared?.outcome !== "ready") return stopped(prepared);
  const own = prepared.rows.find((row) => row.tool === press.tool && row.state === "on");
  if (own === undefined || (await isOver(press.me, own.connectionId))) return { outcome: "needs_password" };
  if (press.signal.aborted) return { outcome: "cancelled" };
  return finish(press.me, runAttach(prepared.prepared, press.onStep));
}

/** 「떼기」. */
export const detach = (me: AttachPerson, connectionId: string): Promise<AttachEnd> => finish(me, detachRow(connectionId));

// ---- 그 사이 --------------------------------------------------------------------------

/** 값이 웹에 있는 것은 이 함수가 도는 동안뿐이다. 셸이 받지 않은 연결은 바로 끊는다. */
async function entrust(prepared: string, me: AttachPerson, projectId: string, created: CreatedDevCredential): Promise<boolean> {
  const { id: connectionId, token: value } = created;
  created.token = "";
  // 프로젝트로 좁히지 않은 연결은 저장소에 넘기지 않는다. 좁히기를 모르는 옛 서버의 답이 그렇다.
  const isNarrow = uuidEq(created.projectId, projectId);
  if (isNarrow && (await holdAttachValue({ prepared, connectionId, ...me, value }))) return true;
  await endLeftovers(me, [{ connectionId, ...me }]);
  return false;
}

async function finish(me: AttachPerson, run: Promise<AttachAnswer | null>): Promise<AttachEnd> {
  const answer = await run;
  if (answer === null) return { outcome: "failed" };
  if (answer.list) void endLeftovers(me, answer.list.leftovers);
  return answer;
}

const stopped = (prepared: Extract<PreparedAttach, { outcome: "blocked" }> | null): AttachEnd => prepared ?? { outcome: "failed" };

/** 서버에서 끝난 연결인가. 물어볼 수 없으면 아니라고 본다: 붙은 줄을 까닭 없이 새로 만들지 않는다. */
async function isOver(me: AttachPerson, connectionId: string): Promise<boolean> {
  try {
    return !(await listDevCredentials(me.workspaceId)).some((one) => uuidEq(one.id, connectionId));
  } catch {
    return false;
  }
}
