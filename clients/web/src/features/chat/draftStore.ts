import { useSyncExternalStore } from "react";
import { ACCOUNT_SLOTS, rowOf, slotScopedName } from "@momo/core/lib/accountSet";
import { containsSecretKey } from "@momo/core/features/chat/secretKey";
import { parseFailedSend, serializeFailedSend, type StoredFailedSend } from "@momo/core/features/connection/failedSendRecord";
import type { SendFailureKind } from "@momo/core/features/connection/sendFailure";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { getAccountLedger, getCurrentSlot, subscribeAccountAdded, subscribeAccountSwitch } from "@/lib/session";

// =============================================================================
// 쓰다 만 글은 채널을 옮겨도 남는다 (U4-f · 진단 H-10).
//
// 컴포저는 채널마다 마운트/언마운트되므로 본문이 `useState` 에만 있으면 채널을
// 옮길 때 쓰던 글이 사라진다. 반쯤 쓴 문단이 탭 전환 한 번에 없어지지 않도록
// 초안을 채널별 저장소로 분리한다. 되돌릴 길이 없는 유일한 종류의 손실이다 — 보낸 메시지는 지워도 원장에
// 남지만, 안 보낸 글은 어디에도 없다.
//
// ## 어디에 두는가
//
// `localStorage`. 세 후보를 견줬다:
//
//   * **메모리** — 지금 상태. 채널 전환에 못 살아남으므로 애초에 답이 아니다.
//   * **`sessionStorage`** — 탭을 닫으면 사라진다. 데스크톱 셸(Tauri)은 창을 닫는
//     것이 곧 앱을 닫는 것이라, 「내일 이어서 쓴다」가 통째로 없어진다. 초안이
//     지켜야 할 가장 흔한 경우가 그것이다.
//   * **서버** — 다른 기기에서도 이어 쓸 수 있지만 초안 동기화 계약이 없고,
//     쓰다 만 글을 서버로 보내는 것은 이 제품이 아직 하지 않기로 한 일이다
//     (단일 쓰기경로는 **보낸 메시지**의 규율이고, 초안은 메시지가 아니다).
//
// 그래서 `localStorage` 이고, 그 선택의 비용을 여기 적어 둔다: **공용 기기에서
// 초안은 다음 사람이 읽을 수 있다.** 이 앱은 이미 같은 자리에 세션 기록을 두고
// 있고(`lib/session.ts` 가 그 위험을 적어 두었다), 로그아웃이 그 둘을 함께 지운다
// — 아래 [`closeDraftsForSignOut`] 를 세션 정리가 부른다(지우고, 다음 로그인까지 닫는다).
//
// ## 수명
//
//   * **보내면 즉시 지운다.** 컴포저가 입력을 비우는 그 자리에서 함께 지운다 —
//     화면에 없는 글이 저장소에 남으면 다음 방문에 유령이 돌아온다.
//   * **비우면 지운다.** 빈 문자열을 「빈 초안」으로 저장하지 않는다. 저장하면
//     아래 정원(TOTAL) 을 빈 항목이 차지한다.
//   * **로그아웃에 전부 지운다.**
//   * **30일이 지나면 읽을 때 폐기한다.** 「한 달 전에 쓰다 만 문장」은 이어 쓸
//     글이 아니라 그 사람이 잊은 글이고, 그것이 채널을 열 때 입력창에 복원되면
//     실수로 보내진다. 시한은 **쓸 때가 아니라 읽을 때** 판정한다: 저장소를
//     주기적으로 훑는 타이머는 이 앱에 없고, 있어야 할 이유도 없다.
//   * **최대 [`MAX_DRAFTS`] 개.** 초과하면 가장 오래된 것부터 버린다. 상한이 없으면
//     채널 수만큼 자라고, `localStorage` 는 오리진당 몇 MB짜리 공용 자원이라
//     세션 기록이 들어갈 자리를 초안이 먹을 수 있다.
//
// ## 무엇을 저장하는가 — 본문뿐
//
// 인용(`quote`)과 1회 라우팅 오버라이드는 **저장하지 않는다.** 그 둘은 이미
// 「이 전송분과 함께 떠난다」는 계약을 갖고 있고(`Composer.submit`), 하루 뒤에
// 돌아온 사람에게 그때 걸어 둔 인용이 되살아나면 그것은 그 사람이 고르지 않은
// 주장을 대화에 넣는 일이다. 초안은 **글**이지 발송 설정이 아니다.
// =============================================================================

const PREFIX_BASE = "momo.draft.v1";

function draftPrefix(slot: number = getCurrentSlot()): string {
  return `${slotScopedName(PREFIX_BASE, slot)}:`;
}

/** 이보다 오래된 초안은 읽는 순간 버린다. */
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 동시에 들고 있는 초안의 최대 개수. */
export const MAX_DRAFTS = 50;

interface StoredDraft {
  /** 본문. 빈 값은 저장하지 않으므로 여기 오면 언제나 내용이 있다. */
  text: string;
  /** 마지막으로 손댄 시각. 수명과 정원 판정의 유일한 기준이다. */
  atMs: number;
  /** 쓴 사람(멤버 id, 소문자). 없으면 작성자를 모르는 값이다(아래 「누구의 초안인가」). */
  author?: string;
  /**
   * 답글 초안이 속한 대화(채널 id, 소문자). 열쇠가 뿌리 글 id 뿐이라 대화 단위로 찾으려면 같이 적는다(ADR-0177 증보 2026-11-14 D17).
   * 없으면 이 칸 전에 쓴 값이다.
   */
  channelId?: string;
}

/**
 * 저장소에 남아 있는 초안 한 줄. `{ text, atMs }` 스키마는 그대로이고, 열쇠에서
 * 워크스페이스·채널을 풀어 목록이 읽기만 한다. 스레드 컴포저 본문은 이 저장소에
 * 없다(채널 열쇠만 쓴다).
 */
export interface DraftRecord {
  key: string;
  workspaceId: string;
  channelId: string;
  text: string;
  atMs: number;
}

const listeners = new Set<() => void>();
let draftsEpoch = 0;

function emitDraftsChanged(): void {
  draftsEpoch += 1;
  for (const listener of listeners) listener();
}

function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function draftsEpochSnapshot(): number {
  return draftsEpoch;
}

/**
 * 이 대화의 입력창에 쓰던 글이 있나(#6852 연필의 막힘). 참 · 거짓 한 값만 구독한다: 입력창은 글자마다 저장하므로 초안 세대
 * (`useDraftsEpoch`)를 구독하면 부른 화면이 글자마다 다시 그려진다. 스냅샷은 읽기만 한다(시한 · 작성자 판정은 `readDraft`와 같고
 * 지우지 않는다).
 */
export function useDraftFilled(workspaceId: string, channelId: string | null, slot: number = getCurrentSlot()): boolean {
  const filled = () => {
    if (channelId === null) return false;
    const draft = parse(readRaw(draftKey(workspaceId, channelId, slot)));
    return draft !== null && Date.now() - draft.atMs <= DRAFT_TTL_MS && writtenBy(draft.author, slot) && draft.text.trim() !== "";
  };
  return useSyncExternalStore(subscribeDrafts, filled, () => false);
}

/** 같은 탭의 초안 목록·사이드바 항법이 저장소 변화를 다시 읽게 한다. */
export function useDraftsEpoch(): number {
  return useSyncExternalStore(
    subscribeDrafts,
    draftsEpochSnapshot,
    draftsEpochSnapshot
  );
}

// 지금 열어 둔 대화 (#6030). 입력창은 글자마다 초안을 저장하지만(글을 잃지 않게), 사이드바 「초안」 줄은 그 대화를 떠날 때
// 세운다: 첫 글자에 줄이 서면 그 아래 목록 전체가 한 줄만큼 내려간다. 열린 입력창이 여기 자기 대화를 걸고, 내려가거나 다른
// 대화로 옮길 때 푼다. 사이드바는 주소(`/c/:id`)를 먼저 보고, 이 값은 주소에 채널이 없는 첫 화면(`/`)을 위한 것이다 —
// 첫 화면도 첫 채널의 입력창을 연다(`useDraftsPanel`).
let openDraftChannel: { slot: number; workspaceId: string; channelId: string } | null = null;

/** 이 입력창이 이 대화를 열어 두었다. 돌려준 함수로 푼다(그사이 다른 입력창이 걸었으면 건드리지 않는다). */
export function holdOpenDraftChannel(
  workspaceId: string,
  channelId: string,
  slot: number = getCurrentSlot()
): () => void {
  const held = { slot, workspaceId: workspaceId.toLowerCase(), channelId: channelId.toLowerCase() };
  openDraftChannel = held;
  emitDraftsChanged();
  return () => {
    if (openDraftChannel !== held) return;
    openDraftChannel = null;
    emitDraftsChanged();
  };
}

/** 이 워크스페이스에서 지금 입력창이 열어 둔 대화(소문자). 없으면 `null`. */
export function openDraftChannelId(
  workspaceId: string,
  slot: number = getCurrentSlot()
): string | null {
  if (
    openDraftChannel === null ||
    openDraftChannel.slot !== slot ||
    openDraftChannel.workspaceId !== workspaceId.toLowerCase()
  ) {
    return null;
  }
  return openDraftChannel.channelId;
}

/** 전환·로그아웃: 열어 둔 대화 표지를 비운다. */
export function clearOpenDraftChannel(): void {
  if (openDraftChannel === null) return;
  openDraftChannel = null;
  emitDraftsChanged();
}

/**
 * 초안 하나의 열쇠. 계정 칸마다 갈라 두어(ADR-0227 D3 · D5 · I-4) 같은 워크스페이스
 * id 를 쓰는 두 서버에서도 섞이지 않는다. 첫 칸은 앞 판 열쇠 그대로다(I-6).
 */
export function draftKey(
  workspaceId: string,
  channelId: string,
  slot: number = getCurrentSlot()
): string {
  return `${draftPrefix(slot)}${workspaceId.toLowerCase()}:${channelId.toLowerCase()}`;
}

/** 저장 열쇠에서 워크스페이스·채널을 푼다. 형식이 아니면 `null`. */
export function parseDraftKey(
  key: string,
  slot: number = getCurrentSlot()
): { workspaceId: string; channelId: string } | null {
  const prefix = draftPrefix(slot);
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const colon = rest.indexOf(":");
  if (colon <= 0 || colon === rest.length - 1) return null;
  const workspaceId = rest.slice(0, colon);
  const channelId = rest.slice(colon + 1);
  if (workspaceId === "" || channelId === "" || channelId.includes(":")) {
    return null;
  }
  return { workspaceId, channelId };
}

function readRaw(key: string): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(key);
  } catch {
    // 저장소가 막힌 환경(프라이빗 모드, 용량 초과, 임베디드 웹뷰 정책). 초안이
    // 살아남지 못할 뿐 입력은 그대로 동작한다 — 세션 저장소가 쓰는 규율과 같다.
    return null;
  }
}

// 로그아웃이 지운 뒤에는 다음 로그인까지 새로 쓰지 않는다 (#5799).
//
// 지우는 순간과 세션이 실제로 내려가는 순간 사이에 쓰는 손이 있다: 열려 있던 입력창은 내려가며 마지막 글을
// 남기고, 날아가던 전송은 내려갈 때와 늦게 실패할 때 「못 보낸 글」을 남긴다. 지우는 순서를 맞추는 것으로는
// 새 입력창·늦게 끝나는 요청이 생길 때마다 다시 깨진다. 그래서 문을 쓰는 쪽(이 저장소) 하나에 둔다: 이 파일의
// 모든 쓰기가 아래 `writeRaw`를 지나므로 여기서 막으면 초안·답글 초안·보내지 못한 글이 함께 지켜진다.
// 지우기(`null`)는 언제나 통한다. 닫는 것은 `closeDraftsForSignOut`, 여는 것은 `openDraftsForSignIn`이다.
//
// 닫힘 표지는 **탭 사이에 공유되는 값**이다(`localStorage`의 한 값). 로그아웃은 같은 기기의 다른 탭·창도 끝내고, 그쪽의
// 입력창도 내려가며 쓴다 — 탭마다 메모리 깃발이면 그 쓰기를 막지 못한다(이모티콘 기기 캐시의 세션 세대와 같은 이유,
// `features/expressions/disk/generation.ts`). 이 탭은 열린 순간의 표지를 들고 있고, 표지가 바뀌었으면 쓰지 않는다.
const SIGN_OUT_MARK_KEY = "momo.drafts.signed-out-mark.v1";

function signOutMarkKey(slot: number): string {
  return slotScopedName(SIGN_OUT_MARK_KEY, slot);
}

function readSignOutMark(slot: number): string | null {
  return readRaw(signOutMarkKey(slot));
}

/** 이 탭이 로그아웃했다: 공유 표지를 쓰지 못했어도 이 탭은 닫혀 있다(어떤 저장값과도 같지 않은 값). */
const CLOSED_HERE: unique symbol = Symbol("drafts-closed-here");
/** 칸마다 이 탭이 쓰기를 연 순간의 표지(모듈이 뜬 때·로그인한 때). 지금 표지와 다르면 그 뒤 어디선가 그 칸이 로그아웃했다. */
const openedMarks = new Map<number, string | null | typeof CLOSED_HERE>();
for (const slot of ACCOUNT_SLOTS) openedMarks.set(slot, readSignOutMark(slot));

function openedMarkFor(slot: number): string | null | typeof CLOSED_HERE {
  if (!openedMarks.has(slot)) openedMarks.set(slot, readSignOutMark(slot));
  return openedMarks.get(slot) ?? null;
}

/** 썼으면(지웠으면) 참. 로그아웃 뒤 닫힌 칸 · 저장소가 막힌 환경이면 거짓이다(#6804 - 보내기 줄은 남지 않은 글을 남았다고 믿지 않는다). */
function writeRaw(key: string, value: string | null, slot: number = getCurrentSlot()): boolean {
  if (value !== null && readSignOutMark(slot) !== openedMarkFor(slot)) return false;
  try {
    if (typeof localStorage === "undefined") return false;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    /* 위와 같다 */
    return false;
  }
}

function draftKeys(slot: number = getCurrentSlot()): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const prefix = draftPrefix(slot);
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key !== null && key.startsWith(prefix)) keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}

function threadDraftKeys(slot: number = getCurrentSlot()): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const prefix = threadDraftPrefix(slot);
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key !== null && key.startsWith(prefix)) keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}

function parse(raw: string | null): StoredDraft | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const { text, atMs, author, channelId } = value as Record<string, unknown>;
    if (typeof text !== "string" || text === "") return null;
    if (typeof atMs !== "number" || !Number.isFinite(atMs)) return null;
    const draft: StoredDraft = typeof author === "string" && author !== "" ? { text, atMs, author } : { text, atMs };
    if (typeof channelId === "string" && channelId !== "") draft.channelId = channelId;
    return draft;
  } catch {
    // 손으로 고쳐졌거나 옛 판이다. 읽을 수 없는 초안은 초안이 아니다.
    return null;
  }
}

// 누구의 초안인가 (#5799, ADR-0227 D5 · #6368). 토큰 만료로 나가면 초안은 남는다 — 같은 사람이 다시 들어와 이어 쓰게.
// 그래서 칸마다 초안·답글 초안에 쓴 사람을 적고, 읽을 때 그 칸의 지금 사람과 다르면 돌려주지 않으며, 같은 칸에 다른 사람이
// 로그인하면 그때 그 칸의 앞 사람 것만 지운다(`adoptDraftAuthor`). 다른 칸의 초안은 건드리지 않는다.
const draftAuthors = new Map<number, string>();

function draftAuthorFor(slot: number): string | null {
  const explicit = draftAuthors.get(slot);
  if (explicit !== undefined) return explicit;
  // 콜드 재시작·빠른 계정 전환 직후 복원이 끝나기 전에도, 장부에 정상 로그인("ok")으로 올라간
  // 칸의 작성자를 바로 알아 자기 초안을 놓치지 않는다. 만료("reauth")·로그아웃(없음)·제거 중은 null.
  const row = rowOf(getAccountLedger(), slot);
  if (row && !row.removing && row.state === "ok") return row.memberId.toLowerCase();
  return null;
}

function writtenBy(author: string | undefined, slot: number): boolean {
  return (author ?? null) === draftAuthorFor(slot);
}

function stamped(text: string, atMs: number, slot: number): StoredDraft {
  const author = draftAuthorFor(slot);
  return author === null ? { text, atMs } : { text, atMs, author };
}

/**
 * 이 채널의 초안. 없거나 시한이 지났으면 `""`.
 *
 * 시한이 지난 항목은 **읽는 김에 지운다**: 다음 읽기에서 같은 판정을 다시 하는
 * 것보다 싸고, 이 앱에 저장소 청소 타이머를 새로 들이지 않는 유일한 길이다.
 */
export function readDraft(
  workspaceId: string,
  channelId: string,
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): string {
  const key = draftKey(workspaceId, channelId, slot);
  const draft = parse(readRaw(key));
  if (draft === null) return "";
  if (nowMs - draft.atMs > DRAFT_TTL_MS) {
    writeRaw(key, null, slot);
    emitDraftsChanged();
    return "";
  }
  if (!writtenBy(draft.author, slot)) return "";
  return draft.text;
}

/**
 * 초안을 남긴다. 빈 글은 저장이 아니라 **삭제**다.
 *
 * 정원(`MAX_DRAFTS`)을 넘기면 가장 오래된 것부터 버린다. 지금 쓰는 초안은 방금
 * 손댄 것이라 언제나 살아남는다.
 */
export function writeDraft(
  workspaceId: string,
  channelId: string,
  text: string,
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): void {
  const key = draftKey(workspaceId, channelId, slot);
  // 키 모양이 든 글은 두지 않는다 (#2942 GC-1, brief §3.4 「비밀값은 draftStore에
  // 가지 않는다」). 초안은 이 기기의 로컬 저장소에 평문으로 남고, 그 글은 컴포저가
  // 어차피 보내지 않는 글이다. 입력마다 쓰는 길과 창을 닫을 때 쓰는 길이 모두
  // 이 함수를 지나므로 문은 여기 하나다.
  if (text === "" || containsSecretKey(text)) {
    writeRaw(key, null, slot);
    emitDraftsChanged();
    return;
  }
  writeRaw(key, JSON.stringify(stamped(text, nowMs, slot)), slot);
  pruneDrafts(nowMs, slot);
  emitDraftsChanged();
}

/** 보냈다. 화면에서 사라진 글은 저장소에서도 사라진다. */
export function clearDraft(
  workspaceId: string,
  channelId: string,
  slot: number = getCurrentSlot()
): void {
  writeRaw(draftKey(workspaceId, channelId, slot), null, slot);
  emitDraftsChanged();
}

/**
 * 같은 탭의 컴포저가 초안 저장소를 다시 읽게 하는 사건.
 * `storage` 이벤트는 다른 탭에만 뜨므로, 이 채널에 이미 마운트된 입력창은
 * 이 이름으로만 복원한다.
 */
export const COMPOSER_SEED_EVENT = "momo:composer-seed";

/**
 * 같은 탭의 초안 목록·사이드바 항법이 저장소 직접 쓰기(캡처 하네스)를
 * 다시 읽게 하는 사건. `storage` 는 다른 탭에만 뜬다.
 */
export const DRAFTS_CHANGED_EVENT = "momo:drafts-changed";

/**
 * 빈 입력창에만 심는다. 쓰다 만 글이 있으면 덮지 않고 false.
 * 저장과 사건을 한 함수에서 내는 이유는 저장만 하고 사건이 빠지면
 * 마운트된 컴포저가 초안을 영원히 못 보기 때문이다.
 */
export function seedComposerText(
  workspaceId: string,
  channelId: string,
  text: string,
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): boolean {
  if (text.trim() === "") return false;
  const existing = readDraft(workspaceId, channelId, nowMs, slot);
  if (existing.trim() !== "") return false;
  writeDraft(workspaceId, channelId, text, nowMs, slot);
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(COMPOSER_SEED_EVENT, {
        detail: { workspaceId, channelId, text, slot },
      })
    );
  }
  return true;
}

/**
 * 입력창에 부름(`@이름 `)을 남긴다. 빈 칸이면 그대로 심고, 쓰던 글이 있으면 지우지 않고 뒤에 잇는다.
 * 부르다 만 `@` 하나로 끝나면 그 자리에 채우고, 이미 부르고 있으면 그대로 둔다 (#8037).
 */
export function seedComposerMention(
  workspaceId: string,
  channelId: string,
  mention: string,
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): void {
  const existing = readDraft(workspaceId, channelId, nowMs, slot);
  if (existing.trim() === "") {
    seedComposerText(workspaceId, channelId, mention, nowMs, slot);
    return;
  }
  if (`${existing} `.includes(mention)) return;
  const kept = existing.replace(/(^|\s)@$/, "$1");
  const text = `${kept}${kept === "" || /\s$/.test(kept) ? "" : " "}${mention}`;
  writeDraft(workspaceId, channelId, text, nowMs, slot);
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(COMPOSER_SEED_EVENT, {
        detail: { workspaceId, channelId, text, slot, extends: existing },
      })
    );
  }
}

/**
 * 스레드 컴포저에 심는 사건 (#2948 GC-7 「운영자에게 부탁하기」).
 *
 * 스레드 초안은 저장소가 아니라 `ThreadComposer`의 지역 상태라, 심기는 마운트된
 * 입력창이 직접 받는다. 사건은 동기로 돈다: 받은 입력창이 `result`에 답을 적고,
 * 부른 쪽이 곧바로 읽는다. 받는 입력창이 없으면 `mounted=false`다.
 */
export const THREAD_COMPOSER_SEED_EVENT = "momo:thread-composer-seed";

export interface ThreadComposerSeed {
  rootId: string;
  text: string;
  result: { mounted: boolean; accepted: boolean };
}

/** 그 스레드의 입력창이 열려 있고 비어 있으면 심는다. 결과를 돌려준다. */
export function seedThreadComposerText(
  rootId: string,
  text: string
): ThreadComposerSeed["result"] {
  const detail: ThreadComposerSeed = { rootId, text, result: { mounted: false, accepted: false } };
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(THREAD_COMPOSER_SEED_EVENT, { detail }));
  }
  return detail.result;
}

// 스레드 답글 초안 (#3904). 스레드 컴포저는 입력마다 저장하지 않는다. 앱이 업데이트로
// **스스로 다시 실행**하기 직전(`features/updates/relaunchFlush.ts`)에만 이 자리에 내리고,
// 스레드를 다시 열 때 비어 있으면 복원한다. 채널 초안과 열쇠 머리를 달리 둬서
// 초안 목록(`listDrafts`)·사이드바가 이 항목을 채널 초안으로 읽지 않는다.
// 같은 수명 규칙을 따른다: 비밀 키 모양은 두지 않고, 30일이 지나면 읽을 때 버리고,
// 보내거나 로그아웃하면 지운다.
const THREAD_PREFIX_BASE = "momo.thread-draft.v1";

function threadDraftPrefix(slot: number = getCurrentSlot()): string {
  return `${slotScopedName(THREAD_PREFIX_BASE, slot)}:`;
}

export function threadDraftKey(
  workspaceId: string,
  rootId: string,
  slot: number = getCurrentSlot()
): string {
  return `${threadDraftPrefix(slot)}${workspaceId.toLowerCase()}:${rootId.toLowerCase()}`;
}

export function writeThreadDraft(
  workspaceId: string,
  rootId: string,
  text: string,
  nowMs: number = Date.now(),
  /** 이 답글 초안이 속한 대화. 적어 두면 그 대화에서 나갈 때 찾아 지운다(`threadDraftRootsInChannel`). */
  channelId?: string,
  slot: number = getCurrentSlot()
): void {
  const key = threadDraftKey(workspaceId, rootId, slot);
  if (text.trim() === "" || containsSecretKey(text)) {
    writeRaw(key, null, slot);
    return;
  }
  const draft = stamped(text, nowMs, slot);
  if (channelId !== undefined && channelId !== "") draft.channelId = channelId.toLowerCase();
  writeRaw(key, JSON.stringify(draft), slot);
}

/**
 * 이 대화의 답글 초안이 걸린 뿌리 글 id(소문자). 대화를 적어 둔 초안만 찾는다 - 적지 않은 옛 값은 대화를 알 수 없다. 작성자는 보지 않는다:
 * 1:1 대화에서 나갈 때 그 대화의 것을 지우는 데 쓴다(ADR-0177 증보 2026-11-14 D17, #5825).
 */
export function threadDraftRootsInChannel(
  workspaceId: string,
  channelId: string,
  slot: number = getCurrentSlot()
): string[] {
  const prefix = threadDraftKey(workspaceId, "", slot);
  const channel = channelId.toLowerCase();
  const roots: string[] = [];
  for (const key of threadDraftKeys(slot)) {
    if (!key.startsWith(prefix)) continue;
    const draft = parse(readRaw(key));
    if (draft?.channelId === channel) roots.push(key.slice(prefix.length));
  }
  return roots;
}

export function readThreadDraft(
  workspaceId: string,
  rootId: string,
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): string {
  const key = threadDraftKey(workspaceId, rootId, slot);
  const draft = parse(readRaw(key));
  if (draft === null) return "";
  if (nowMs - draft.atMs > DRAFT_TTL_MS) {
    writeRaw(key, null, slot);
    return "";
  }
  if (!writtenBy(draft.author, slot)) return "";
  return draft.text;
}

export function clearThreadDraft(
  workspaceId: string,
  rootId: string,
  slot: number = getCurrentSlot()
): void {
  writeRaw(threadDraftKey(workspaceId, rootId, slot), null, slot);
}

/** 한 계정 칸의 초안 · 답글 초안 · 보내지 못한 글만 지운다(ADR-0227 D5 · I-5, #6368). 다른 칸은 그대로다. */
export function clearSlotDrafts(slot: number, options: { forgetAuthor?: boolean } = {}): void {
  const floorHead = `${slot}:`;
  for (const key of [...leftChannelFloors.keys()]) {
    if (key.startsWith(floorHead)) leftChannelFloors.delete(key);
  }
  if (openDraftChannel?.slot === slot) openDraftChannel = null;
  if (options.forgetAuthor) draftAuthors.delete(slot);
  for (const key of draftKeys(slot)) writeRaw(key, null, slot);
  for (const key of threadDraftKeys(slot)) writeRaw(key, null, slot);
  for (const key of failedSendKeys(slot)) writeRaw(key, null, slot);
  emitDraftsChanged();
}

/** 로그아웃. 이 기기에 남은 초안과 보내지 못한 글을 전부 지운다. */
export function clearAllDrafts(): void {
  leftChannelFloors.clear();
  openDraftChannel = null;
  for (const slot of ACCOUNT_SLOTS) {
    for (const key of draftKeys(slot)) writeRaw(key, null, slot);
    for (const key of threadDraftKeys(slot)) writeRaw(key, null, slot);
    for (const key of failedSendKeys(slot)) writeRaw(key, null, slot);
  }
  emitDraftsChanged();
}

/**
 * 한 계정의 것만(ADR-0227 D5 · I-5, #6176 · #6368). 그 칸에서 해당 워크스페이스의 초안 · 답글 초안 · 보내지 못한 글을 지운다.
 * 다른 칸(다른 계정)의 것은 그대로 둔다.
 */
export function clearWorkspaceDrafts(
  workspaceId: string,
  slot: number = getCurrentSlot()
): void {
  const head = `${workspaceId.toLowerCase()}:`;
  const floorHead = `${slot}:${head}`;
  const owned = (key: string, prefix: string) => key.slice(prefix.length).startsWith(head);
  for (const key of draftKeys(slot)) if (owned(key, draftPrefix(slot))) writeRaw(key, null, slot);
  for (const key of threadDraftKeys(slot)) if (owned(key, threadDraftPrefix(slot))) writeRaw(key, null, slot);
  for (const key of failedSendKeys(slot)) if (owned(key, failedSendPrefix(slot))) writeRaw(key, null, slot);
  for (const key of [...leftChannelFloors.keys()]) if (key.startsWith(floorHead)) leftChannelFloors.delete(key);
  emitDraftsChanged();
}

/**
 * 로그아웃(#5799 · ADR-0227 D7 · #6368). 해당 칸의 초안을 지우고, 그 칸의 다음 로그인까지 쓰기를 막는다 — 내려가는 입력창의
 * 마지막 저장과 늦게 실패한 전송이 지운 자리를 되살리지 못하게. 다른 칸의 초안과 쓰기는 그대로다.
 */
export function closeDraftsForSignOut(slot: number = getCurrentSlot()): void {
  // 이 탭의 해당 칸은 공유 표지와 상관없이 닫는다: 표지를 못 써도 이 탭의 쓰기는 열린 채로 남지 않는다.
  openedMarks.set(slot, CLOSED_HERE);
  // 새 표지: 같은 기기의 다른 탭이 들고 있는 그 칸의 표지가 모두 낡는다. 저장소가 가득 차 못 쓰면 지운 뒤 한 번 더.
  const marked = writeSignOutMark(slot);
  clearSlotDrafts(slot, { forgetAuthor: true });
  if (!marked) writeSignOutMark(slot);
}

function writeSignOutMark(slot: number): boolean {
  try {
    localStorage.setItem(signOutMarkKey(slot), freshMark());
    return true;
  } catch {
    return false;
  }
}

/** 로그인·복원. 해당 칸의 초안 쓰기를 다시 열고 이 사람을 그 칸의 작성자로 든다(다른 칸은 건드리지 않는다). */
export function openDraftsForSignIn(
  memberId: string,
  slot: number = getCurrentSlot()
): void {
  openedMarks.set(slot, readSignOutMark(slot));
  adoptDraftAuthor(memberId, slot);
}

/**
 * 해당 칸의 작성자를 정한다(로그인·복원). **그 칸 안에서만** 다른 사람이 쓴 것(작성자를 모르는 값 포함)을 지운다 — 초안·답글
 * 초안·보내지 못한 글 모두. 같은 사람이면 그대로 남아 이어 쓰고, 다른 칸의 초안은 절대 지우지 않는다(ADR-0227 I-4, #6368).
 */
export function adoptDraftAuthor(
  memberId: string,
  slot: number = getCurrentSlot()
): void {
  const author = memberId.toLowerCase();
  draftAuthors.set(slot, author);
  let removed = false;
  for (const key of [...draftKeys(slot), ...threadDraftKeys(slot)]) {
    const draft = parse(readRaw(key));
    if (draft !== null && writtenBy(draft.author, slot)) continue;
    writeRaw(key, null, slot);
    removed = true;
  }
  for (const key of failedSendKeys(slot)) {
    const stored = parseFailedSend(readRaw(key));
    if (stored !== null && stored.row.authorMemberId.toLowerCase() === author) continue;
    writeRaw(key, null, slot);
    removed = true;
  }
  if (removed) emitDraftsChanged();
}

function freshMark(): string {
  try {
    const random = globalThis.crypto?.randomUUID?.();
    if (random !== undefined) return random;
  } catch {
    // 아래의 대체 값을 쓴다.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * 시한 지난 것과 정원을 넘긴 것을 버린다.
 *
 * 저장할 때만 돈다. 읽기는 자기 항목 하나만 판정하므로(위 `readDraft`) 채널을
 * 여는 일이 저장소 전체를 훑는 일이 되지 않는다.
 */
export function pruneDrafts(
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): void {
  const entries: { key: string; atMs: number }[] = [];
  let removed = false;
  for (const key of draftKeys(slot)) {
    const draft = parse(readRaw(key));
    if (draft === null || nowMs - draft.atMs > DRAFT_TTL_MS) {
      writeRaw(key, null, slot);
      removed = true;
      continue;
    }
    entries.push({ key, atMs: draft.atMs });
  }
  if (entries.length > MAX_DRAFTS) {
    entries.sort((a, b) => a.atMs - b.atMs);
    for (const entry of entries.slice(0, entries.length - MAX_DRAFTS)) {
      writeRaw(entry.key, null, slot);
      removed = true;
    }
  }
  if (removed) emitDraftsChanged();
}

/**
 * 이 칸에 살아 있는 초안. 시한이 지난 항목은 세지 않는다. 읽는 함수라
 * 저장소를 지우지 않는다(`useSyncExternalStore`의 스냅샷이 부수효과를 내면
 * 구독이 재귀한다). 청소는 `pruneDrafts`와 `readDraft`가 진다.
 */
export function listDrafts(
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): DraftRecord[] {
  const out: DraftRecord[] = [];
  for (const key of draftKeys(slot)) {
    const ids = parseDraftKey(key, slot);
    if (ids === null) continue;
    const draft = parse(readRaw(key));
    if (draft === null) continue;
    if (nowMs - draft.atMs > DRAFT_TTL_MS) continue;
    if (!writtenBy(draft.author, slot)) continue;
    out.push({
      key,
      workspaceId: ids.workspaceId,
      channelId: ids.channelId,
      text: draft.text,
      atMs: draft.atMs,
    });
  }
  out.sort((a, b) => b.atMs - a.atMs);
  return out;
}

/** 지금 워크스페이스의 초안만. 다른 워크스페이스·다른 칸의 글은 섞지 않는다. */
export function listWorkspaceDrafts(
  workspaceId: string,
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): DraftRecord[] {
  const needle = workspaceId.toLowerCase();
  return listDrafts(nowMs, slot).filter((draft) => draft.workspaceId === needle);
}

// =============================================================================
// 보내지 못한 글 (#5221, #5201 S-C 결정 ⑤).
//
// 보내다 실패한 글은 지금까지 메모리에만 있어서 채널을 옮기거나 새로고침하면 사라졌다. 쓰다 만 글과 같은 이유로
// (되돌릴 길이 없는 유일한 종류의 손실) 이 기기에 남겼다가 그 채널을 다시 열면 **실패 행으로** 돌려놓는다.
//
// 본문만 초안(`writeDraft`)으로 돌려놓지 않고 **행 전체**를 남기는 까닭: 「실패」는 서버가 못 받았다는 증명이
// 아니다(응답만 유실됐을 수 있다). 행을 그대로 두면 멱등 키가 살아남아 다시 보내도 서버가 중복을 막고, 서버가
// 이미 받은 글이면 채널을 열 때 확정 메시지와 만나 스스로 정리된다(`unsettledPending`). 본문만 초안으로 돌리면 새
// 키로 나가 같은 글이 두 번 보일 수 있다. 첨부·인용·모델 고르기도 행이 들고 있어 잃지 않는다.
//
// 저장 규칙은 초안과 같다(위 머리말): `localStorage`, 비밀 키 모양이 든 글은 두지 않고, 30일이 지나면 읽을 때 버리고,
// 최대 `MAX_FAILED_SENDS`개를 넘으면 오래된 것부터 버리고, 로그아웃(`clearAllDrafts`)이 함께 지운다. 한 행이
// 한 열쇠라 쓰기가 서로의 것을 덮지 않는다. 개인 에이전트를 부른 전송(호출 계획이 함수를 든다)은 남기지 않는다.
// =============================================================================

const FAILED_SEND_PREFIX_BASE = "momo.failed-send.v1";

function failedSendPrefix(slot: number = getCurrentSlot()): string {
  return `${slotScopedName(FAILED_SEND_PREFIX_BASE, slot)}:`;
}

/** 동시에 들고 있는 보내지 못한 글의 최대 개수. */
export const MAX_FAILED_SENDS = 50;

function failedSendKey(
  workspaceId: string,
  channelId: string,
  clientMsgId: string,
  slot: number = getCurrentSlot()
): string {
  return `${failedSendPrefix(slot)}${workspaceId.toLowerCase()}:${channelId.toLowerCase()}:${clientMsgId.toLowerCase()}`;
}

function failedSendKeys(slot: number = getCurrentSlot()): string[] {
  try {
    // 저장소가 없는 환경(ReferenceError)이나 막힌 환경은 아래 catch 가 같이 받는다.
    const prefix = failedSendPrefix(slot);
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key !== null && key.startsWith(prefix)) keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}

// 나간 대화(1:1 「대화 나가기」, #5825)는 나간 순간 이전의 글을 다시 적지 않는다. 정리(`forgetFailedSends`)가 돈 **뒤에** 보내는 중이던 글의
// 요청이 늦게 실패하면 그 글이 「못 보낸 글」로 되살아나, 다시 이어진 새 대화에 옛 글이 「서버가 받지 못했어요」로 선다. 이 파일의 쓰기 한 곳에서 막는다:
// 나간 순간의 시각을 기억해 그 대화의, 그 시각까지 **쓴** 글(`createdAtMs` - 같은 기기 시계)은 적지 않는다. 다시 이어진 뒤에 새로 쓴 글은 그 뒤라
// 평소처럼 남는다(폰 `failedSends.ts` 와 같은 모양). 로그아웃(`clearSlotDrafts`·`clearAllDrafts`)이 비운다.
const leftChannelFloors = new Map<string, number>();

function leftChannelKey(workspaceId: string, channelId: string, slot: number): string {
  return `${slot}:${workspaceId.toLowerCase()}:${channelId.toLowerCase()}`;
}

/** 이 대화에서 나갔다: `atMs` 까지 쓴 글은 이 기기에 못 보낸 글로 적지 않는다. */
export function blockFailedSendsBefore(
  workspaceId: string,
  channelId: string,
  atMs: number = Date.now(),
  slot: number = getCurrentSlot()
): void {
  const key = leftChannelKey(workspaceId, channelId, slot);
  leftChannelFloors.set(key, Math.max(leftChannelFloors.get(key) ?? 0, atMs));
}

/** 보내지 못한 글을 이 기기에 남긴다(이미 있으면 갱신). 키 모양이 든 글은 남기지 않고 있던 것도 지운다. */
export function rememberFailedSend(
  workspaceId: string,
  row: PendingMessage,
  kind: SendFailureKind | null,
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): void {
  const key = failedSendKey(workspaceId, row.channelId, row.clientMsgId, slot);
  if (containsSecretKey(row.body)) {
    writeRaw(key, null, slot);
    return;
  }
  // 그 칸의 지금 사람이 쓴 글만 남긴다: 앞 사람의 요청이 다음 사람이 들어온 뒤에 늦게 실패해도 그 글은 이 기기에 남지 않는다.
  const author = draftAuthorFor(slot);
  if (author !== null && row.authorMemberId.toLowerCase() !== author) return;
  const left = leftChannelFloors.get(leftChannelKey(workspaceId, row.channelId, slot));
  if (left !== undefined && row.createdAtMs <= left) return;
  writeRaw(key, serializeFailedSend(row, kind, nowMs), slot);
  pruneFailedSends(nowMs, slot);
}

/** 이 글은 끝났다(보냈다·지웠다·서버가 이미 받았다). 이 기기에서도 지운다. */
export function forgetFailedSend(
  workspaceId: string,
  channelId: string,
  clientMsgId: string,
  slot: number = getCurrentSlot()
): void {
  writeRaw(failedSendKey(workspaceId, channelId, clientMsgId, slot), null, slot);
}

/**
 * 이 채널에 남아 있는 보내지 못한 글, 보낸 순서대로. 시한이 지난 항목은 읽는 김에 지운다. 다른 사람이 쓴 글(작성자가
 * 다른 멤버)은 돌려주지 않는다: 같은 기기를 나눠 쓰는 두 계정이 서로의 글을 보지 않게 한다.
 */
export function readFailedSends(
  workspaceId: string,
  channelId: string,
  authorMemberId: string,
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): { row: PendingMessage; kind: SendFailureKind | null }[] {
  const prefix = failedSendKey(workspaceId, channelId, "", slot);
  const out: { row: PendingMessage; kind: SendFailureKind | null }[] = [];
  for (const key of failedSendKeys(slot)) {
    if (!key.startsWith(prefix)) continue;
    const stored = parseFailedSend(readRaw(key));
    if (stored === null || nowMs - stored.atMs > DRAFT_TTL_MS) {
      writeRaw(key, null, slot);
      continue;
    }
    if (stored.row.authorMemberId.toLowerCase() !== authorMemberId.toLowerCase()) continue;
    out.push({ row: stored.row, kind: stored.kind });
  }
  out.sort((a, b) => a.row.createdAtMs - b.row.createdAtMs);
  return out;
}

// ---- 보내기 줄의 저장소(#6804) -----------------------------------------------------------------------------------------------
//
// 스스로 다시 보내는 줄(코어 `sendQueueRunner.ts`)은 글을 **보낸 때부터** 이 기기에 남긴다. 한 건의 꼴은 위의 「보내지 못한 글」과 같고
// (`failedSendRecord.ts`, 보내기 줄 기록 `send`를 덧붙임), 규칙도 같다: 비밀 키 모양은 남기지 않고, 그 칸의 지금 사람이 쓴 글만, 나간 대화의
// 옛 글은 적지 않고, 30일 · 50개, 로그아웃이 지운다. 다른 점은 하나다: **남겼는지를 돌려준다.** 줄은 남은 글만 다른 창과 나눠 쓰고, 남지 않은 글은
// 그 창의 기억에서만 다시 보낸다.

/** 보내기 줄의 한 건을 읽는다. 없거나 읽을 수 없거나 시한이 지났으면 `null`. */
export function readStoredSend(
  workspaceId: string,
  channelId: string,
  clientMsgId: string,
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot()
): StoredFailedSend | null {
  const stored = parseFailedSend(readRaw(failedSendKey(workspaceId, channelId, clientMsgId, slot)));
  if (stored === null || nowMs - stored.atMs > DRAFT_TTL_MS) return null;
  return stored;
}

/**
 * 이 워크스페이스(`channelId`를 주면 그 대화만)에 남은 이 사람의 글, 보낸 순서대로. 보내기 줄 기록(`send`)을 그대로 돌려준다.
 * 시한이 지난 항목은 읽는 김에 지운다.
 */
export function readStoredSends(
  workspaceId: string,
  authorMemberId: string,
  nowMs: number = Date.now(),
  slot: number = getCurrentSlot(),
  channelId?: string
): StoredFailedSend[] {
  const prefix =
    channelId === undefined
      ? `${failedSendPrefix(slot)}${workspaceId.toLowerCase()}:`
      : failedSendKey(workspaceId, channelId, "", slot);
  const out: StoredFailedSend[] = [];
  for (const key of failedSendKeys(slot)) {
    if (!key.startsWith(prefix)) continue;
    const stored = parseFailedSend(readRaw(key));
    if (stored === null || nowMs - stored.atMs > DRAFT_TTL_MS) {
      writeRaw(key, null, slot);
      continue;
    }
    if (stored.row.authorMemberId.toLowerCase() !== authorMemberId.toLowerCase()) continue;
    out.push(stored);
  }
  out.sort((a, b) => a.row.createdAtMs - b.row.createdAtMs);
  return out;
}

/** 보내기 줄의 한 건을 남긴다(이미 있으면 덮는다). 남겼으면 참, 규칙에 걸렸거나 쓰지 못했으면 거짓. */
export function writeStoredSend(
  workspaceId: string,
  record: StoredFailedSend,
  slot: number = getCurrentSlot()
): boolean {
  const row = record.row;
  const key = failedSendKey(workspaceId, row.channelId, row.clientMsgId, slot);
  if (containsSecretKey(row.body)) {
    writeRaw(key, null, slot);
    return false;
  }
  const author = draftAuthorFor(slot);
  if (author !== null && row.authorMemberId.toLowerCase() !== author) return false;
  const left = leftChannelFloors.get(leftChannelKey(workspaceId, row.channelId, slot));
  if (left !== undefined && row.createdAtMs <= left) return false;
  if (!writeRaw(key, serializeFailedSend(row, record.kind, record.atMs, record.send), slot)) return false;
  pruneFailedSends(record.atMs, slot);
  return readRaw(key) !== null;
}

function pruneFailedSends(nowMs: number, slot: number = getCurrentSlot()): void {
  const entries: { key: string; atMs: number }[] = [];
  for (const key of failedSendKeys(slot)) {
    const stored = parseFailedSend(readRaw(key));
    if (stored === null || nowMs - stored.atMs > DRAFT_TTL_MS) {
      writeRaw(key, null, slot);
      continue;
    }
    entries.push({ key, atMs: stored.atMs });
  }
  if (entries.length <= MAX_FAILED_SENDS) return;
  entries.sort((a, b) => a.atMs - b.atMs);
  for (const entry of entries.slice(0, entries.length - MAX_FAILED_SENDS)) writeRaw(entry.key, null, slot);
}

subscribeAccountSwitch(() => {
  openDraftChannel = null;
  emitDraftsChanged();
});

subscribeAccountAdded(({ slot, memberId }) => {
  openDraftsForSignIn(memberId, slot);
});

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (
      event.key === null ||
      event.key.startsWith(`${PREFIX_BASE}:`) ||
      event.key.startsWith(`${PREFIX_BASE}.slot`)
    ) {
      emitDraftsChanged();
    }
  });
  // Same-tab writes that bypass `writeDraft` (캡처 하네스가 localStorage에
  // 직접 심는 경우). `storage` 사건은 다른 탭에만 뜬다.
  window.addEventListener(DRAFTS_CHANGED_EVENT, () => {
    emitDraftsChanged();
  });
}
