import type { PlainMessageKey } from "../../i18n/keys";
import type { MessengerMapSwitch } from "../messengerMap/switches";

// =============================================================================
// 앱 안 「업데이트 소식」 모델 (#4937, owner 10-31 · 글을 사전으로 옮김 #5054, owner 11-03).
//
// 업데이트마다 사용자에게 보이는 변화를 쉬운 말로 적은 **버전별 파일**(`notes/v*.ts`)을 앱에 묶어 넣는다. 서버에서 받아
// 오지 않는다. 이 파일은 그 파일들의 **모양**과, 두 가지 규칙을 코어 한 곳에 둔다.
//
//   1. 어느 소식이 어느 앱 버전에 붙는가 (`noteForPhoneBuild` · `noteForDesktopVersion`)
//   2. 업데이트 뒤 처음 열 때 보여 줄 것인가 (`shouldAnnounceNote`)
//
// ## 글은 사전에 산다 (#5054)
//
// 버전 파일에는 글이 없다. 번호·빌드·**사전 키 목록**만 있고, 글은 `i18n/catalogs/{ko-KR,en-US}/releaseNotes.json`의
// `releaseNotes.v<버전>.…` 키에 있다. 그래서 소식이 다른 모든 문구와 같은 길을 탄다: 언어를 더하는 흐름(ADR-0213 P2),
// 한국어·영어 빈칸 검사(`i18n:check`), 사전에 없는 언어의 영어 대체. 화면은 `messages.formatMessage(키)`로 읽고, 소식
// 쪽에 언어 갈래는 없다. 키 이름과 소식을 더하는 순서는 `notes/README.md`가 정본이다.
//
// ## 소식 하나는 서로 다른 두 번호에 붙는다
//
// 소식은 릴리스 버전(`0.1.41`, 서버·GitHub Release와 같은 번호)으로 이름 짓는다. 그런데 설치된 앱이 말하는 번호는
// 다르다. 데스크탑은 앱 버전(`0.1.41`, 다음 채널 빌드는 `0.1.0-next.N`)이고, 폰은 마케팅 버전이 `1.0`에서 움직이지
// 않아서 **빌드 번호**(`CFBundleVersion`, 예: 3058)만 앞으로 간다. 그래서 소식마다 두 앱의 「처음 이 릴리스를 담은
// 번호」를 적는다(`phoneBuild` · `desktopFrom`). 앱은 자기보다 새롭지 않은 소식 중 **가장 새 것**을 자기 소식으로
// 삼는다: 자기 번호의 소식이 아직 없는 새 빌드는 직전 소식을 한 번 보고, 그 뒤로는 더 새 소식이 생길 때까지 조용하다.
//
// 데스크탑은 번호 체계가 둘이다(`docs/RELEASING.md` 「데스크탑 next 채널과의 경계」): 증거·공개 빌드의 `0.1.41`과
// 다음 채널의 `0.1.0-next.N`. 둘은 semver로는 비교할 수 있지만 같은 줄 위의 숫자가 아니다(`0.1.0-next.12`가
// `0.1.41`보다 낮다). 그래서 **같은 채널끼리만** 견준다: 채널은 사전 릴리스 표지의 첫 토막(`next`)이고 없으면
// `release`다. 소식의 `desktopFrom`은 채널마다 하나씩 「처음 담은 버전」을 적는다. 다음 채널 빌드가 그 소식을 담게
// 되면 `0.1.0-next.N`을 더하는 것이 통합자의 일이다. 적지 않은 채널의 앱은 자동으로 아무것도 보지 않는다(닫힌 쪽으로 실패).
//
// ## 「본 적 있는지」는 소식의 버전으로 비교한다
//
// 기기에는 마지막으로 닫은 **소식의 버전**을 적는다(앱 버전이 아니다: 두 번호가 다르다). 지금 소식이 그것보다 새로울
// 때만 한 번 보인다. 적힌 값이 없거나 읽을 수 없으면 본 적 없음이다. 업데이트가 아니라 새로 깐 앱도 한 번 보게 되는
// 값싼 쪽을 택했다: 「처음 깐 앱은 조용히 현재로 표시한다」를 택하면 이 기능이 처음 들어가는 빌드를 받은 모두가
// 첫 소식을 놓친다(저장된 값이 아직 없는 것이 그들의 공통 상태다).
// =============================================================================

/** 소식이 말하는 화면. 웹 브라우저 탭은 데스크탑과 같은 화면이라 따로 두지 않는다. */
export type ReleaseNoteSurface = "phone" | "desktop";

export const RELEASE_NOTE_SURFACES: readonly ReleaseNoteSurface[] = ["phone", "desktop"];

/**
 * 화면이 이 이름들을 문자열로 다시 적지 않게 코어가 건넨다: 웹·폰의 직접 문구 장부(`direct-copy.mjs`)는 클라 소스의
 * 낱말 하나짜리 문자열을 문구로 세는데, 이것들은 문구가 아니라 이름이다.
 */
export const PHONE_SURFACE = "phone" as const satisfies ReleaseNoteSurface;
export const DESKTOP_SURFACE = "desktop" as const satisfies ReleaseNoteSurface;

/** 설정 안에서 소식을 읽는 곳의 이름: 웹 설정의 `?section=` 값이고, 폰 설정의 안쪽 장 이름이다. */
export const RELEASE_NOTES_SETTINGS_PAGE = "releaseNotes" as const;

/**
 * 소식 글의 사전 키. 값 없이 그대로 읽는 문구(`{count}` 같은 인자가 없는 것)만이고, 사전에 없는 키는 컴파일이 막는다:
 * 키 오타가 조용히 안전 문구(「Content is unavailable」)로 나가지 않는다.
 */
export type ReleaseNoteKey = PlainMessageKey;

export interface ReleaseNoteItem {
  /** 소식 안에서 유일한 이름. 영문 낱말로 시작하는 영숫자(`channelNotifications`). 화면의 key·testID가 쓰고, 키 이름의 한 토막이다. */
  id: string;
  /** 이 변화가 보이는 화면. 비어 있지 않다. */
  surfaces: readonly ReleaseNoteSurface[];
  /**
   * 업데이트 카드에서 이 줄에 설 그림의 이름(#8126). 피드의 `icons`로만 나가고, 받는 쪽이 아는 이름은 웹의 `CARD_CHANGE_ICONS`다
   * (어긋나면 `update-feed-notes.test.ts`가 잡는다). 적지 않으면 갈래의 기본 그림이다.
   */
  icon?: string;
  /** 한 줄 제목. 자동으로 뜨는 작은 창에는 이것만 나온다. */
  title: ReleaseNoteKey;
  /** 바뀐 점. 사용자에게 보이는 것만, 쉬운 말로. */
  changed: ReleaseNoteKey;
  /** 「이렇게 써 보세요」: 어디를 열고 무엇을 눌러 볼지. */
  tryIt: ReleaseNoteKey;
  /**
   * 이 변화의 갈래(#6083): 새로 생긴 것(`new`)인가, 있던 것을 고친 것(`fix`)인가. 첫 실행 창이 이 갈래로 묶어 보인다.
   * 적지 않으면 새로 생긴 것이다(그 전 소식 파일은 갈래가 없다).
   */
  kind?: ReleaseNoteItemKind;
  /**
   * 이 변화가 기대는 서버 스위치(ADR-0230 증보 2026-12-30, #8097). 하나라도 꺼진 서버에서는 에이전트에게 이 항목을 보이지
   * 않는다. 앱의 소식 화면은 읽지 않는다. 글에 「서버에서 켜 두어야 보여요」라고 쓴 항목이면 함께 적는다.
   */
  requires?: readonly MessengerMapSwitch[];
}

/** 소식 항목의 갈래. 첫 실행 창의 묶음 차례(새로 생긴 것 → 고친 것)이기도 하다. */
export const RELEASE_NOTE_ITEM_KINDS = ["new", "fix"] as const;
export type ReleaseNoteItemKind = (typeof RELEASE_NOTE_ITEM_KINDS)[number];

/** 항목의 갈래. 적지 않은 항목은 새로 생긴 것이다. */
export function itemKind(item: ReleaseNoteItem): ReleaseNoteItemKind {
  return item.kind ?? "new";
}

/** 「그 밖에 바뀐 점」의 한 주제 묶음: 주제 이름과 그 주제의 한 줄들. */
export interface ReleaseNoteOtherGroup {
  /** 소식 안에서 유일한 이름. 화면의 key·testID가 쓰고, 키 이름의 한 토막이다. */
  id: string;
  /** 주제 이름. 이 소식의 키이거나 공용 주제 이름(`releaseNotes.topic.*`)이다. */
  title: ReleaseNoteKey;
  /** 이 주제의 한 줄들, 1개 이상. 한 줄은 한 줄이다(줄바꿈 없이 짧게). 앞에 있는 것이 먼저 나온다. */
  lines: readonly ReleaseNoteKey[];
}

export interface ReleaseNote {
  /** 릴리스 버전(`0.1.41`). 소식의 이름이고, 기기에는 이 값을 「마지막으로 본 소식」으로 적는다. 사전 키 칸의 이름도 이것에서 나온다(`releaseNotes.v0141.`). */
  version: string;
  /** 공개일 `YYYY-MM-DD`. 화면은 이 글자를 그대로 보인다(시간대로 하루가 밀리지 않게). */
  releasedOn: string;
  /** 이 릴리스를 처음 담은 폰 빌드 번호(`CFBundleVersion`). 그 번호 이상의 폰이 이 소식을 자기 것으로 삼는다. */
  phoneBuild: number;
  /** 이 릴리스를 처음 담은 데스크탑 앱 버전, 채널(`release` · `next`)마다 하나. 같은 채널에서 그 버전 이상이면 이 소식이다. */
  desktopFrom: readonly string[];
  /** 한 문장 요약. 자동으로 뜨는 작은 창과 버전 목록이 보인다. */
  summary: ReleaseNoteKey;
  /** 핵심 변화, 1~8개. 앞에 있는 것이 더 중요하다. */
  items: readonly ReleaseNoteItem[];
  /**
   * 「그 밖에 바뀐 점」: 핵심 8개에 못 든 변화를 주제별 한 줄로. **비워 둘 수 있다**(`[]`: 화면에 이 칸이 아예 서지 않는다).
   * 주제의 순서는 이 배열의 순서다. 설정의 버전 상세에만 나오고, 첫 실행 자동 창에는 나오지 않는다.
   */
  others: readonly ReleaseNoteOtherGroup[];
}

/** 한 소식에 담을 수 있는 핵심 항목 수의 위쪽 끝(이슈 #4937 「5~8개 핵심」). */
export const MAX_RELEASE_NOTE_ITEMS = 8;

// ---- 버전 비교 ----------------------------------------------------------------------------------

interface ParsedVersion {
  core: readonly [number, number, number];
  /** 사전 릴리스 표지를 점으로 나눈 것. 없으면 정식 릴리스다. */
  pre: readonly string[] | null;
}

const VERSION_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseVersion(version: string): ParsedVersion | null {
  const match = VERSION_RE.exec(version.trim());
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] === undefined ? null : match[4].split("."),
  };
}

function compareParsed(a: ParsedVersion, b: ParsedVersion): number {
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (a.pre === null && b.pre === null) return 0;
  // 같은 번호에서는 사전 릴리스가 정식보다 낮다(`0.1.0-next.9` < `0.1.0`).
  if (a.pre === null) return 1;
  if (b.pre === null) return -1;
  const length = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < length; i += 1) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const difference = Number(x) - Number(y);
      if (difference !== 0) return difference < 0 ? -1 : 1;
    } else if (xNumeric) {
      return -1;
    } else if (yNumeric) {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** semver 순서. 둘 중 하나라도 버전이 아니면 `null`이다(0도 음수도 아니다: 모르는 채로 견주지 않는다). */
export function compareReleaseVersions(a: string, b: string): number | null {
  const left = parseVersion(a);
  const right = parseVersion(b);
  return left && right ? compareParsed(left, right) : null;
}

/** 사전 릴리스 표지의 첫 토막이 채널이다(`0.1.0-next.12` → `next`). 표지가 없으면 `release`. */
function channelOf(version: ParsedVersion): string {
  return version.pre === null ? "release" : version.pre[0];
}

// ---- 어느 소식이 어느 앱 버전에 붙는가 --------------------------------------------------------------

function newest(candidates: readonly ReleaseNote[]): ReleaseNote | null {
  let best: ReleaseNote | null = null;
  for (const note of candidates) {
    if (best === null || (compareReleaseVersions(note.version, best.version) ?? 0) > 0) best = note;
  }
  return best;
}

/**
 * 빌드 번호 글자(`"3058"`)나 숫자를 양의 정수로. 개발 빌드의 빈 값·`"1"` 같은 것은 어느 소식도 붙지 않게 그대로 둔다.
 * 같은 날 다시 올린 빌드는 점 하나가 더 붙는다(`"3080.1"`, `archive-release.sh --seq`): 앞의 날 번호만 견준다.
 */
function parsePhoneBuild(build: string | number | null | undefined): number | null {
  if (typeof build === "number") return Number.isInteger(build) && build > 0 ? build : null;
  if (typeof build !== "string") return null;
  const day = /^(\d+)(?:\.\d+)?$/.exec(build.trim())?.[1];
  return day !== undefined && Number(day) > 0 ? Number(day) : null;
}

/**
 * 이 폰 빌드의 소식: 처음 담은 빌드 번호가 자기 번호 이하인 소식 중 가장 새 것. 빌드를 읽지 못하면 `null`.
 * 배열 순서에 기대지 않는다(통합자가 파일을 아무 자리에나 더해도 맞는다).
 */
export function noteForPhoneBuild(
  notes: readonly ReleaseNote[],
  build: string | number | null | undefined,
): ReleaseNote | null {
  const number = parsePhoneBuild(build);
  if (number === null) return null;
  return newest(notes.filter((note) => note.phoneBuild <= number));
}

/**
 * 이 데스크탑 앱 버전의 소식: **같은 채널**에서 처음 담은 버전이 자기 버전 이하인 소식 중 가장 새 것. 버전을 읽지
 * 못하거나(브라우저 탭은 앱 버전이 없다) 그 채널을 담은 소식이 없으면 `null`.
 */
export function noteForDesktopVersion(
  notes: readonly ReleaseNote[],
  appVersion: string | null | undefined,
): ReleaseNote | null {
  const app = typeof appVersion === "string" ? parseVersion(appVersion) : null;
  if (app === null) return null;
  const channel = channelOf(app);
  return newest(
    notes.filter((note) =>
      note.desktopFrom.some((from) => {
        const first = parseVersion(from);
        return first !== null && channelOf(first) === channel && compareParsed(app, first) >= 0;
      }),
    ),
  );
}

// ---- 한 번만 보이기 -----------------------------------------------------------------------------

/**
 * 업데이트 뒤 처음 열 때 이 소식을 보일 것인가. 소식이 없으면 아니다. 마지막으로 본 소식이 없거나 읽을 수 없는 값이면
 * 본 적 없음이다. 지금 소식이 마지막으로 본 것보다 **새로울 때만** 참이다: 같은 소식은 다시 뜨지 않고, 앱을 낮춘 뒤
 * (옛 빌드)에도 조용하다.
 */
export function shouldAnnounceNote(note: ReleaseNote | null, lastSeenVersion: string | null | undefined): boolean {
  if (note === null) return false;
  if (typeof lastSeenVersion !== "string") return true;
  const order = compareReleaseVersions(note.version, lastSeenVersion);
  return order === null || order > 0;
}

// ---- 목록과 고르기 ------------------------------------------------------------------------------

/** 새 소식이 맨 위. 입력 순서에 기대지 않고, 버전이 아닌 값은 맨 뒤로 보낸다(그릴 수는 있게). */
export function listReleaseNotes(notes: readonly ReleaseNote[]): readonly ReleaseNote[] {
  return [...notes].sort((a, b) => {
    const left = parseVersion(a.version);
    const right = parseVersion(b.version);
    if (left && right) return compareParsed(right, left);
    if (left) return -1;
    if (right) return 1;
    return 0;
  });
}

export function findReleaseNote(notes: readonly ReleaseNote[], version: string): ReleaseNote | null {
  return notes.find((note) => note.version === version) ?? null;
}

/** 한 화면에 해당하는 항목만. 자동으로 뜨는 작은 창이 이 기기에서 보이는 변화만 말하게 한다. */
export function itemsForSurface(note: ReleaseNote, surface: ReleaseNoteSurface): readonly ReleaseNoteItem[] {
  return note.items.filter((item) => item.surfaces.includes(surface));
}

export const CARD_CHANGE_LINES = 3;
export const CARD_CHANGE_MAX_CHARS = 120;

/** The update card and the publisher use the same ordered desktop titles. */
export function desktopCardItems(note: ReleaseNote): readonly ReleaseNoteItem[] {
  return itemsForSurface(note, DESKTOP_SURFACE).slice(0, CARD_CHANGE_LINES);
}
