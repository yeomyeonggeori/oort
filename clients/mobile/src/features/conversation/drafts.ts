import {containsSecretKey} from '@momo/core/features/chat/secretKey';
import {useSyncExternalStore} from 'react';
import {NON_SECRET_KEYS, nonSecretStore} from '../../storage/kv';
import {getPersistedSession} from '../../storage/secureSession';

// =============================================================================
// 아직 보내지 않은 글은 사라지지 않는다 (감사 H-10)
//
// 폰은 뒤로가기가 대화 화면을 unmount(`shell/AppShell.tsx:186`)하므로
// 초안이 `Composer.tsx:94` 인메모리 상태에만 있으면 왼쪽 가장자리를 한 번 쓸어도
// 쓰던 글이 유실된다. 웹보다 손실 빈도가 크므로 초안을 영속 저장소로 분리한다.
//
// ## 어디에 두는가 — 그리고 왜 MMKV 인가
//
// `storage/kv.ts`(MMKV). 이유는 그 파일이 존재하는 이유와 같다: **동기로
// 읽힌다.** 컴포저의 첫 렌더가 초안을 이미 들고 있어야 하고(한 프레임 뒤에
// 채워 넣는 것은 「글이 잠깐 사라졌다 돌아오는」 화면이다), 비동기 저장소로는
// 그 성질을 살 수 없다. 토큰이 아닌 값만 들어가는 자리라는 것도 kv.ts 가 이미
// 못박아 두었다.
//
// ## 언제 쓰는가 — **키를 누를 때마다**
//
// 「나갈 때 저장」이 싸 보이지만 폰에서 틀린다. 이 앱이 화면을 잃는 길은 뒤로
// 가기 하나가 아니다: 홈으로 나가면 iOS 가 언제든 프로세스를 죽일 수 있고, 그
// 경우 나갈 때 돌 코드는 없다. 키스트로크마다 쓰면 **잃는 경로 자체가 없어진다**
// — 나가는 길을 하나씩 막는 대신.
//
// 컴포저의 규율(`Composer.tsx` 머리말: 값은 SYNCHRONOUS)과 충돌하지 않는다.
// 저장은 「값이 쓰인 **뒤에**, 별개의 레일에서」 일어나고, 이것은 「작성 중」
// 신호가 이미 지키고 있는 그 계약이다. 값에 대해 아무것도 결정하지 않고,
// 기다려지지도 않는다.
//
// **값은 얼마인가 (실측).** 한 글자마다 지도 전체를 파싱하고 다시 쓴다. 상한
// (`DRAFT_LIMIT` 20개 × 400자)까지 채운 지도는 25KB 이고, 그 `JSON.parse` +
// 수정 + `JSON.stringify` 가 **15.2µs** 다(node, 2000회 평균). MMKV 의 `set` 은
// mmap 쓰기라 같은 자릿수다. 같은 키스트로크가 이미 하고 있는 일 — 60명 명부
// 재필터 + 3회 `setState` — 보다 싸고, 그쪽은 실기기에서 조합을 안 깨는 것이
// 측정돼 있다. 캐시를 두지 않는 이유가 그것이다: 캐시는 「누가 또 이 키를
// 쓰는가」라는 질문을 만드는데, 그 질문의 값이 15µs 보다 크다.
//
// ## 수명 — 보낼 때까지. 다만 영원은 아니다
//
// 초안은 **보내면 지워진다.** 그 외에는 남는다 — 「3일 지났으니 지웠습니다」는
// 사람이 부탁한 적 없는 청소다. 그러나 MMKV 에는 만료가 없고 채널 수에는 상한이
// 없으므로, 지도가 무한히 자라는 것도 정직하지 않다. 두 가지로 막는다:
//
//   `DRAFT_TTL_MS`    마지막으로 손댄 지 30일. 한 달 전에 쓰다 만 한 줄을
//                     복원하는 것은 보존이 아니라 놀람이다.
//   `DRAFT_LIMIT`     최근 20개. 넘으면 **가장 오래된 것부터** 버린다. 사람마다 센다(#4289): 한 폰에 로그인이 여럿이어도
//                     한 계정에서 쓰는 글이 다른 계정에서 쓰던 글을 밀어내지 않는다.
//
// 두 값 다 「사람이 실제로 돌아올 대화」보다 넉넉하고, 「이 지도가 커져서 문제가
// 되는」 크기보다는 훨씬 작다. 청소는 **쓸 때** 일어난다 — 앱 시작에 훑는 패스를
// 따로 두면 아무도 초안을 쓰지 않는 실행에서도 디스크를 건드린다.
//
// ## 왜 키 하나에 지도인가 (채널마다 키가 아니라)
//
// `NON_SECRET_KEYS` 는 **허용 목록**이다(kv.ts 머리말: 거부 목록은 예상 못 한
// 이름에 지는 모양이다). 채널마다 키를 만들면 그 목록이 접두사 규칙으로 바뀌고,
// 규칙은 목록이 아니다. 그리고 위의 청소 규칙은 「전부를 한 번에 볼 수 있을 것」을
// 요구하는데, 이 앱이 쓰는 저장소 이음매(`NonSecretStore`)에는 키를 열거하는
// 길이 없다 — 지도 하나면 그 질문이 애초에 생기지 않는다.
// =============================================================================

/** 마지막으로 손댄 지 이만큼 지난 초안은 복원하지 않는다. */
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 한 사람이 동시에 들고 있는 초안 수의 상한. 넘으면 오래된 것부터 버린다. */
export const DRAFT_LIMIT = 20;

/** 한 자리의 초안. */
export interface Draft {
  body: string;
  /** 마지막으로 글자가 바뀐 시각. 청소는 이 값만 본다. */
  savedAtMs: number;
  /** 쓴 사람(멤버 id, 소문자). 없으면 작성자를 모르는 값이다(아래 「누구의 초안인가」). */
  author?: string;
  /**
   * 이 초안이 속한 대화(채널 id, 소문자). 스레드 초안의 열쇠(`thread:<뿌리 id>`)는 채널을 안 싣는데, 대화 나가기(#5826 · 증보 D17)가 그 대화의
   * 스레드 초안을 열쇠만으로 다 찾아 지워야 해서 적는다. 없으면(이 칸 전에 저장된 값) 채널을 모르는 초안이다.
   */
  channelId?: string;
}

// 누구의 초안인가 (#5799, 웹 `chat/draftStore.ts`의 같은 규칙). 토큰 만료로 나가면 초안은 남는다 — 같은 사람이 다시 들어와 이어 쓰게.
// 그래서 쓴 사람을 적고, 읽을 때 지금 사람과 다르면 돌려주지 않으며, 세션이 설 때 이 폰에 없는 사람의 것을 지운다(`keepOnlyDraftsOf`).
// 작성자를 모르는 값(이 규칙 전에 저장된 것)은 누구의 것으로도 치지 않는다 — 한 번의 초안 손실보다 다른 사람에게 보이는 쪽이 크다.
//
// 지금 사람은 세션 저장소가 든 사람이다. 폰은 키를 누를 때만 적고(머리말) 그때는 언제나 세션이 서 있다. 그리고 입력창의 첫 렌더가
// 초안을 읽는 순간에 이미 그 사람이 들어 있다 — 세션 provider 의 효과는 그보다 늦게 돈다.
function currentAuthor(): string | null {
  return getPersistedSession()?.member.id.toLowerCase() ?? null;
}

function writtenByNow(author: string | undefined): boolean {
  return (author ?? null) === currentAuthor();
}

type DraftMap = Readonly<Record<string, Draft>>;

/**
 * 초안이 붙는 자리의 이름.
 *
 * 채널과 스레드를 **다른 이름 공간**에 둔다: 스레드 루트의 id 는 메시지 id 이고
 * 채널 id 와 같은 값일 수 없지만, 그것은 서버 계약의 성질이지 이 파일이 기댈
 * 사실이 아니다. 접두사를 붙이는 값은 0 이고, 안 붙였을 때의 비용은 채널 초안이
 * 스레드 답글로 되살아나는 것이다.
 */
export function channelDraftKey(channelId: string): string {
  return `channel:${channelId}`;
}

export function threadDraftKey(rootId: string): string {
  return `thread:${rootId}`;
}

/**
 * 지도에서 살아남을 것만 고른다. 순수 함수 — 입력을 바꾸지 않는다.
 *
 * 빈 글은 초안이 아니다: 사람이 쓰던 것을 다 지웠으면 그것은 「빈 초안을
 * 저장해 달라」가 아니라 「이제 없다」이다.
 */
export function pruneDrafts(map: DraftMap, nowMs: number): DraftMap {
  const alive = Object.entries(map).filter(
    ([, draft]) =>
      draft.body !== '' && nowMs - draft.savedAtMs < DRAFT_TTL_MS,
  );
  // 최근 것부터. 사람마다 `DRAFT_LIMIT` 을 넘는 꼬리를 버린다.
  alive.sort((a, b) => b[1].savedAtMs - a[1].savedAtMs);
  const held = new Map<string | undefined, number>();
  return Object.fromEntries(
    alive.filter(([, {author}]) => {
      const count = (held.get(author) ?? 0) + 1;
      held.set(author, count);
      return count <= DRAFT_LIMIT;
    }),
  );
}

/**
 * 저장된 지도. 깨진 JSON 은 **빈 지도로 읽는다** — 초안 하나 때문에 앱이 죽는
 * 것은 초안을 잃는 것보다 나쁘다.
 */
export function readDrafts(): DraftMap {
  const raw = nonSecretStore().getString(NON_SECRET_KEYS.composerDrafts);
  if (raw === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return {};
    const out: Record<string, Draft> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      // 모양을 확인하고 담는다. 옛 판이나 손으로 고쳐진 값이 `body.length` 에서
      // 터지게 두지 않는다.
      if (value === null || typeof value !== 'object') continue;
      const {body, savedAtMs, author, channelId} = value as {
        body?: unknown;
        savedAtMs?: unknown;
        author?: unknown;
        channelId?: unknown;
      };
      if (typeof body !== 'string' || typeof savedAtMs !== 'number') continue;
      out[key] = {
        body,
        savedAtMs,
        ...(typeof author === 'string' && author !== '' ? {author} : null),
        ...(typeof channelId === 'string' && channelId !== '' ? {channelId} : null),
      };
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 한 자리의 초안 글. 없거나 수명이 지났으면 빈 문자열.
 *
 * 수명 판정을 **읽을 때도** 하는 이유: 청소는 쓸 때 일어나므로, 오래 안 쓴 기기의
 * 지도에는 만료된 항목이 남아 있을 수 있다. 남아 있는 것과 복원되는 것은 다르다.
 */
export function readDraft(key: string, nowMs: number = Date.now()): string {
  const draft = readDrafts()[key];
  if (draft === undefined) return '';
  if (nowMs - draft.savedAtMs >= DRAFT_TTL_MS) return '';
  if (!writtenByNow(draft.author)) return '';
  return draft.body;
}

/** 지도를 통째로 쓴다. 비었으면 키 자체를 지운다. */
function writeDrafts(map: DraftMap): void {
  const store = nonSecretStore();
  if (Object.keys(map).length === 0) {
    store.remove(NON_SECRET_KEYS.composerDrafts);
    return;
  }
  store.set(NON_SECRET_KEYS.composerDrafts, JSON.stringify(map));
}

/**
 * 이 자리의 초안을 적어 둔다. 빈 글이면 지우는 것과 같다.
 *
 * 키스트로크마다 불린다 (머리말). 값에 대해 아무것도 결정하지 않고, 던지지
 * 않는다 — 저장이 실패했다고 사람이 치던 글자가 사라지면 안 된다.
 */
export function saveDraft(
  key: string,
  body: string,
  nowMs: number = Date.now(),
  /** 이 초안이 속한 대화. 스레드 초안이 채널을 들고 있게 한다(`Draft.channelId`). 생략하면 그 자리에 이미 적힌 값을 이어 간다. */
  channelId?: string,
): void {
  // API 키 모양이 든 글은 저장소에 남기지 않는다 (#2945 GC-4, 웹 `draftStore.ts`
  // #2942와 같은 문). 이 저장소는 `NON_SECRET_KEYS` — 이름 그대로 비밀이 아닌 것만
  // 담는 평문 MMKV이고, 그 글은 컴포저가 어차피 보내지 않는 글이다. 화면의 글은
  // 그대로 두므로 사람은 키만 빼고 이어 쓸 수 있다.
  if (containsSecretKey(body)) {
    clearDraft(key, nowMs);
    return;
  }
  try {
    const author = currentAuthor();
    const all = readDrafts();
    const channel = (channelId ?? all[key]?.channelId)?.toLowerCase();
    const next = pruneDrafts(
      {
        ...all,
        [key]: {
          body,
          savedAtMs: nowMs,
          ...(author === null ? null : {author}),
          ...(channel === undefined ? null : {channelId: channel}),
        },
      },
      nowMs,
    );
    writeDrafts(next);
    notifyChange();
  } catch {
    // 저장소가 답하지 않는다. 화면에는 여전히 사람이 친 글이 있고, 이 함수가
    // 할 수 있는 최선은 그 글을 방해하지 않는 것이다.
  }
}

// -----------------------------------------------------------------------------
// 밖에서 심는 글 (#5171)
//
// 승인 카드의 「다시 요청」은 입력창에 초안을 **넣을 뿐 보내지 않는다**(웹 `seedComposerText` 와 같은 규칙: 멘션 한 줄이라도
// 사람의 이름으로 나가는 메시지이고, 보내기 전에 한 줄을 덧붙일 수 있어야 한다). 입력창은 첫 렌더와 `draftKey` 가 바뀔 때만
// 저장소를 읽으므로, 이미 마운트된 입력창에는 저장만 해서는 닿지 않는다 — 저장과 알림을 한 함수에서 낸다.
//
// 어느 입력창에 넣는가는 부른 쪽의 몫이다: 카드가 선 **그 화면의** 입력창이어야 한다(스레드 화면이면 스레드의 `threadDraftKey`,
// 채널·DM 이면 `channelDraftKey`). 눈에 안 보이는 입력창에 글을 넣는 동작은 결과가 화면 밖에 떨어지는 행동이다.
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// 입력창에 쓰던 글이 있나 (#6838)
//
// 보내지 못한 글의 연필(「입력창으로」)은 입력창에 쓰던 글이 있으면 덮지 않고 흐려진다. 입력창의 글은 키를 누를 때마다 이 저장소에 적히므로
// (머리말), 그 적기를 듣고 「비었나」만 읽는다 — 빈 ↔ 찬 사이가 바뀔 때만 다시 그린다.
// -----------------------------------------------------------------------------

const changeListeners = new Set<() => void>();

function notifyChange(): void {
  for (const listener of [...changeListeners]) listener();
}

function subscribeChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/** 이 자리의 입력창에 쓰던 글이 있나(공백뿐이면 없다). */
export function useDraftFilled(key: string | undefined): boolean {
  return useSyncExternalStore(
    subscribeChange,
    () => key !== undefined && readDraft(key).trim() !== '',
    () => false,
  );
}

/** 이 자리에 쓰던 글. 잠긴 칸이 「보내지 못한 글」로 세운다(ADR-0241 D6). */
export function useDraftBody(key: string): string {
  return useSyncExternalStore(subscribeChange, () => readDraft(key), () => '');
}

/** 마운트된 입력창이 심기를 받는다. 비어 있어서 받았으면 `true`, 쓰던 글이 있어서 거절했으면 `false`. */
type SeedListener = (text: string) => boolean;

const seedListeners = new Map<string, Set<SeedListener>>();

/** 이 자리의 입력창이 밖에서 심는 글을 듣는다. 반환값은 멈추는 함수다. */
export function subscribeDraftSeed(
  key: string,
  listener: SeedListener,
): () => void {
  let listeners = seedListeners.get(key);
  if (listeners === undefined) {
    listeners = new Set();
    seedListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = seedListeners.get(key);
    if (current === undefined) return;
    current.delete(listener);
    if (current.size === 0) seedListeners.delete(key);
  };
}

/**
 * 빈 입력창에만 심는다. 쓰다 만 글이 있으면 덮지 않고 `false`다(사람의 글이 먼저다). 이 자리에 마운트된 입력창이 있으면 그
 * 입력창의 글이 사실이고(저장소는 키 모양이 든 글을 적지 않는다), 없으면 저장된 초안이 사실이다. 받았으면 저장한다 — 입력창이
 * 꺼져 있어도 다음에 열 때 그 자리에 있다.
 */
export function seedDraft(
  key: string,
  text: string,
  nowMs: number = Date.now(),
  channelId?: string,
): boolean {
  if (text.trim() === '') return false;
  const mounted = [...(seedListeners.get(key) ?? [])];
  const accepted =
    mounted.length > 0
      ? mounted.map(listener => listener(text)).some(Boolean)
      : readDraft(key, nowMs).trim() === '';
  if (accepted) saveDraft(key, text, nowMs, channelId);
  return accepted;
}

/** 보냈다. 이 자리의 초안은 이제 없다. */
export function clearDraft(key: string, nowMs: number = Date.now()): void {
  try {
    const map = {...readDrafts()};
    if (!(key in map)) return;
    delete map[key];
    writeDrafts(pruneDrafts(map, nowMs));
    notifyChange();
  } catch {
    // 위와 같다.
  }
}

/**
 * 이 대화에 속한 초안을 **열쇠로 다** 지운다(대화 나가기, #5826). 채널 초안(`channel:<id>`)과 채널을 적어 둔 스레드 초안(`Draft.channelId`)이 대상이고,
 * 다른 대화의 것은 그대로다. 지운 열쇠를 돌려준다.
 */
export function clearDraftsOfChannel(channelId: string, nowMs: number = Date.now()): string[] {
  try {
    const wanted = channelId.toLowerCase();
    const map = {...readDrafts()};
    const gone = Object.keys(map).filter(
      key => key === channelDraftKey(channelId) || map[key].channelId === wanted,
    );
    if (gone.length === 0) return [];
    for (const key of gone) delete map[key];
    writeDrafts(pruneDrafts(map, nowMs));
    return gone;
  } catch {
    return [];
  }
}

function keepDrafts(stays: (author: string | undefined) => boolean): void {
  try {
    const map = readDrafts();
    const kept = Object.fromEntries(Object.entries(map).filter(([, draft]) => stays(draft.author)));
    if (Object.keys(kept).length !== Object.keys(map).length) writeDrafts(kept);
  } catch {
    // 위와 같다. 읽을 때도 거르므로(`readDraft`) 다른 사람에게 보이지는 않는다.
  }
}

/**
 * 세션이 섰다(#5799). 이 폰에 로그인된 사람들(`memberIds`, #4289)이 쓴 초안만 남기고 다른 사람의 것(작성자를 모르는 값 포함)은 지운다. 로그인이 끝나
 * 기다리는 사람도 그 가운데 하나다: 다시 들어오면 그대로 이어 쓴다.
 */
export function keepOnlyDraftsOf(memberIds: readonly string[]): void {
  const here = new Set(memberIds.map(id => id.toLowerCase()));
  keepDrafts(author => author !== undefined && here.has(author));
}

/** 이 사람이 이 폰에서 나갔고 다른 계정은 남는다: 그 사람의 초안만 지운다(#4289). 마지막 사람이면 `clearAllDrafts` 다. */
export function forgetDraftsOf(memberId: string): void {
  const leaving = memberId.toLowerCase();
  keepDrafts(author => author !== undefined && author !== leaving);
}

/**
 * 로그아웃했다. 이 기기에 남은 초안은 **전부** 없다 (U4-6 리뷰 H-2).
 *
 * ## 왜 이것이 수명 규칙의 예외가 아닌가
 *
 * 이 파일의 머리말은 「초안은 보낼 때까지 남는다, 청소는 부탁받은 적 없다」고
 * 적는다. 로그아웃은 그 규칙의 예외가 아니라 **부탁받은 청소**다: 로그아웃은
 * 「이 기기에서 내 흔적을 지운다」는 요청이고, 쓰다 만 글은 그 흔적 중에서도
 * 가장 사적인 축이다 — 보낸 메시지는 지워도 원장에 남지만, 안 보낸 글은 어디에도
 * 없고 그래서 **이 기기에만** 있다. 다음 사람이 로그인해서 그 사람의 대화를 열면
 * 앞사람이 쓰다 만 문장이 입력창에 복원된다.
 *
 * 웹이 같은 판단을 먼저 랜딩했다(`clients/web/src/app/session.tsx` — 세션 기록과
 * 같은 저장소에 사는 이상 같은 순간에 사라져야 한다). 폰은 저장소가 더 나쁘다:
 * MMKV 는 앱이 지워질 때까지 살고, 키체인의 세션과 달리 만료도 없다.
 *
 * 지도를 통째로 지운다. 키를 하나씩 도는 것이 아니라 키 자체를 없애는 이유는
 * `writeDrafts` 가 이미 그렇게 하고, 「비었으면 키를 지운다」가 이 저장소에 대한
 * 이 파일의 계약이기 때문이다.
 */
export function clearAllDrafts(): void {
  try {
    nonSecretStore().remove(NON_SECRET_KEYS.composerDrafts);
  } catch {
    // 저장이 실패해도 사람이 치던 글자를 방해하지 않는 것과 같은 규율이다.
    // 다만 여기서 실패하면 초안이 남는다 — 그것을 조용히 넘기는 대신 무엇이
    // 남는지는 위 주석이 말하고, 저장소가 답하지 않는 상황에서 이 함수가 더
    // 할 수 있는 일은 없다(로그아웃 자체는 이미 진행됐다).
  }
}
