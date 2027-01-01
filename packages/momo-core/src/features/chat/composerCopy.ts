import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import type { Channel } from "../../lib/api";
import type { RecipientKind } from "../../lib/koreanParticle";
import {
  dmCompany,
  dmPeer,
  dmSeatsAgent,
  memberNameParts,
  missingMemberLabelKey,
  type Directory,
} from "../workspace/directory";

type FormatMessage = LocaleService["formatMessage"];

// =============================================================================
// 컴포저가 「지금은 못 보낸다」고 말하는 한 문장 (U4-6 리뷰 H-1).
//
// ## 리뷰가 실측한 것
//
// 두 클라가 같은 상황에서 **다른 말**을 하고 있었다:
//
//   웹  "연결이 끊겨 지금은 보낼 수 없습니다. 쓰던 글은 그대로 남습니다."
//   폰  "연결이 끊겨 지금은 보낼 수 없습니다. 쓰던 글은 그대로 있고, 다시
//        연결되면 여기서 보낼 수 있습니다."
//
// 두 배치가 같은 주(U4-6W · U4-6M)에 각자 이 줄을 지었고, 각자 자기 파일에
// `COMPOSER_OFFLINE_COPY` 라는 **같은 이름**을 만들었다. 이름이 같은데 값이 다른
// 것은 갈라짐이 아니라 이미 갈라진 뒤다.
//
// ## 왜 코어인가 — 전례가 바로 옆에 있다
//
// `features/timeline/approvalNote.ts` 의 `APPROVAL_OFFLINE_COPY` 가 같은 길을
// 이미 걸었다: 폰의 두 화면이 같은 문장을 각자 들고 있다가, 그 「두 화면」이
// 두 클라가 되는 순간 코어로 올라갔다. 승인의 오프라인 문장이 코어에 살고
// 컴포저의 오프라인 문장이 클라마다 사는 것은 규칙이 아니라 사고 순서다.
//
// **문장만 올라온다.** 색·크기·자리는 각 클라의 팔레트가 정한다 — 코어가
// `text-warn` 같은 것을 알면 그때부터 코어가 화면이 된다(`approvalNote.ts` 가
// 톤 이름만 들고 색을 안 드는 이유와 같다).
//
// ## 어느 문장을 골랐나 — **폰 쪽**, 그리고 그 이유
//
// 이 제품의 오프라인 문장에는 이미 모양이 있다: **지금 무엇이 안 되는가 → 다시
// 연결되면 여기서 무엇을 할 수 있는가.** `APPROVAL_OFFLINE_COPY`("…다시 연결되면
// 여기서 승인하거나 거부할 수 있습니다")도, 작업 인수 문장(`workstreams/
// model.ts` — "…다시 연결되면 이 자리에서 인수할 수 있습니다")도 그 모양이다.
//
// 웹 문장은 그 뒷절이 없다. "쓰던 글은 그대로 남습니다"는 **손실이 없다**는 것만
// 말하고, 언제 다시 보낼 수 있는지도, 그 일이 **이 상자에서** 일어난다는 것도
// 말하지 않는다 — 읽는 사람은 기다리라는 말은 들었는데 어디서 기다릴지는 못
// 들었다. 승인 카드는 같은 상황에서 그것을 말해 주는데 컴포저만 안 말한다.
//
// 폰 문장은 셋을 다 말하고(지금 못 보낸다 · 쓰던 글은 그대로다 · 다시 연결되면
// 여기서 보낸다), 세 조각이 다 **참**이다: 두 클라 모두 초안을 저장하고
// (`draftStore.ts` · `features/conversation/drafts.ts`), 다시 연결되면 같은
// 입력창에서 그대로 보내진다. 정보가 더 많은 쪽이 이기는 것이 아니라, **모양을
// 지키는 쪽**이 이겼고 그 쪽이 마침 더 길었다.
//
// 긴 것의 비용은 한 줄이 두 줄로 접히는 것뿐이고, 그 자리는 컴포저 아래 한 줄
// 이라 접혀도 목록을 밀지 않는다.
// =============================================================================

/**
 * 연결이 끊겨 있을 때 컴포저가 전송 자리에서 하는 말.
 *
 * 세 조각이고 셋 다 필요하다: **지금 무엇이 안 되는가** · **내가 친 글은 어떻게
 * 되는가** · **언제, 어디서 다시 보낼 수 있는가.** 가운데 조각은 초안 보존이
 * 있어야 참이다 — 초안이 사라지는 앱에서 「그대로 있습니다」는 위로가 아니라
 * 거짓말이고, 그래서 이 문장을 옮기는 클라는 초안을 지키고 있어야 한다.
 *
 * **원인을 가리지 않는 문장**이다(#5239). 웹은 막은 원인을 알면(연결 상태 모델의 `composerNote`, 사전의
 * `connection.composer.*`: 기기 오프라인 / 서버에 닿지 못함) 그 원인의 문장을 쓴다. 이 문장은 원인을 모를 때
 * (로그인 만료 등)와 원인 문장을 아직 읽지 않는 클라이언트의 몫이다.
 */
export const COMPOSER_OFFLINE_KEY = "chat.composer.offline" satisfies PlainMessageKey;

// =============================================================================
// 컴포저가 「여기서 무엇을 할 수 있는가」를 말하는 자리 (#1384 CRUN-3).
//
// ## 실측한 결함 둘
//
// **① 빈 컴포저는 자기가 무엇을 받는지 절반만 말했다.** 플레이스홀더는
// `"일반에 메시지 보내기"` 하나였다. 이 앱에서 `@` 는 이름을 굵게 만드는 장식이
// 아니라 **발주 동사**다 — 멘션이 에이전트에게 일을 시키는 유일한 길이고(라우팅은
// `features/routing/mentionTargets`), 그 사실을 화면의 어느 자리도 광고하지
// 않았다. 처음 온 사람은 채팅창을 보고 채팅만 한다.
//
// **② 같은 문자열을 두 클라가 각자 지었다.** 웹 `features/chat/Composer.tsx` 와
// 폰 `features/conversation/Composer.tsx` 가 `` `${channelLabel}에 메시지 보내기` ``
// 를 각자 적고 있었고, 스레드 컴포저 둘도 `"답글 쓰기"` 를 각자 적고 있었다. 이
// 파일의 머리말이 오프라인 문장에 대해 적은 그 사고가 플레이스홀더에서 이미 한 번
// 더 일어나 있었던 것이다 — 값이 같아서 안 보였을 뿐, 한쪽을 고치는 날 갈라진다.
//
// ## 왜 「@로 부르기」이고 「@로 에이전트 부르기」가 아닌가
//
// 두 번째 절은 폭이 정한다. **두 클라의 예산이 따로 있고 둘 다 재야 한다** —
// 이 문장은 웹과 폰이 함께 쓰는 문장이라, 한쪽에만 맞추면 다른 쪽에서 잘린다.
//
//   웹  390px 뷰포트에서 입력 상자에 남는 폭 = **236px**
//       390 - 폼 p-3 24 - 클립 44 - gap 8 - 전송 44 - gap 8 - 입력 px-3 24
//       - 테두리 2 (두 아이콘 버튼은 `tap-target`이라 600px 아래에서 44로 자란다)
//   폰  390pt 화면에서 = **260pt**
//       390 - SAFE_GUTTER 16·2 - gap space.sm 8 - 전송 64(minWidth: 「보내기」가
//       13pt 33.8 + space.md 12·2 = 57.8 이라 minWidth 가 이긴다)
//       - 입력 space.md 12·2 - 테두리 1·2
//
//   (**2026-10-21 #4179: 이 파일 아래의 폰 수치 260·272·206 은 알약 이전 바의 것이다.**
//   폰 컴포저는 알약이 됐다 — + 원·보내기 원 36, 원 ↔ 가장자리 9, 알약이 화면에서 Buzz 값
//   40 떠서 글 칸이 402pt 에서 **214pt**, 375pt 에서 215pt 다. 그 산수와 값은
//   `clients/mobile/src/features/conversation/convDesign.ts` 의 `composerTextColumn` 이 정본이고,
//   이 서술들은 그 바 시절의 실측이라 역사로 그대로 둔다. 코드는 안 바뀌었다.)
//
// 후보들의 실측(Chromium, `--font-sans` — macOS 에서 이 스택은 폰과 같은 SF /
// Apple SD Gothic Neo 로 풀린다. 웹 `--text-body` 14px · 폰 `font.body` 16pt):
//
//                                            웹 14px   폰 16pt
//   "일반에 메시지 보내기"            (앞 판)    116.6     132.9
//   "일반에 메시지 보내기, @로 부르기"          189.3     215.5   <- 채택
//   "김인턴에게 메시지 보내기, @로 부르기"       213.5     243.2
//   "hermes에게 메시지 보내기, @로 부르기"      225.5     256.0
//   "일반에 메시지 보내기, @로 에이전트 부르기"   241.5     275.0   <- 둘 다 넘침
//
// 채택안은 두 예산(236·260) 안에 있고 목적어를 실은 안은 **두 예산 다** 넘는다.
//
// textarea 는 `rows={1}` 이고 넘친 둘째 줄은 **잘린다**. 잘린 한국어는 디자인
// 시스템 §5.3 이 7위로 세어 둔 결함 종류(의존형태소 절단)이고 기계가 안 잡는
// 축이다. 그래서 광고는 **동사 하나**만 싣는다.
//
// 이 자리에 「빈 값의 scrollHeight 는 플레이스홀더를 세지 않는다」고 적혀 있었다.
// **거짓이다** — #1422 수리 회전이 실측했다(Chromium, `gate-work-panel` 의
// `work-pane-900`): 클램프를 벗긴 2줄 플레이스홀더에서 빈 textarea 의 scrollHeight
// 는 39 -> **62px** 로 늘어난다. 잘리는 진짜 이유는 둘이다. ① 상자 높이를 잡는
// `useAutoGrow` 는 `value` 가 바뀔 때만 다시 도는데 빈 컴포저의 `value` 는 안
// 바뀌므로, 폭이 줄어 플레이스홀더가 접혀도 상자는 한 줄에 머문다. ② 그래서 남는
// 둘째 줄은 상자 **밖**이고, 안 보이는 것이 아니라 패딩 사이로 반쯤 보였다
// (#1413 design-review Low). 오늘 안 보이는 것은 성질이 아니라 #1418 이 세운
// `composer-placeholder` 의 `1lh` 클램프 덕이고, 그 클램프가 서 있는지를 게이트의
// `PROVE_RED_PLACEHOLDER` 레인이 62/39 로 계속 잰다.
//
// 남는 폭(웹 46.7 · 폰 44.5)은 이름 두세 자다. 즉 390 폭에서 이름이 다 서는
// 한도가 아홉 자에서 네댓 자로 내려오고, 큰 동적 타입에서는 더 내려온다
// (`프로덕트-디자인`은 웹 256.3 · 폰 291.9 로 이미 넘친다).
// 그 대가를 치르는 이유는 줄이 접히는 **방향** 때문이다: 접힘은 공백에서 일어나
// 잘리는 것이 언제나 뒷절이고, 그래서 긴 이름의 방에서 사라지는 것은 광고이지
// 「어디로 가는가」가 아니다. 반대로 실었다면 매일 읽는 절이 잘렸을 것이다.
// 넓은 창(데스크톱 셸의 기본 폭)에서는 어느 이름으로도 둘 다 선다.
//
// 목적어를 안 싣는 것이 손실이 아닌 이유: 티켓이 진단한 공백은 목적어가 아니라
// **동사**였고("@멘션이 발주 동사라는 사실을 광고하지 않음"), `@` 를 한 번 치면
// 그 다음 프레임에 사람과 에이전트가 함께 든 목록이 뜬다. 화면이 한 글자 뒤에
// 보여 줄 것을 플레이스홀더가 미리 다 적을 이유가 없다.
//
// 「부르기」는 새 낱말이 아니다. 인박스의 빈 상태가 이미 멘션을 그렇게 부른다
// ("누군가 회원님을 부르면 중요한 것만 여기 모입니다").
// =============================================================================

// =============================================================================
// 이 절이 절 **안**에서 끊기던 자리 — WORD JOINER (#1479 ①).
//
// PR #1477 의 design-review 가 폰 AX 캡처에서 실측했다: 큰 글자의 좁은 글폭에서
// 이 문장이 「…보내기, @」 / 「로 부르기」로 끊긴다. 「로」는 목적어를 잃은
// 조사이고, 디자인 시스템 §5.3 이 7위로 세어 둔 **의존형태소 절단**이다 — #1418
// 이 웹에서 잡은 것과 같은 결함인데 자리가 다르다. 그쪽은 절과 절 **사이**에서
// 났고(그래서 아래 절 계약이 받는다), 이쪽은 절 **안**에서 났다. 절 계약은 절
// 사이만 지키므로 여기는 문장 자신이 지켜야 한다.
//
// 원인은 폰의 줄바꿈 전략이다. `lineBreakStrategyIOS="hangul-word"` 는 한국어
// **어절**을 지키는데, 그 전략에게 `@` 는 자기 하나로 완결된 낱말이라 `@` 뒤가
// 어절 경계로 보인다. 즉 「@로」가 한 낱말이라는 것을 화면이 모른다.
//
// ## 왜 문장 재구성이 아닌가
//
// 「@로 **에이전트** 부르기」처럼 목적어를 실으면 `@` 뒤가 더는 줄 끝이 아니다.
// 그 안은 이미 기각돼 있고 기각 사유가 값으로 남아 있다 — 아래 예산 스위트가 매
// 실행마다 다시 잰다(웹 241.5 · 폰 275.0, 상자는 236 · 260). 두 화면 다 넘친다.
// `@` 를 빼는 안은 더 나쁘다: 이 광고가 광고하는 것이 그 키다.
//
// ## U+2060 이 내는 값과 치르는 값
//
// WORD JOINER 는 **줄바꿈 기회 하나만 지운다.** 그러고 아무것도 안 한다:
//
//   폭     0 이다. 예산의 어림자도 그렇게 세야 하고(그 규율은
//          `composerCopy.test.ts` 의 「joiner 는 폭이 없다」가 지킨다), 브라우저
//          와 CoreText 는 서식 문자에 자간을 안 준다. 즉 위 예산 표가 그대로다.
//   소리   없다. 서식 문자라 VoiceOver 가 읽지 않고, 이 상자의 이름은 어차피
//          `composerFieldLabel` 이 따로 든다(그 문자열에는 joiner 가 없다).
//   글자   안 바뀐다. joiner 를 걷어내면 옛 문장 그대로이므로, 이 결정은 카피
//          결정이 아니라 **조판** 결정이다 — 낱말·조사·순서를 하나도 안 건드린다.
//
// 전례는 이 레포 안에 둘 있다. 웹 `features/chat/TypingLine.tsx` 와 폰
// `Composer.tsx` 의 `withLatinWordBreaks` 가 U+200B 로 줄바꿈 기회를 **심는다**.
// 여기는 같은 도구로 기회를 **지우는** 자리다.
//
// ## 소스에 리터럴로 적는 이유
//
// `clients/web/gates/gate-work-panel.mjs` 가 이 줄을 정규식으로 **원문 그대로**
// 읽어 DOM 의 placeholder 와 대조한다(`mentionAffordance()`). 여기에
// `"@\u2060로 부르기"` 라고 적으면 게이트가 읽는 것은 백슬래시가 든 여덟 글자이고,
// 그때부터 게이트의 자와 화면이 갈라진다. 테스트 쪽은 반대다 — 거기서는 눈으로
// 읽히는 이스케이프가 낫고, 그래서 `composerCopy.test.ts` 가 `\u2060` 으로 적는다.
// =============================================================================

/**
 * `@` 가 무엇을 하는 키인지. 플레이스홀더의 뒷절이고, 이름이 따로 있는 이유는
 * 광고를 옮길 자리가 생겼을 때(힌트 줄·빈 상태) 문장이 두 벌이 되지 않게
 * 하기 위해서다.
 *
 * `@` 와 「로」 사이에 있는 것은 **WORD JOINER(U+2060)** 다. 눈에 안 보이고 폭도
 * 소리도 없으며, 하는 일은 그 자리의 줄바꿈 기회를 지우는 것 하나다 — 위 절이
 * 그 결정과 기각된 대안들을 든다.
 */
export const MENTION_AFFORDANCE_KEY = "chat.composer.mentionAffordance" satisfies PlainMessageKey;

// =============================================================================
// 넘칠 때 **무엇이** 사라지는가 — 절 단위 생략 (#1422, #1418 이월).
//
// ## 남아 있던 것
//
// #1384 은 이 문장이 두 예산(웹 236 · 폰 260)에 든다는 것까지 재고 끝났다. 그
// 예산은 방 이름이 「일반」일 때의 것이고, 이름은 방마다 다르다 — 위 머리말이 이미
// 적어 둔 대로 390 폭에서 이름이 다 서는 한도는 네댓 자다. 그 위의 이름에서는
// 문장이 두 줄이 되고, `rows=1` 인 상자는 둘째 줄을 자른다.
//
// #1418 이 닫은 것은 그 잘린 줄이 **패딩 사이로 반쯤 보이던 것**이다(웹
// `tokens.css` 의 `composer-placeholder`: `::placeholder` 를 `1lh` 로 묶는다).
// 닫히지 **않은** 것은 어디서 접히는가였다. 게이트 픽스처의 방 이름
// (`release-2026-08`)으로 900px 창에서 작업 세션 pane 을 열면 236px 상자에 남는
// 첫 줄이 이렇다:
//
//   release-2026-08에 메시지 보내기, @로      <- 살아남은 줄
//                                     부르기   <- 잘린 줄
//
// 「@로」는 낱말이 아니다. 목적어를 잃은 조사 하나가 줄 끝에 남은 것이고, 디자인
// 시스템 §5.3 이 7위로 세어 둔 **의존형태소 절단**이다 — 기계가 안 잡는 축.
// 그리고 그것은 #1384 가 승인한 트레이드오프가 아니었다: 승인된 것은 「긴 이름의
// 방에서 광고가 사라진다」이지 「광고가 반만 남는다」가 아니다. 위 머리말의
// 그 문장("사라지는 것은 광고이지 「어디로 가는가」가 아니다")은 접힘이 절
// 경계에서 일어난다고 **가정**하고 적혀 있었고, 줄상자는 그 가정을 모른다.
//
// ## 그래서 계약이 절을 단위로 갖는다
//
// 이 문장은 이미 절이 둘이고 코어가 둘 다 이름을 갖고 있었다 — 뒷절이
// `MENTION_AFFORDANCE` 라는 이름을 따로 든 이유가 바로 그것이다. 없던 것은
// **접힘이 그 경계에서만 일어난다**는 규칙뿐이었다. `composerPlaceholderClauses`
// 가 경계를 값으로 내고, `fitComposerPlaceholder` 가 규칙을 든다: 뒤에서부터 절을
// 통째로 버리고, 절 안에서는 자르지 않는다.
//
// ## 폭은 누가 재는가 — 규칙은 코어의 것, 자는 클라의 것
//
// 코어는 브라우저도 화면도 모른다(`packages/momo-core/scripts/purity.mjs`).
// 그러니 선택지는 둘이었다:
//
//   (A) 코어가 예산표(`BUDGETS`)와 어림자(`estimateWidthPx`)를 들고 스스로
//       판정한다.
//   (B) **규칙만 코어가 들고 자는 클라가 넘긴다** — 순수성 게이트가 자기 실패
//       메시지에 적어 둔 그 문법("Pass the fact in as a parameter").
//
// (A) 를 기각한 이유는 어림자의 성질이다. 그 자는 **일부러 크게** 틀린다(채택된
// 문장: 어림 205px · Chromium 실측 189.3px). 테스트에서는 그것이 안전한 방향이지만
// (여기서 초록이면 화면에서도 든다) 런타임에서는 정반대다 — 실제로 드는 상자에서
// 광고를 미리 지운다. 그래서 어림자와 예산표는 있던 자리(`composerCopy.test.ts`)에
// 그대로 두고 「누가 이 광고를 한 마디 더 늘리면 좁은 상자에서 잃는가」를 계속
// 재게 하고, **런타임 판정은 진짜 자를 가진 쪽**이 한다 — 지금은 웹 하나다:
// `clients/web/src/features/chat/placeholderFit.ts` 가 textarea 의 계산된
// 글자꼴을 복사한 프로브로 재고 `ResizeObserver` 로 다시 잰다(게이트가 쓰는 그 자).
//
// ## 폰은 왜 이 규칙을 안 부르나 — 재고 나서 안 붙였다
//
// 폰 계측 레인에 같은 문장을 세워 실측했다(`clients/mobile/measure/surfaces.tsx`
// 의 `composer-placeholder`, iPhone 17 Pro / iOS 26.5). 문서된 예산 상자(390pt
// 화면의 글폭 260pt — 알약 이전 바의 값, 지금은 214pt)에서:
//
//   일반에 메시지 보내기, @로 부르기                   1줄
//   release-2026-08에 메시지 보내기, @로 부르기         2줄
//   프로덕트-디자인에 메시지 보내기, @로 부르기          2줄
//
// 즉 폰에서도 긴 방 이름은 넘친다. 그런데 **잘리지 않는다** — 아래 「어디까지
// 참인가」 절을 먼저 읽어라: 이 문장은 **기본 글자 크기에서만** 참이고, 그 조건이
// 곧 두 클라가 다른 처리를 하는 근거다. RN 의 `multiline`
// `TextInput` 은 콘텐츠 높이로 자라므로 둘째 줄이 상자 안에 그대로 서고, 읽는
// 사람은 문장을 다 본다(사진이 그 증거다). 웹에서 절을 버리는 이유는 그 줄이
// **사라지기** 때문이고, 사라지지 않는 상자에서 같은 규칙을 부르면 화면이 보여
// 줄 수 있는 것을 스스로 지운다. 그래서 여기서는 안 부른다 — 두 클라가 같은
// 규칙을 부르는 것이 대칭이 아니라, 같은 문장이 **어느 화면에서도 반쪽이 되지
// 않는 것**이 대칭이다.
//
// 그 계측이 대신 잡은 것은 줄바꿈의 **자리**였다(「부르기」가 「부 / 르기」로
// 끊겼다). 처방은 이 파일이 아니라 그 클라의 것이고, 이미 이름이 있었다 —
// `clients/mobile/src/design/atoms.tsx` 의 `Sentence` 가 드는 `hangul-word`.
//
// ## 그 「안 잘린다」가 **어디까지** 참인가 (design-review #1422 H2)
//
// 리뷰가 물었다: 그 사진은 기본 글자 크기 하나뿐인데, 상한(`MAX_HEIGHT`)은
// 안 커지는 값에서 나오지 않는가. 재 봤고, **아니었다.** 같은 표면을
// `accessibility-extra-extra-large` 에서 찍으면
// (`captures/clause1422-composer-placeholder-a11y-{dark,light}.png`):
//
//   · 「보내기」 버튼이 글자를 따라 커지면서 입력창 글폭이 272 → **206pt** 로 준다.
//   · 같은 문장이 4~5줄이 된다(예산 260pt 상자에서도 3~4줄).
//   · 그리고 상자는 그만큼 못 자란다 — 화면에 서는 것은 **한 줄뿐**이고
//     (「일반에」·「release-2」) 나머지는 잘린다.
//
//   (272·206·260 은 알약 이전 바의 수치다 — 위 「2026-10-21 #4179」 주석.)
//
// 원인은 절 계약이 아니라 **성장 상한**이다: `MAX_HEIGHT = MAX_ROWS · line.body
// + …` 인데 `line.body` 는 고정 22pt 토큰이고 글자만 커진다. 그러니 여기서 절을
// 하나 버려도 남는 머리 절이 여전히 3줄이라 잘림은 그대로다 — 절 단위 생략은 이
// 띠를 구하지 못한다(웹의 머리 절 띠와 같은 성질이다).
//
// **그래서 이 배치는 그 띠를 고치지 않고 이름과 사진을 남겼다.** 고치는 것은
// 폰 컴포저의 성장 정책(동적 타입에서 상한이 같이 커져야 한다)이고, 그것은
// 플레이스홀더 카피가 아니라 그 클라의 레이아웃 결정이다 — 사람이 친 글도 같은
// 상한에 걸리므로 범위가 이 티켓보다 넓었다.
//
// ## 그 띠는 **#1443 이 좁혔다** — 닫지는 못했다 (2026-08-17)
//
// 두 자리 다 폰 안에서 끝났고 이 파일은 안 바뀌었다 — 그것이 애초에 이 분업의
// 주장이었다(카피는 코어, 상자는 클라):
//
//   ① 상한이 동적 타입을 따라간다 — `Composer.tsx` 의 `composerMaxHeight`.
//      줄 수(5)는 기본 크기의 상한으로 남고, 큰 글자에서는 **대화 열**의 몫이
//      상한을 진다(창에서 키보드와 헤더·세이프 에리어를 뺀 것). AX-XXL 실측으로
//      1.6줄 → **2.2줄**.
//   ② 라틴 낱말 절단은 같은 파일의 `withLatinWordBreaks` 가 받는다. RN 의 네
//      줄바꿈 전략 **어느 것도** 그 축을 안 고친다는 것이 실측이고(전략별 줄
//      텍스트 표가 그 파일에 있다), 남는 지렛대는 하이픈 뒤에 줄바꿈 기회를
//      심는 것 하나였다 — 웹의 `<wbr>` 과 같은 물건.
//
// ## 그래도 위 조건절은 **아직 조건절이다** (#1443 리뷰 L-1 · design-review)
//
// 한 번 여기에 「그 조건절은 이제 크기 전체에서 참이다」라고 적었다가 지웠다.
// 산수가 그 문장을 안 받쳐 준다:
//
//   AX-XXL 에서 이 문장은 입력창 글폭 206pt 에서 **4~5줄**이다(위 절의 실측).
//   같은 크기에서 상자가 담는 것은 2.2줄이다(#1443 이후, 그 전에는 1.6줄).
//
// 그리고 **빈 상자는 스크롤이 대신해 주지 않는다.** 상자가 넘칠 때 안에서
// 스크롤하는 것은 *콘텐츠*이고, 플레이스홀더는 콘텐츠가 아니다 — 아직 아무것도
// 안 친 사람에게는 스크롤할 것이 없고, 그래서 안 드는 뒷절은 **사라진다**.
// design-review 가 같은 것을 Medium 으로 적었다(「빈 칸 스크롤 불가 · 「@로
// 부르기」 소실」).
//
// 즉 큰 글자에서는 폰도 웹과 같은 자리에 선다: 뒷절이 화면에서 없어진다. 웹이
// 절을 버리는 이유가 정확히 그것이므로, **폰이 이 규칙을 불러야 하는가**는 그
// 시점에 열린 질문이었다(절을 버리면 큰 글자에서 「@로 부르기」를 배울 자리가
// 사라지고, 안 버리면 그 자리는 잘린 채로 남는다).
//
// ## **#1479 가 답했다: 부른다** (2026-08-19)
//
// 규칙은 여기 그대로 있고 바뀐 것은 소비자다 — `clients/mobile` 의
// `Composer.tsx` 가 이제 `composerPlaceholderClauses` + `fitComposerPlaceholder`
// 를 부르고, 「이 상자에 드는가」는 그 클라의 숨은 프로브가 `onTextLayout` 으로
// 답한다(웹이 `placeholderFit.ts` 로 하는 그 분업, 축만 가로에서 **세로**로).
// 그래서 이 파일은 이 결정 때문에 한 줄도 안 바뀌었다. 그것이 애초에 「규칙은
// 코어, 자는 클라」가 주장한 바다.
//
// 답을 「부른다」로 고른 이유는 잃는 것과 얻는 것의 크기다. 안 버리면 뒷절은
// **어차피 사라지고**(빈 상자는 스크롤이 없다) 그 대가로 머리 절이 반쪽 절
// (「…보내기, @로」)로 끝난다 — 사라지는 것은 같고 남는 것만 망가진다. 즉
// 트레이드오프가 아니라 한쪽이 다른 쪽을 지배한다.
//
// 실측 세 띠와 before/after 사진은 그 클라의 「절 예산」 머리말에 있다
// (`measure/captures/clause1479-composer-placeholder-ax-*`). 여기 적을 것은
// 조건절의 최종 상태 하나다: 폰은 절 경계에서 잃는다 — 절 **안**에서가 아니라.
// **얼마나 일찍 잃는지는 그 클라의 문턱이 정한다**: #1479 의 상자 글자리에서는
// 기본 글자 크기에서 폰이 아무것도 안 잃었고, #4179(입력 알약 한 줄 높이 기준)부터는
// 문턱이 알약의 **한 줄**이라 기본 크기에서도 한 줄에 안 드는
// 문장은 뒷절을 잃는다(402pt 에서는 기본 이름 대부분). 이 파일은 그 때문에도 한
// 줄이 안 바뀌었다 — 규칙은 코어, 문턱은 클라다.
// =============================================================================

/**
 * 절과 절을 잇는 것. 가운뎃점(`HINT_SEPARATOR`)이 아니라 쉼표인 이유는 이것이
 * 힌트 줄이 아니라 **문장**이라서다 — 위 「키보드 힌트의 표기법」이 정한 규칙
 * 그대로("쉼표는 문장 안에서만 쓴다").
 */
export const COMPOSER_PLACEHOLDER_JOINER = ", ";

/** 플레이스홀더를 이루는 절 하나. */
export interface ComposerPlaceholderClause {
  /**
   * 이 절이 무엇인가. 화면에 안 나가는 이름이고, 있는 이유는 버려진 절을
   * **가리킬 수 있어야** 하기 때문이다 — 게이트와 테스트가 "뒷절이 사라졌다"를
   * 순서(index 1)가 아니라 이름으로 적는다.
   */
  readonly id: "destination" | "mention-affordance";
  /** 화면에 나가는 글자. */
  readonly text: string;
}

/**
 * 빈 컴포저가 하는 말을 **절로** 내놓는다: **어디로 가는가**, 그리고 **여기서
 * 무엇을 더 할 수 있는가.**
 *
 * 앞절은 오배송을 막는 자리라 방마다 다르고(방 이름이 그대로 들어온다), 뒷절은
 * 이 앱의 성질이라 어느 방에서나 같다. 순서가 곧 **버리는 순서의 역순**이다:
 * 좁아질 때 먼저 사라지는 것은 언제나 뒤다.
 *
 * `recipient` 가 조사를 정한다. DM 의 `channelLabel` 은 방 이름이 아니라 **상대
 * 이름**이라(`workspace/directory.ts` 의 `channelLabelParts`: DM 은 peer 의
 * displayName 을 label 로 쓴다) 앞 판은 「hermes에 메시지 보내기」라고 적고
 * 있었다. 사람은 에가 아니라 에게 받는다 — 규칙은 `lib/koreanParticle` 에 있다.
 *
 * `agentSeated`면(`dmSeatsAgent`) 뒷절이 없다 (#8097): 이미 함께 있는 에이전트를
 * 부르는 법을 빈 상자가 가르칠 일이 없고, 이어 쓴 글에는 `@` 없이도 답한다.
 */
export function composerPlaceholderClauses(
  formatMessage: FormatMessage,
  channelLabel: string,
  recipient: RecipientKind,
  agentSeated = false
): readonly ComposerPlaceholderClause[] {
  const destination: ComposerPlaceholderClause = {
    id: "destination",
    // 에/에게는 받는 이의 종류가 정한다(이름의 받침이 아니다). 종류마다 문장이 따로다.
    text: formatMessage(
      recipient === "person" ? "chat.composer.placeholderPerson" : "chat.composer.placeholderPlace",
      { name: channelLabel }
    ),
  };
  return agentSeated
    ? [destination]
    : [destination, { id: "mention-affordance", text: formatMessage(MENTION_AFFORDANCE_KEY) }];
}

/** 대화(DM · 그룹 DM · 채널)의 입력칸 안내를 정하는 재료. */
export interface ConversationComposerTarget {
  channel?: Channel | null;
  channelLabel: string;
  recipient: RecipientKind;
  directory?: Directory;
  selfMemberId?: string;
}

/**
 * 대화 종류에 맞는 입력칸 안내 절(#8126).
 *
 * - 사람과의 1:1 · 사람 하나와 에이전트가 함께 있는 대화: 「{이름}에게 메시지 보내기」 (이름만, 에이전트·인원을 붙이지 않는다)
 * - 여럿이 있는 대화(그룹 DM): 「{이름 외 N명}에게 메시지 보내기」, 이름을 붙였으면 「{대화 이름}에 메시지 보내기」
 * - 채널: 기존 그대로(목적지 + `@⁠로 부르기`)
 */
export function conversationComposerClauses(
  formatMessage: FormatMessage,
  {
    channel,
    channelLabel,
    recipient,
    directory,
    selfMemberId,
  }: ConversationComposerTarget
): readonly ComposerPlaceholderClause[] {
  if (channel?.kind === "dm") {
    // 이름을 붙인 여럿은 방 이름으로 부른다. 머리와 목록이 그 이름인데 여기만 사람 수로 부르면 다른 방처럼 읽힌다.
    if (channel.isGroup === true && channel.name) {
      return composerPlaceholderClauses(formatMessage, channel.name, "place", true);
    }
    if (directory !== undefined && directory.members.length > 0 && selfMemberId !== undefined) {
      const company = dmCompany(channel, directory, selfMemberId);
      if (company !== null) {
        const missing = formatMessage(missingMemberLabelKey(directory));
        const ids =
          company.peopleIds.length > 0
            ? company.peopleIds
            : company.agents.map((agent) => agent.id);
        if (ids.length === 1) {
          const part = memberNameParts(directory, ids[0]!, missing);
          const name = part.handle ? `${part.name} ${part.handle}` : part.name;
          return [
            {
              id: "destination",
              text: formatMessage("chat.composer.placeholderPerson", { name }),
            },
          ];
        }
        if (ids.length >= 2) {
          const first = memberNameParts(directory, ids[0]!, missing);
          const name = first.handle ? `${first.name} ${first.handle}` : first.name;
          return [
            {
              id: "destination",
              text: formatMessage("chat.composer.placeholderGroup", {
                name,
                count: ids.length - 1,
              }),
            },
          ];
        }
      }
      const peer = dmPeer(channel, directory, selfMemberId);
      if (peer !== null) {
        const part = memberNameParts(directory, peer.id, channelLabel);
        const name = part.handle ? `${part.name} ${part.handle}` : part.name;
        return [
          {
            id: "destination",
            text: formatMessage("chat.composer.placeholderPerson", { name }),
          },
        ];
      }
    }
    return composerPlaceholderClauses(formatMessage, channelLabel, recipient, true);
  }
  return composerPlaceholderClauses(
    formatMessage,
    channelLabel,
    recipient,
    directory !== undefined && dmSeatsAgent(channel, directory)
  );
}

/**
 * 상자에 드는 만큼만 남긴 플레이스홀더. **절 단위로만 버린다.**
 *
 * `fits` 는 클라가 넘기는 자다: 후보 문자열 하나를 받아 그것이 이 상자에서 한
 * 줄에 드는지 답한다. 코어가 자를 갖지 않는 이유는 위 머리말에 있다.
 *
 * 머리 절은 **버리지 않는다.** 그것이 「어디로 가는가」이고, 그것까지 버린 빈
 * 상자는 자기가 무엇인지 말하지 않는 상자다. 머리 절 하나도 안 드는 폭에서는
 * 이 함수가 할 일이 없고, 거기서부터는 각 클라의 마지막 방어선이 받는다(웹은
 * `composer-placeholder` 의 `1lh` 클램프 — 반노출 없이 한 줄로 묶는다).
 *
 * 앞에서부터 이어 붙이며 **처음 안 드는 자리에서 멈춘다**: 절 하나가 안 들면
 * 그 뒤를 붙인 것은 더 안 들기 때문이다.
 */
export function fitComposerPlaceholder(
  clauses: readonly ComposerPlaceholderClause[],
  fits: (candidate: string) => boolean
): string {
  if (clauses.length === 0) return "";
  let kept = clauses[0].text;
  for (let i = 1; i < clauses.length; i += 1) {
    const candidate = `${kept}${COMPOSER_PLACEHOLDER_JOINER}${clauses[i].text}`;
    if (!fits(candidate)) return kept;
    kept = candidate;
  }
  return kept;
}

/**
 * 절을 다 실은 문장. 상자가 넉넉한 곳(넓은 창·데스크톱 셸의 기본 폭)에서 화면에
 * 서는 그대로이고, 좁은 상자를 아직 안 재 본 자리의 출발값이기도 하다.
 */
export function composerPlaceholder(
  formatMessage: FormatMessage,
  channelLabel: string,
  recipient: RecipientKind
): string {
  return composerPlaceholderClauses(formatMessage, channelLabel, recipient)
    .map((clause) => clause.text)
    .join(COMPOSER_PLACEHOLDER_JOINER);
}

/**
 * 입력창의 이름(웹 `<label class="sr-only">` · 폰 `accessibilityLabel`).
 *
 * 플레이스홀더와 다른 문장인 것은 의도다: 이름은 **이 상자가 무엇인가**를 말하고
 * 플레이스홀더는 **여기서 무엇을 하는가**를 말한다. 화면을 보지 않는 사람에게
 * 「@로 부르기」까지 이름으로 읽어 주면 필드 이름이 사용법이 된다.
 */
export function composerFieldLabel(
  formatMessage: FormatMessage,
  channelLabel: string,
  recipient: RecipientKind
): string {
  return formatMessage(
    recipient === "person" ? "chat.composer.fieldLabelPerson" : "chat.composer.fieldLabelPlace",
    { name: channelLabel }
  );
}

/**
 * 스레드 컴포저의 플레이스홀더. **`@` 광고가 없다.**
 *
 * 안 싣는 이유는 「스레드에는 멘션이 없다」가 **아니다.** 그 말은 거짓이고,
 * 실측한 비대칭은 이렇다:
 *
 *   웹  `timeline/ThreadComposer.tsx` 에는 멘션 자동완성이 없다 — 그 파일
 *       머리말이 "Deliberately simpler than the channel composer: no mention
 *       autocomplete" 라고 적는다. `@` 를 쳐도 목록이 뜨지 않는다.
 *   폰  `conversation/ThreadPanel.tsx` 는 **채널 컴포저를 그대로** 세우고
 *       `directory` 를 넘긴다. `conversation/Composer.tsx` 는 후보를 렌더 중에
 *       조건 없이 도출하므로, 폰 스레드에서 `@` 를 치면 목록이 **뜬다**.
 *
 * 즉 이것은 두 클라가 갈라진 자리이고, 이 파일이 할 일은 그 갈라짐을 **기록**
 * 하는 것이다. 여기서 맞추지 않는 이유: 어느 쪽으로 맞추든 동작이 바뀌는
 * 결정이라(폰의 멘션을 끄거나, 웹에 멘션을 붙이거나) 카피 티켓이 내릴 결정이
 * 아니다. 패리티 goal 이 가져갈 자리다.
 *
 * 그동안 이 문장은 **둘 다 하는 일만** 말한다. 공유 문장이 광고할 수 있는 것은
 * 두 표면이 함께 하는 일뿐이고, 웹이 못 하는 일을 여기 실으면 그 문장은 절반의
 * 화면에서 거짓말이 된다.
 */
export const THREAD_COMPOSER_PLACEHOLDER_KEY = "chat.thread.placeholder" satisfies PlainMessageKey;

// =============================================================================
// 키보드 힌트의 표기법 — 한 벌 (#1384 CRUN-3).
//
// ## 무엇이 갈라져 있었나 (실측, 웹)
//
//   sidebar/Sidebar.tsx:401      "⌘K"                                  text-meta
//   chat/Composer.tsx:894        "Enter로 보내기, Shift+Enter로 줄바꿈"   text-meta
//   timeline/MessageEditor.tsx:117 "Enter 저장 · Shift+Enter 줄바꿈 · Esc 취소"  text-timestamp
//
// 같은 종류의 정보가 **두 크기**(12px·11px)로 서고, **두 이음쇠**(쉼표·가운뎃점)를
// 쓰고, **두 문법**(「Enter로 보내기」·「Enter 저장」)으로 적혀 있었다. 셋 다 한
// 클라 안의 내부 불일치(디자인 시스템 §5.3, 10위)이고 기계가 안 잡는 축이다.
//
// ## 고른 표기: 산문. 테두리 친 kbd 칩이 아니다.
//
// 칩을 안 쓰는 이유는 취향이 아니라 §3 위계다: 이 시스템에서 **테두리는 컨트롤의
// 어포던스를 진다**(`--line-strong`, §3.3 의 프리미티브 분류). 누를 수 없는 글자에
// 테두리를 두르면 화면에서 가장 작은 것이 컨트롤의 옷을 입는다. 게다가 11~12px
// 글자를 칩으로 만들려면 닫힌 간격 격자(4·8·12…) 밖의 안쪽 여백이 필요해서
// 임의값이 들어오고, 그것은 프리플라이트 `arbitrary_tw` 가 막는 자리다.
//
// 그래서 표기는 넷으로 고정한다:
//
//   1. 역할  `text-meta` + `text-ink-muted` — 12px 하나. 11px(`text-timestamp`)은
//            묘비의 크기이지 안내의 크기가 아니다.
//   2. 이음쇠 `HINT_SEPARATOR` (` · `) 하나. 쉼표는 문장 안에서만 쓴다.
//   3. 문법  `<키>로 <동사>`. 키가 먼저 오는 이유는 눈이 찾는 것이 키라서다.
//   4. 폭    `wide-only`. 폰에는 ⌘도 Shift+Enter 도 없다(goal B6·B8 H4).
//
// 키 이름은 **키에 새겨진 대로** 적는다: `Enter` · `Shift+Enter` · `Esc` · `⌘K`.
// 조합 수식키는 기호로 붙여 쓰고(`⌘K`·`⌘⇧K`·`⌘,`) 이름 있는 키에 수식키가 붙으면
// `+` 로 잇는다(`Shift+Enter`) — 새 규칙이 아니라 이미 그렇게 적혀 있던 것에
// 이름을 붙인 것이고, 새 단축키는 이 티켓이 만들지 않는다.
//
// ## 이 표기가 **덮지 않는** 두 번째 어법 — 괄호 키 (툴팁 register)
//
// 위 규칙은 **화면에 상시로 서 있는 힌트 줄**의 것이다. 이 앱에는 그것과 나란히
// 사는 다른 어법이 하나 더 있고, 그것은 잘못 통일된 것이 아니라 **다른 자리**다:
//
//   sidebar/Sidebar.tsx:578   title="새 다이렉트 메시지 (⌘⇧K)"
//   sidebar/ProfileCard.tsx:106   title="설정 (⌘,)"
//   chat/Composer.tsx:838     title="메시지 보내기 (Enter)"
//
// 어법은 `<동작> (<키>)` — 힌트 줄과 **정반대 순서**이고, 그것이 맞다:
//
//   * 이것들은 `title`/툴팁이라 **컨트롤의 이름 뒤에 붙는 꼬리표**다. 이름이 먼저
//     오지 않으면 툴팁이 무엇에 대한 것인지가 뒤로 밀린다.
//   * 힌트 줄은 반대로 **키를 찾는 눈**이 읽는 줄이라 키가 앞에 선다.
//   * 툴팁은 포인터가 있어야 열리므로 폰에서 존재하지 않는다. `wide-only` 같은
//     접힘 규칙이 필요 없는 것도 그래서다.
//
// 그러니 다음에 통일하러 오는 사람에게: **이 셋을 힌트 줄 문법으로 바꾸지 마라.**
// 두 어법은 두 자리이고, 자리가 둘이면 어법도 둘인 것이 일관성이다. 반대로 새
// 툴팁을 지을 때는 셋과 같은 `<동작> (<키>)` 로 짓고, 새 힌트 줄은 위 넷으로 짓는다.
//
// 아래 줄이 값을 들고 `composerCopy.test.ts` 가 위 넷 중 문장에 해당하는
// 것(이음쇠·문법·대시 없음)을 **전수로** 잰다. 재지 않는 규약은 규약이 아니다.
// 툴팁 어법은 여기서 값을 들지 않는다 — 그 문장들은 컨트롤의 이름이라 컨트롤
// 옆에 살고, 이 파일이 그것까지 들면 버튼의 이름이 컴포저 카피 파일로 이사한다.
// =============================================================================

/** 힌트 조각을 잇는 하나의 이음쇠. */
export const HINT_SEPARATOR = " · ";

/**
 * 보낸 메시지를 고치는 입력창의 키 배치 설명. 새 글을 쓰는 입력창에는 이 줄이 없다(owner 2026-12-26).
 *
 * 세 조각인 것은 이 상자에만 Esc 가 있어서다: 컴포저의 Esc 는 멘션 목록과 인용을
 * 닫는 키라(`composerKeys.ts`) 「취소」가 아니고, 여기서는 편집 자체를 버린다.
 */
export const MESSAGE_EDITOR_KEYS_HINT_KEY = "chat.hint.editorKeys" satisfies PlainMessageKey;
