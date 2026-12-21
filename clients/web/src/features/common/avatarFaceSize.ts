// 아바타 부품마다의 한 변(px) — 각 부품의 크기 클래스가 그리는 값과 같다 (#6826).
// 기본 신원(코메토)의 그림 종류가 이 값으로 갈린다(32 이상 K6 배지, 미만 작은 마크). 크기 클래스와 이 표가 갈라지지
// 않는지는 `DefaultIdentityFace.test.tsx`가 `tokens.css`를 읽어 묻는다.

/** `MemberAvatar`: sm `size-6` 24(멘션 고르개) · md `size-8` 32 · lg `size-control-lg` 40 · xl `size-admin-hero-avatar` 44. */
export const MEMBER_AVATAR_PX = { sm: 24, md: 32, lg: 40, xl: 44 } as const;

/** `ProfileAvatar`: row `size-8` 32 · hero `avatar-hero` 112(프로필 카드). */
export const PROFILE_AVATAR_PX = { row: 32, hero: 112 } as const;
