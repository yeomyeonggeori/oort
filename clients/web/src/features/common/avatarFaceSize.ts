// 아바타 부품마다의 한 변(px) — 각 부품의 크기 클래스가 그리는 값과 같다 (#6826).
// 기본 신원(코메토)의 그림이 이 값으로 갈린다(64 미만 얼굴, 64부터 가슴 위 — `design/brand/comettoArt.ts`). 크기 클래스와 이 표가 갈라지지
// 않는지는 `DefaultIdentityFace.test.tsx`가 `tokens.css`를 읽어 묻는다.

/**
 * `MemberAvatar`: tag `size-tag-face` 18(머리의 에이전트 단추, #8126) · 2xs `size-4` 16(거르기 단추 안) · xs `size-thread-face` 20(업무 줄 · 속성) · sm `size-6` 24(멘션 고르개) ·
 * pair `size-control-sm` 28(담당과 에이전트 한 쌍) · md `size-8` 32 · lg `size-control-lg` 40 · xl `size-admin-hero-avatar` 44.
 */
export const MEMBER_AVATAR_PX = { tag: 18, "2xs": 16, xs: 20, sm: 24, pair: 28, md: 32, lg: 40, xl: 44 } as const;

/** `ProfileAvatar`: row `size-8` 32 · hero `avatar-hero` 112(프로필 카드). */
export const PROFILE_AVATAR_PX = { row: 32, hero: 112 } as const;
