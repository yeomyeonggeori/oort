// =============================================================================
// 대화 안 세팅 카드가 설 첨부를 고르는 규칙 (#6244, ADR-0186 C10-6 4 · C10-22 2 · C10-24 · C10-8).
//
// 카드는 **사람이 올린 첨부의 미리보기**다(에이전트 카드가 아니다). 서는 조건은 전부다: 메시지가 보통 대화 글(`text`)이다 · 메시지를 쓴 이의 종류가 `human`으로 확인된다 ·
// 첨부 이름이 `.oort-theme.json`으로 끝난다 · 메타데이터의 크기가 8,192바이트 이하다 · 받은 바이트가 읽기 차례를 끝까지 지난다
// (그 마지막 조건은 `themeFileVerdict.ts`). 하나라도 아니면 지금과 같은 평범한 파일 줄이다. 쓴 이의 종류를 모르면(`null` · 디렉터리를
// 못 읽음 · 지워진 멤버) 사람으로 읽지 않는다. 한 메시지에서 카드로 서는 것은 처음 넷까지다.
//
// 이 파일은 파생 엔진을 끌고 오지 않는다: 타임라인은 이 판정만으로 「받아 볼 첨부」를 고르고, 바이트 판정은 지연 청크가 한다.
// =============================================================================

import { THEME_FILE_EXTENSION, THEME_FILE_MAX_BYTES } from "./themeFile";

/** C10-8 「끄는 스위치 — 빌드(테마 파일 카드)」: 화면의 상수 하나. `false`면 모든 세팅 파일이 파일 줄로 돌아간다(저장된 내 테마는 그대로). */
export const THEME_FILE_CARD_ENABLED: boolean = true;

/** 한 메시지에서 카드로 서는 세팅 파일 수(C10-8 · C10-24). 다섯째부터는 파일 줄이다. */
export const THEME_FILE_CARDS_PER_MESSAGE = 4;

/** 카드 후보를 고르는 데 보는 첨부의 칸. */
export interface ThemeFileCardAttachment {
  id: string;
  name: string;
  sizeBytes: number;
}

/** 첨부 이름이 세팅 파일인가(대소문자는 가리지 않는다). */
export function isThemeFileName(name: string): boolean {
  return name.toLowerCase().endsWith(THEME_FILE_EXTENSION);
}

/**
 * 한 메시지에서 카드 후보가 되는 첨부의 id(첨부 차례, 처음 넷까지). 바이트를 받기 전에 정한다: 메시지가 보통 대화 글(`text`)이고,
 * 쓴 이의 종류가 정확히 `human`이고, 이름이 세팅 파일이고, 메타데이터 크기가 상한 안이어야 한다. 보통 글이 아닌 메시지(시스템 글 등)와
 * 종류를 모르는 메시지는 사람 명의여도 파일 줄이다(닫힌 쪽). 후보가 아닌 첨부는 받지 않는다(크기를 넘으면 내려받기 0).
 */
export function themeFileCardIds(
  attachments: readonly ThemeFileCardAttachment[],
  authorKind: string | null | undefined,
  messageType: string | null | undefined,
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!THEME_FILE_CARD_ENABLED || messageType !== "text" || authorKind !== "human") return ids;
  for (const attachment of attachments) {
    if (ids.size >= THEME_FILE_CARDS_PER_MESSAGE) break;
    if (!isThemeFileName(attachment.name)) continue;
    if (!Number.isFinite(attachment.sizeBytes) || attachment.sizeBytes < 0 || attachment.sizeBytes > THEME_FILE_MAX_BYTES) continue;
    ids.add(attachment.id);
  }
  return ids;
}
