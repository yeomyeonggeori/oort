// =============================================================================
// 권한 카드의 허락 문 — 미리보기 확인을 통과해야만 열린다 (#3128, ADR-0146 증보
// 2026-09-29 R2 H1 · ADR-0188 D5).
//
// 폰·데스크탑 카드가 공용으로 쓴다. 카드는 소유자 조회(`GET …/permission-requests/
// {id}`)로 host의 미리보기를 받아 이 문에 넘긴다. 문은 `checkPermissionPreview`로
// 해시를 다시 계산해, 요청의 해시와 같고 잘리지 않았을 때만 `ready`를 준다. 허락
// 서명(`momo.human.control.v3`)에는 `ready.sha256`, 즉 **앱이 다시 계산한 값**을 싣는다.
//
// 서명 근거가 되는 화면에는 `agent.status`에서 추론한 문구를 두지 않는다. 질문 한 줄도
// 확인한 미리보기의 `kind`에서만 고르고, 확인 전에는 종류를 말하지 않는 문장을 쓴다.
// 거부는 서명하지 않으므로(D-8) 이 문과 상관없이 늘 열려 있다.
// =============================================================================

import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import type { WorkPermissionPreviewResponse } from "../../lib/api";
import type { WorkRunnerPlace } from "../work/workLocation";
import {
  checkPermissionPreview,
  parsePermissionPreview,
  type PermissionPreview,
  type PermissionPreviewKind,
} from "./permissionPreview";

/** 소유자 조회의 상태(react-query 모양과 무관한 최소형). */
export type PermissionPreviewFetch =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ok"; data: WorkPermissionPreviewResponse };

export type PermissionPreviewBlock =
  | "missing"
  | "malformed"
  | "mismatch"
  | "display_altered"
  | "truncated"
  | "unavailable";

/** 막힌 까닭마다 온전한 한 문장이다. 답할 곳은 문장 안의 자리(`where` · `host`)로 들어간다. */
const BLOCK_KEYS = {
  missing: "work.permission.blockMissing",
  malformed: "work.permission.blockMalformed",
  mismatch: "work.permission.blockMismatch",
  display_altered: "work.permission.blockDisplayAltered",
  truncated: "work.permission.blockTruncated",
} as const;

export type PermissionPreviewBlockLine = MessageRef<
  (typeof BLOCK_KEYS)[keyof typeof BLOCK_KEYS] | "work.permission.blockUnavailable"
>;

export type PermissionPreviewGate =
  | { state: "loading" }
  /** 허락해도 된다. 서명에는 `sha256`(다시 계산한 값)을 싣는다. */
  | { state: "ready"; preview: PermissionPreview; sha256: string }
  | {
      state: "blocked";
      reason: PermissionPreviewBlock;
      /**
       * 보여 줄 수 있는 미리보기. 해시가 맞는데 잘린 경우(`truncated`)만 있다.
       * 해시가 맞지 않거나 모양이 틀린 것은 보여 주지 않는다(무엇인지 모른다).
       */
      preview: PermissionPreview | null;
      /** 화면이 지금 언어로 푼다: `formatMessage(line.key, line.values as never)`. */
      line: PermissionPreviewBlockLine;
    };

/** 답할 곳을 모르는 표면(웹·데스크탑 A 칸)은 「실행하는 컴퓨터에서」라고 말한다. 「맥」이라 단정하지 않는다. */
const PLACE_UNKNOWN: WorkRunnerPlace = { where: "other", host: "" };

/**
 * 허락할 수 없는 이유마다 한 문장(해요체). 거부는 늘 할 수 있다고 함께 말한다. 다시 열릴 수 없는 막힘은 「거부하거나 {맥 이름}에서
 * 답해 주세요.」로 끝난다 — 폰 세션 화면의 안내 상자(「지금은 {맥 이름}에서 답해 주세요.」)와 같은 말이다(#5593 수리 3회차 M2).
 * `place`는 답할 곳이다: 부르는 쪽이 `workRunnerPlace`(이름, 없으면 실행 위치)로 정한다.
 */
export function permissionPreviewBlockLine(
  reason: PermissionPreviewBlock,
  place: WorkRunnerPlace = PLACE_UNKNOWN
): PermissionPreviewBlockLine {
  if (reason === "unavailable") return { key: "work.permission.blockUnavailable" };
  return { key: BLOCK_KEYS[reason], values: { where: place.where, host: place.host } };
}

export const PERMISSION_PREVIEW_LOADING_KEY = "work.permission.previewLoading" satisfies PlainMessageKey;

/** 종류를 모를 때(확인 전·실패)의 질문. 추론한 종류를 쓰지 않는다. */
export const PERMISSION_ASK_UNVERIFIED_KEY = "work.permission.askUnverified" satisfies PlainMessageKey;

/** 확인한 미리보기의 종류별 질문. */
export const PERMISSION_PREVIEW_ASK_KEYS = {
  read: "work.permission.askRead",
  edit: "work.permission.askEdit",
  delete: "work.permission.askDelete",
  move: "work.permission.askMove",
  search: "work.permission.askSearch",
  execute: "work.permission.askExecute",
  think: "work.permission.askTool",
  fetch: "work.permission.askFetch",
  switch_mode: "work.permission.askSwitchMode",
  other: "work.permission.askTool",
} as const satisfies Record<PermissionPreviewKind, PlainMessageKey>;

/** 미리보기 칸의 종류 표지(데스크탑 확인 창 `preview_kind_label`과 같은 말). */
export const PERMISSION_PREVIEW_KIND_KEYS = {
  read: "work.permission.kindRead",
  edit: "work.permission.kindEdit",
  delete: "work.permission.kindDelete",
  move: "work.permission.kindMove",
  search: "work.permission.kindSearch",
  execute: "work.permission.kindExecute",
  think: "work.permission.kindThink",
  fetch: "work.permission.kindFetch",
  switch_mode: "work.permission.kindSwitchMode",
  other: "work.permission.kindOther",
} as const satisfies Record<PermissionPreviewKind, PlainMessageKey>;

/**
 * 미리보기 칸의 필드 순서: 실행되는 **입력**이 먼저, 에이전트가 쓴 제목이 마지막이다.
 * 데스크탑 확인 창(`payload.rs` `preview_full_text`: [입력] → [위치] → [제목])과 같은
 * 순서다 — 제목 안의 줄바꿈으로 가짜 「입력」을 만들어 진짜 입력을 밀어내지 못하게
 * (#3128 보안 검수 M, design-review H2). 두 쪽 시험이 같은 순서를 잰다.
 */
export const PERMISSION_PREVIEW_FIELD_ORDER = ["input", "locations", "title"] as const;

const FIELD_KEYS = {
  input: "work.permission.fieldInput",
  locations: "work.permission.fieldLocations",
  title: "work.permission.fieldTitle",
} as const satisfies Record<(typeof PERMISSION_PREVIEW_FIELD_ORDER)[number], PlainMessageKey>;

/**
 * 미리보기 칸의 줄들: 필드를 **그대로** 보여 준다(확인이 전제한 것 — 렌더가 곧
 * 해시한 바이트다). 빈 필드는 줄을 만들지 않는다. 카드는 필드 글 앞에 표지가 결코
 * 갖지 않는 여백 선을 그린다(글은 바꾸지 않는다).
 */
export function permissionPreviewRows(
  preview: PermissionPreview
): Array<{ key: "title" | "locations" | "input"; labelKey: PlainMessageKey; text: string }> {
  return PERMISSION_PREVIEW_FIELD_ORDER.filter((key) => preview[key] !== "").map((key) => ({
    key,
    labelKey: FIELD_KEYS[key],
    text: preview[key],
  }));
}

/**
 * 허락이 이 요청에서 다시 열릴 수 없는 막힘인가(모양·해시·잘림·미리보기 없음). 이때
 * 카드는 허락을 주 버튼으로 그리지 않는다 — 누를 수 있는 것은 거부뿐이다(design-review
 * M1). 받는 중·조회 실패는 다시 열릴 수 있어 그대로 둔다.
 */
export function permissionAllowGone(gate: PermissionPreviewGate): boolean {
  return gate.state === "blocked" && gate.reason !== "unavailable";
}

/**
 * 카드의 허락 문. `eventSha256`은 요청 이벤트(`approval.requested`)의 해시,
 * 조회 응답에도 해시가 있으면 둘이 같아야 한다(다르면 바꿔치기로 본다).
 * `place`는 답할 곳이다(`workRunnerPlace`). 넘기지 않으면 「실행하는 컴퓨터에서」.
 */
export function permissionPreviewGate(
  eventSha256: string | null,
  fetched: PermissionPreviewFetch,
  place?: WorkRunnerPlace
): PermissionPreviewGate {
  if (fetched.status === "loading") return { state: "loading" };
  if (fetched.status === "error") {
    return { state: "blocked", reason: "unavailable", preview: null, line: permissionPreviewBlockLine("unavailable") };
  }
  const readSha256 = fetched.data.permissionRequest.previewSha256;
  if (eventSha256 !== null && typeof readSha256 === "string" && readSha256 !== eventSha256) {
    return { state: "blocked", reason: "mismatch", preview: null, line: permissionPreviewBlockLine("mismatch", place) };
  }
  const expected = eventSha256 ?? (typeof readSha256 === "string" ? readSha256 : null);
  const check = checkPermissionPreview(fetched.data.preview, expected);
  if (check.ok) return { state: "ready", preview: check.preview, sha256: check.sha256 };
  return {
    state: "blocked",
    reason: check.reason,
    preview: check.reason === "truncated" ? truncatedPreview(fetched.data.preview) : null,
    line: permissionPreviewBlockLine(check.reason, place),
  };
}

/** `truncated` 판정은 해시가 맞은 뒤에만 나온다. 그 객체를 표시용으로 돌려준다. */
function truncatedPreview(raw: unknown): PermissionPreview | null {
  return parsePermissionPreview(raw);
}

/** 카드의 질문 한 줄(사전 열쇠): 허락할 수 있거나 해시가 맞은(잘린) 미리보기의 종류에서만. */
export function permissionGateAsk(gate: PermissionPreviewGate): PlainMessageKey {
  if (gate.state === "ready") return PERMISSION_PREVIEW_ASK_KEYS[gate.preview.kind];
  if (gate.state === "blocked" && gate.preview) return PERMISSION_PREVIEW_ASK_KEYS[gate.preview.kind];
  return PERMISSION_ASK_UNVERIFIED_KEY;
}
