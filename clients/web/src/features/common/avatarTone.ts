import { agentFaceTone, memberIdHash } from "@momo/core/features/workspace/agentFace";
import type { AvatarKind } from "@momo/core/features/workspace/avatar";

// 기본 아바타(사진이 없을 때)의 채움·테두리 문법 (#4148). 사이드바 DM·목록·타임라인의 세 아바타가 같은 함수를 쓴다.
//
// 사진이 없는 기본 아바타가 바탕과 구분되지 않는 문제를 막는다. 바탕과 거의 같은 채움(`--surface-hover`)에
// 테두리가 없어 원이 보이지 않았다. 지금은 모든 아바타가 얇은 `--line` 테두리를 두르고(밝은 사진도 바탕에 녹지 않는다),
// 사람은 멤버 id 가 고르는 여섯 색조 중 하나로 채워 서로 구분된다. 색은 디자인 토큰(`--avatar-N`)이고 손기입이 없다.
//
// 모양이 정체를 나르는 규칙은 그대로다(`MessageRow` 의 `AVATAR_SHAPE` 문단): 사람은 원, 에이전트는 둥근 사각(`rounded-agent-face`) + 파랑 · 청록의 단,
// 「없는 사람」(unknown)은 점선 테두리 원 + 흐린 글자 - 색각 이상이 있어도 모양과 선으로 읽힌다.

/** 정적 문자열이어야 Tailwind 가 클래스를 찾는다. 색조 수(6)는 `tokens.css` 의 `--avatar-1..6` 과 같다. */
export const HUMAN_TONE_CLASSES = [
  "bg-avatar-1-soft text-avatar-1",
  "bg-avatar-2-soft text-avatar-2",
  "bg-avatar-3-soft text-avatar-3",
  "bg-avatar-4-soft text-avatar-4",
  "bg-avatar-5-soft text-avatar-5",
  "bg-avatar-6-soft text-avatar-6",
] as const;

/**
 * 사진 없는 에이전트 얼굴의 일곱 단 (#8107). 짙은 남색 · 선명한 파랑 · 중간 · 옅은 · 흰 면에 테 · 청록 · 옅은 청록.
 * 단은 코어 `agentFaceTone`이 id로 정한다. 채움이 스스로 윤곽을 지므로 테두리가 없고, 흰 면인 다섯째만 `agent-face-outline`을 두른다.
 */
export const AGENT_TONE_CLASSES = [
  "font-bold bg-agent-tone-1 text-on-agent-tone-1 agent-face-band-edge",
  "font-bold bg-agent-tone-2 text-on-agent-tone-2",
  "font-bold bg-agent-tone-3 text-on-agent-tone-3",
  "font-bold bg-agent-tone-4 text-on-agent-tone-4",
  "font-bold bg-agent-tone-5 text-on-agent-tone-5 agent-face-outline",
  "font-bold bg-agent-tone-6 text-on-agent-tone-6",
  "font-bold bg-agent-tone-7 text-on-agent-tone-7",
] as const;

/** 멤버 id → 0..5. FNV-1a 32비트: 같은 id 는 언제나 같은 색조이고, 화면·세션·기기에 상관없다. */
export function avatarToneIndex(memberId: string | null | undefined): number {
  return memberIdHash(memberId) % HUMAN_TONE_CLASSES.length;
}

/**
 * 아바타 상자의 테두리·채움·글자 클래스. 모양(원/둥근 사각)과 크기는 호출한 쪽이 정한다.
 * 사진이 있어도 같은 테두리를 쓴다: 채움은 사진 뒤에 가려지고 테두리가 윤곽을 지킨다.
 */
export function avatarSurfaceClass(
  kind: AvatarKind,
  memberId: string | null | undefined,
  hasPhoto = false,
  /** 기본 신원(코메토)의 그림이 서는가. 그림의 바탕은 늘 옅은 에이전트 면이다. */
  hasBrandFace = false
): string {
  // 사진이 서면 테두리가 윤곽을 맡는다: 거의 흰 사진이 라이트 바탕에 녹지 않게 `--line` 대신 한 단 짙은 `--avatar-edge` (#4162).
  const edge = hasPhoto ? "border border-avatar-edge" : "border border-line";
  if (kind === "agent") {
    return hasPhoto || hasBrandFace ? `${edge} bg-agent-soft text-agent` : AGENT_TONE_CLASSES[agentFaceTone(memberId) - 1];
  }
  if (kind === "unknown") {
    return hasPhoto
      ? "border border-avatar-edge bg-transparent text-ink-muted"
      : "border border-dashed border-line-strong bg-transparent text-ink-muted";
  }
  return `${edge} ${HUMAN_TONE_CLASSES[avatarToneIndex(memberId)]}`;
}

/** 채움·글자만(테두리 없음): 프로필 히어로처럼 자기 테두리·그림자를 따로 두르는 큰 상자용. */
export function avatarFillClass(memberId: string | null | undefined): string {
  return HUMAN_TONE_CLASSES[avatarToneIndex(memberId)];
}
