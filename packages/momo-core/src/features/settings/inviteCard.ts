import type { LocaleService } from "../../i18n/context";
import { calendarDayFromMs } from "../../lib/calendar";
import type { IssuedInvite } from "./inviteShare";

// =============================================================================
// 메신저가 그릴 초대 카드를 보내기 전에 보여 준다 (ADR-0243 D13, #4253).
//
// 카드는 서버가 그린다(`momo-server/src/routes/join_page/{view,words,markup}.rs`). 여기 있는 것은 그 규칙의 사본이다: 같은 이름
// 다듬기, 같은 날, 같은 말. 말은 일곱 사전의 `settings.invite.card*`이고 시험이 서버의 문장을 글자 그대로 붙든다. 자기 이름이
// 나가는 것을 알고 보내게 하는 미리보기라서, 서버가 말하지 않을 것을 여기서 말하면 안 된다.
// =============================================================================

export interface InviteCardPreview {
  title: string;
  description: string;
  /** 그림 속 코메토의 말: 한국어 · 영어 · 없음. */
  picture: "ko" | "en" | "any";
}

export function inviteCardPreview(
  { workspaceName, makerName, issued }: { workspaceName: string; makerName: string; issued: IssuedInvite },
  formatMessage: LocaleService["formatMessage"]
): InviteCardPreview {
  const workspace = shownInviteName(workspaceName);
  const maker = shownInviteName(makerName);
  const short = formatMessage("settings.invite.cardShort");
  const { voice, invite } = issued;
  // 언어를 모르는 카드는 이름만 부르고 나머지를 두 언어로 말한다. 일곱 사전에 같은 글이 있다.
  if (voice === null) return { title: workspace, description: formatMessage("settings.invite.cardShortAny"), picture: "any" };
  const { month, day } = calendarDayFromMs(invite.expiresAtMs, voice.timeZone);
  return {
    title: formatMessage("settings.invite.cardTitle", { workspace }),
    description:
      maker === ""
        ? short
        : formatMessage("settings.invite.cardFrom", {
            maker,
            day: formatMessage("settings.invite.cardDay", { month: String(month), day: String(day) }),
            people: formatMessage("settings.invite.cardPeople", { count: invite.maxUses }),
          }),
    picture: voice.locale === "ko-KR" ? "ko" : voice.locale === "en-US" ? "en" : "any",
  };
}

// ---- 이름 --------------------------------------------------------------------

/** 읽는 사람이 한 글자로 보는 것의 수. */
const NAME_LONGEST = 40;
/** 그 한 글자가 가질 수 있는 코드 포인트의 수. 글자 하나에 부호를 백 개 얹은 이름을 자른다. */
const ONE_CHARACTER_LONGEST = 16;

const JOINER = "\u200D";
const AS_PICTURE = "\uFE0F";
const BLANK_BRAILLE = "\u2800";
const SPACE = /^[\t-\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]$/;
const SKIN_TONE = /^[\u{1F3FB}-\u{1F3FF}]$/u;
const FLAG_LETTER = /^[\u{1F1E6}-\u{1F1FF}]$/u;

interface Categories {
  unseen: RegExp;
  picture: RegExp;
  mark: RegExp;
}
let made: Categories | null | undefined;
/** 유니코드 속성은 처음 쓸 때 만든다(`design/fontName.ts`와 같은 까닭). 모르는 엔진에서는 아래의 손으로 적은 것만 지운다. */
function categories(): Categories | null {
  if (made === undefined) {
    try {
      made = {
        unseen: new RegExp("^[\\p{Cc}\\p{Cf}]$", "u"),
        picture: new RegExp("^\\p{So}$", "u"),
        mark: new RegExp("^\\p{M}$", "u"),
      };
    } catch {
      made = null;
    }
  }
  return made;
}

/** `momo-wire`의 `is_unsafe_char` 가운데 제어 글자와 서식 글자(`Cc` · `Cf`)가 아닌 것: 코드 포인트의 처음과 끝. */
const UNSEEN: readonly (readonly [first: number, last: number])[] = [
  [0x034f, 0x034f],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff0, 0xfffb],
  [0xe0000, 0xe0fff],
];

function isUnseen(c: string): boolean {
  const at = c.codePointAt(0) ?? 0;
  return UNSEEN.some(([first, last]) => first <= at && at <= last) || (categories()?.unseen.test(c) ?? false);
}
const isPicture = (c: string | undefined) => c !== undefined && c !== BLANK_BRAILLE && (categories()?.picture.test(c) ?? false);

/** `shown`의 마지막 글자에 `c`가 붙어 한 글자로 보이는가(UAX #29 가운데 이름에서 만나는 것). */
function goesWith(shown: readonly string[], c: string): boolean {
  const before = shown[shown.length - 1];
  if (before === undefined) return false;
  if (categories()?.mark.test(c) || c === JOINER || c === AS_PICTURE || SKIN_TONE.test(c) || before === JOINER) return true;
  if (FLAG_LETTER.test(c)) {
    let flags = 0;
    while (flags < shown.length && FLAG_LETTER.test(shown[shown.length - 1 - flags])) flags += 1;
    return flags % 2 === 1;
  }
  const [a, b] = [jamo(before), jamo(c)];
  return (
    (a === "lead" && b !== null && b !== "tail") ||
    ((a === "vowel" || a === "open") && (b === "vowel" || b === "tail")) ||
    ((a === "tail" || a === "closed") && b === "tail")
  );
}

/** 맥이 풀어 쓰는 한글의 자모, 그리고 받침이 없거나 있는 온글자. */
function jamo(c: string): "lead" | "vowel" | "tail" | "open" | "closed" | null {
  if (/^[\u1100-\u115F\uA960-\uA97C]$/.test(c)) return "lead";
  if (/^[\u1160-\u11A7\uD7B0-\uD7C6]$/.test(c)) return "vowel";
  if (/^[\u11A8-\u11FF\uD7CB-\uD7FB]$/.test(c)) return "tail";
  if (/^[가-힣]$/.test(c)) return ((c.codePointAt(0) ?? 0) - 0xac00) % 28 === 0 ? "open" : "closed";
  return null;
}

/**
 * 카드와 붙이는 글에 서는 이름(ADR-0243 D2): 한 줄이고, 제어 글자와 보이지 않는 글자가 없고, 40자에서 자르되 글자 하나를 가르지
 * 않는다. 보이지 않는 글자 가운데 둘은 그림의 일부일 때만 남는다: 그림 둘을 잇는 것과 「그림으로」라는 표시. 이것이 없으면 네
 * 식구가 네 사람이 된다. 서버의 `shown_name`(markup.rs)과 같은 규칙이다.
 */
export function shownInviteName(raw: string): string {
  const shown: string[] = [];
  let gap = false;
  let length = 0;
  let inThisOne = 0;
  const chars = Array.from(raw);
  for (const [at, c] of chars.entries()) {
    if (SPACE.test(c) || c === BLANK_BRAILLE) {
      gap = shown.length > 0;
      continue;
    }
    const before = gap ? undefined : shown[shown.length - 1];
    const stays =
      c === JOINER
        ? before !== undefined && (isPicture(before) || SKIN_TONE.test(before) || before === AS_PICTURE) && isPicture(chars[at + 1])
        : c === AS_PICTURE
          ? isPicture(before)
          : !isUnseen(c);
    if (!stays) continue;
    if (!gap && goesWith(shown, c)) {
      inThisOne += 1;
      if (inThisOne <= ONE_CHARACTER_LONGEST) shown.push(c);
      continue;
    }
    length += gap ? 2 : 1;
    if (length > NAME_LONGEST) {
      shown.push("…");
      break;
    }
    if (gap) shown.push(" ");
    shown.push(c);
    gap = false;
    inThisOne = 1;
  }
  return shown.join("");
}
