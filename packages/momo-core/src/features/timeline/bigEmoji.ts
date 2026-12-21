/**
 * 큰 이모지(R-9) — 이모지만 보낸 글인가, 몇 개인가.
 *
 * 앞뒤 빈칸을 뺀 본문이 **표준 이모지**와 그 사이 빈칸만으로 이루어졌을 때 그 개수를 센다. 1 ~ 3개면 화면이 본문의 두 배로
 * 그린다(`isBigEmojiBody`). 글자 · 숫자 · 문장 부호 · 링크 · 코드 · 인용 표시 · 팀 표현 낱말(`:이름:`)은 모두 이모지가
 * 아니므로 하나라도 섞이면 0이다 — 팀 표현의 크기 규칙(`../expressions/message.ts` `expressionMessageSize`)과 겹치는 자리가 없다.
 *
 * ## 왜 표인가
 *
 * 이음 이모지(가족 · 국기 · 피부색 · 변이 선택자)를 한 개로 세는 완전한 길은 `Intl.Segmenter` 인데, 폰의 실행 엔진(Hermes)에서
 * 보장되지 않는다(`pins.ts` `pinExcerpt` 와 같은 사정). 정규식의 유니코드 속성(`\p{…}`)도 기대지 않는다. 대신 코어의 이모지
 * 목록(`../emoji/emojiCatalog.json`, emojibase)에서 뽑은 표로 한 덩어리씩 읽는다:
 *
 * - 낱개 이모지: 이모지 꼴이 기본인 것(변이 선택자 U+FE0F 는 있어도 없어도 된다)과 **글자 꼴이 기본인 것**(©, ™, ❤, ‼ …).
 *   뒤의 것은 목록에 변이 선택자가 붙은 꼴로만 있으므로 그 꼴(또는 피부색)일 때만 이모지로 센다 — 맨 ™ 는 글자다.
 * - 피부색: 목록에서 피부색을 받는 바탕 글자 뒤에서만.
 * - 국기: 목록에 있는 두 글자 지역 짝만. 키캡: `#` `*` `0`–`9` + U+FE0F + U+20E3 꼴만. 태그 깃발: 목록의 셋만.
 * - 이음(ZWJ) 이모지: 피부색을 뺀 뼈대가 목록에 있어야 한다. 목록에 없는 이음은 거짓이다(모르는 것은 크게 만들지 않는다).
 * - 판: 그 이모지가 처음 나온 판(Emoji 버전)이 화면이 그릴 수 있는 판(`maxVersion`)보다 새것이면 거짓이다. 웹은 그림 글꼴의
 *   기준판(`BIG_EMOJI_WEB_MAX_VERSION`), 폰은 기기의 판을 넘긴다.
 *
 * 표는 손으로 고치지 않는다. 목록이 바뀌면 `bigEmoji.test.ts` 「표는 목록에서 뽑은 것과 같다」가 빨개지고, 그 시험의 실패 문구가
 * 새 표를 보여 준다. 표 밖의 것을 받아들이는 길은 없다.
 */

/** 크게 그리는 이모지 개수의 상한(시안 R-9). 넷부터는 보통 크기다. */
export const BIG_EMOJI_MAX = 3;

/**
 * 웹 · 맥 앱이 그릴 수 있는 이모지 판. 웹 고르개가 거르는 기준(`../emoji/catalog.ts` `parseWebCatalog` 의 17)과 같은 수다.
 * 시험이 둘이 같은지 잰다.
 */
export const BIG_EMOJI_WEB_MAX_VERSION = 17;

/** `deriveBigEmojiTables`(시험)가 목록에서 뽑는 표. 16진 코드포인트, 범위는 `a-b`, 이음 뼈대는 `.` 로 잇는다. */
export const BIG_EMOJI_TABLES = {
  emoji:
    "231a-231b 23e9-23ec 23f0 23f3 25fd-25fe 2614-2615 2648-2653 267f 2693 26a1 26aa-26ab 26bd-26be " +
    "26c4-26c5 26ce 26d4 26ea 26f2-26f3 26f5 26fa 26fd 2705 270a-270b 2728 274c 274e 2753-2755 2757 " +
    "2795-2797 27b0 27bf 2b1b-2b1c 2b50 2b55 1f004 1f0cf 1f18e 1f191-1f19a 1f201 1f21a 1f22f 1f232-1f236 " +
    "1f238-1f23a 1f250-1f251 1f300-1f320 1f32d-1f335 1f337-1f37c 1f37e-1f393 1f3a0-1f3ca 1f3cf-1f3d3 " +
    "1f3e0-1f3f0 1f3f4 1f3f8-1f3fa 1f400-1f43e 1f440 1f442-1f4fc 1f4ff-1f53d 1f54b-1f54e 1f550-1f567 " +
    "1f57a 1f595-1f596 1f5a4 1f5fb-1f64f 1f680-1f6c5 1f6cc 1f6d0-1f6d2 1f6d5-1f6d9 1f6dc-1f6df " +
    "1f6eb-1f6ec 1f6f4-1f6fc 1f7e0-1f7eb 1f7f0 1f90c-1f93a 1f93c-1f945 1f947-1f9af 1f9b4-1f9ff " +
    "1fa70-1fa7c 1fa80-1fac6 1fac8 1facc-1fadd 1fadf-1faeb 1faef-1fafa",
  textPresentation:
    "a9 ae 203c 2049 2122 2139 2194-2199 21a9-21aa 2328 23cf 23ed-23ef 23f1-23f2 23f8-23fa 24c2 " +
    "25aa-25ab 25b6 25c0 25fb-25fc 2600-2604 260e 2611 2618 261d 2620 2622-2623 2626 262a 262e-262f " +
    "2638-263a 2640 2642 265f-2660 2663 2665-2666 2668 267b 267e 2692 2694-2697 2699 269b-269c 26a0 26a7 " +
    "26b0-26b1 26c8 26cf 26d1 26d3 26e9 26f0-26f1 26f4 26f7-26f9 2702 2708-2709 270c-270d 270f 2712 2714 " +
    "2716 271d 2721 2733-2734 2744 2747 2763-2764 27a1 2934-2935 2b05-2b07 3030 303d 3297 3299 " +
    "1f170-1f171 1f17e-1f17f 1f202 1f237 1f321 1f324-1f32c 1f336 1f37d 1f396-1f397 1f399-1f39b " +
    "1f39e-1f39f 1f3cb-1f3ce 1f3d4-1f3df 1f3f3 1f3f5 1f3f7 1f43f 1f441 1f4fd 1f549-1f54a 1f56f-1f570 " +
    "1f573-1f579 1f587 1f58a-1f58d 1f590 1f5a5 1f5a8 1f5b1-1f5b2 1f5bc 1f5c2-1f5c4 1f5d1-1f5d3 " +
    "1f5dc-1f5de 1f5e1 1f5e3 1f5e8 1f5ef 1f5f3 1f5fa 1f6cb 1f6cd-1f6cf 1f6e0-1f6e5 1f6e9 1f6f0 1f6f3",
  modifierBases:
    "261d 26f9 270a-270d 1f385 1f3c2-1f3c4 1f3c7 1f3ca-1f3cc 1f442-1f443 1f446-1f450 1f466-1f469 " +
    "1f46b-1f478 1f47c 1f481-1f483 1f485-1f487 1f48f 1f491 1f4aa 1f574-1f575 1f57a 1f590 1f595-1f596 " +
    "1f645-1f647 1f64b-1f64f 1f6a3 1f6b4-1f6b6 1f6c0 1f6cc 1f90c 1f90f 1f918-1f91f 1f926 1f930-1f939 " +
    "1f93c-1f93e 1f977 1f9b5-1f9b6 1f9b8-1f9b9 1f9bb 1f9cd-1f9cf 1f9d1-1f9dd 1fac3-1fac5 1faf0-1fafa",
  zwjComponents: "1f9b0-1f9b3",
  flags:
    "AC AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS " +
    "BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CP CQ CR CU CV CW CX CY CZ DE DG DJ DK DM DO DZ " +
    "EA EC EE EG EH ER ES ET EU FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW " +
    "GY HK HM HN HR HT HU IC ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ " +
    "LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY " +
    "MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU " +
    "RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TA TC TD TF TG TH TJ TK TL TM TN " +
    "TO TR TT TV TW TZ UA UG UM UN US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW",
  keycaps: "#*0123456789",
  tags:
    "1f3f4.e0067.e0062.e0065.e006e.e0067.e007f 1f3f4.e0067.e0062.e0073.e0063.e0074.e007f " +
    "1f3f4.e0067.e0062.e0077.e006c.e0073.e007f",
  zwj:
    "1f344.1f7eb 1f34b.1f7e9 1f3c3.2640 1f3c3.2640.27a1 1f3c3.2642 1f3c3.2642.27a1 1f3c3.27a1 1f3c4.2640 " +
    "1f3c4.2642 1f3ca.2640 1f3ca.2642 1f3cb.2640 1f3cb.2642 1f3cc.2640 1f3cc.2642 1f3f3.1f308 1f3f3.26a7 " +
    "1f3f4.2620 1f408.2b1b 1f415.1f9ba 1f426.1f525 1f426.2b1b 1f43b.2744 1f441.1f5e8 1f468.1f33e " +
    "1f468.1f373 1f468.1f37c 1f468.1f393 1f468.1f3a4 1f468.1f3a8 1f468.1f3eb 1f468.1f3ed " +
    "1f468.1f430.1f468 1f468.1f466 1f468.1f466.1f466 1f468.1f467 1f468.1f467.1f466 1f468.1f467.1f467 " +
    "1f468.1f468.1f466 1f468.1f468.1f466.1f466 1f468.1f468.1f467 1f468.1f468.1f467.1f466 " +
    "1f468.1f468.1f467.1f467 1f468.1f469.1f466 1f468.1f469.1f466.1f466 1f468.1f469.1f467 " +
    "1f468.1f469.1f467.1f466 1f468.1f469.1f467.1f467 1f468.1f4bb 1f468.1f4bc 1f468.1f527 1f468.1f52c " +
    "1f468.1f680 1f468.1f692 1f468.1f91d.1f468 1f468.1f9af 1f468.1f9af.27a1 1f468.1f9b0 1f468.1f9b1 " +
    "1f468.1f9b2 1f468.1f9b3 1f468.1f9bc 1f468.1f9bc.27a1 1f468.1f9bd 1f468.1f9bd.27a1 1f468.1faef.1f468 " +
    "1f468.2695 1f468.2696 1f468.2708 1f468.2764.1f468 1f468.2764.1f48b.1f468 1f469.1f33e 1f469.1f373 " +
    "1f469.1f37c 1f469.1f393 1f469.1f3a4 1f469.1f3a8 1f469.1f3eb 1f469.1f3ed 1f469.1f430.1f469 " +
    "1f469.1f466 1f469.1f466.1f466 1f469.1f467 1f469.1f467.1f466 1f469.1f467.1f467 1f469.1f469.1f466 " +
    "1f469.1f469.1f466.1f466 1f469.1f469.1f467 1f469.1f469.1f467.1f466 1f469.1f469.1f467.1f467 " +
    "1f469.1f4bb 1f469.1f4bc 1f469.1f527 1f469.1f52c 1f469.1f680 1f469.1f692 1f469.1f91d.1f468 " +
    "1f469.1f91d.1f469 1f469.1f9af 1f469.1f9af.27a1 1f469.1f9b0 1f469.1f9b1 1f469.1f9b2 1f469.1f9b3 " +
    "1f469.1f9bc 1f469.1f9bc.27a1 1f469.1f9bd 1f469.1f9bd.27a1 1f469.1faef.1f469 1f469.2695 1f469.2696 " +
    "1f469.2708 1f469.2764.1f468 1f469.2764.1f469 1f469.2764.1f48b.1f468 1f469.2764.1f48b.1f469 " +
    "1f46e.2640 1f46e.2642 1f46f.2640 1f46f.2642 1f470.2640 1f470.2642 1f471.2640 1f471.2642 1f473.2640 " +
    "1f473.2642 1f477.2640 1f477.2642 1f481.2640 1f481.2642 1f482.2640 1f482.2642 1f486.2640 1f486.2642 " +
    "1f487.2640 1f487.2642 1f575.2640 1f575.2642 1f62e.1f4a8 1f635.1f4ab 1f636.1f32b 1f642.2194 " +
    "1f642.2195 1f645.2640 1f645.2642 1f646.2640 1f646.2642 1f647.2640 1f647.2642 1f64b.2640 1f64b.2642 " +
    "1f64d.2640 1f64d.2642 1f64e.2640 1f64e.2642 1f6a3.2640 1f6a3.2642 1f6b4.2640 1f6b4.2642 1f6b5.2640 " +
    "1f6b5.2642 1f6b6.2640 1f6b6.2640.27a1 1f6b6.2642 1f6b6.2642.27a1 1f6b6.27a1 1f926.2640 1f926.2642 " +
    "1f935.2640 1f935.2642 1f937.2640 1f937.2642 1f938.2640 1f938.2642 1f939.2640 1f939.2642 1f93c.2640 " +
    "1f93c.2642 1f93d.2640 1f93d.2642 1f93e.2640 1f93e.2642 1f9b8.2640 1f9b8.2642 1f9b9.2640 1f9b9.2642 " +
    "1f9cd.2640 1f9cd.2642 1f9ce.2640 1f9ce.2640.27a1 1f9ce.2642 1f9ce.2642.27a1 1f9ce.27a1 1f9cf.2640 " +
    "1f9cf.2642 1f9d1.1f33e 1f9d1.1f373 1f9d1.1f37c 1f9d1.1f384 1f9d1.1f393 1f9d1.1f3a4 1f9d1.1f3a8 " +
    "1f9d1.1f3eb 1f9d1.1f3ed 1f9d1.1f430.1f9d1 1f9d1.1f4bb 1f9d1.1f4bc 1f9d1.1f527 1f9d1.1f52c " +
    "1f9d1.1f680 1f9d1.1f692 1f9d1.1f91d.1f9d1 1f9d1.1f9af 1f9d1.1f9af.27a1 1f9d1.1f9b0 1f9d1.1f9b1 " +
    "1f9d1.1f9b2 1f9d1.1f9b3 1f9d1.1f9bc 1f9d1.1f9bc.27a1 1f9d1.1f9bd 1f9d1.1f9bd.27a1 1f9d1.1f9d1.1f9d2 " +
    "1f9d1.1f9d1.1f9d2.1f9d2 1f9d1.1f9d2 1f9d1.1f9d2.1f9d2 1f9d1.1fa70 1f9d1.1faef.1f9d1 1f9d1.2695 " +
    "1f9d1.2696 1f9d1.2708 1f9d1.2764.1f48b.1f9d1 1f9d1.2764.1f9d1 1f9d4.2640 1f9d4.2642 1f9d6.2640 " +
    "1f9d6.2642 1f9d7.2640 1f9d7.2642 1f9d8.2640 1f9d8.2642 1f9d9.2640 1f9d9.2642 1f9da.2640 1f9da.2642 " +
    "1f9db.2640 1f9db.2642 1f9dc.2640 1f9dc.2642 1f9dd.2640 1f9dd.2642 1f9de.2640 1f9de.2642 1f9df.2640 " +
    "1f9df.2642 1faf1.1faf2 26d3.1f4a5 26f9.2640 26f9.2642 2764.1f525 2764.1fa79",
  recent:
    "14:1f6dd 1f6de 1f6df 1f7f0 1f91d~ 1f979 1f9cc 1fa7b 1fa7c 1faa9 1faaa 1faab 1faac 1fab7 1fab8 1fab9 " +
    "1faba 1fac3 1fac3~ 1fac4 1fac4~ 1fac5 1fac5~ 1fad7 1fad8 1fad9 1fae0 1fae1 1fae2 1fae3 1fae4 1fae5 " +
    "1fae6 1fae7 1faf0 1faf0~ 1faf1 1faf1.200d.1faf2~ 1faf1~ 1faf2 1faf2~ 1faf3 1faf3~ 1faf4 1faf4~ " +
    "1faf5 1faf5~ 1faf6 1faf6~|15:1f426.200d.2b1b 1f6dc 1fa75 1fa76 1fa77 1fa87 1fa88 1faad 1faae 1faaf " +
    "1fabb 1fabc 1fabd 1fabf 1face 1facf 1fada 1fadb 1fae8 1faf7 1faf7~ 1faf8 " +
    "1faf8~|15.1:1f344.200d.1f7eb 1f34b.200d.1f7e9 1f3c3.200d.2640.200d.27a1 1f3c3.200d.2640.200d.27a1~ " +
    "1f3c3.200d.2642.200d.27a1 1f3c3.200d.2642.200d.27a1~ 1f3c3.200d.27a1 1f3c3.200d.27a1~ " +
    "1f426.200d.1f525 1f468.200d.1f9af.200d.27a1 1f468.200d.1f9af.200d.27a1~ 1f468.200d.1f9bc.200d.27a1 " +
    "1f468.200d.1f9bc.200d.27a1~ 1f468.200d.1f9bd.200d.27a1 1f468.200d.1f9bd.200d.27a1~ " +
    "1f469.200d.1f9af.200d.27a1 1f469.200d.1f9af.200d.27a1~ 1f469.200d.1f9bc.200d.27a1 " +
    "1f469.200d.1f9bc.200d.27a1~ 1f469.200d.1f9bd.200d.27a1 1f469.200d.1f9bd.200d.27a1~ 1f642.200d.2194 " +
    "1f642.200d.2195 1f6b6.200d.2640.200d.27a1 1f6b6.200d.2640.200d.27a1~ 1f6b6.200d.2642.200d.27a1 " +
    "1f6b6.200d.2642.200d.27a1~ 1f6b6.200d.27a1 1f6b6.200d.27a1~ 1f9ce.200d.2640.200d.27a1 " +
    "1f9ce.200d.2640.200d.27a1~ 1f9ce.200d.2642.200d.27a1 1f9ce.200d.2642.200d.27a1~ 1f9ce.200d.27a1 " +
    "1f9ce.200d.27a1~ 1f9d1.200d.1f9af.200d.27a1 1f9d1.200d.1f9af.200d.27a1~ 1f9d1.200d.1f9bc.200d.27a1 " +
    "1f9d1.200d.1f9bc.200d.27a1~ 1f9d1.200d.1f9bd.200d.27a1 1f9d1.200d.1f9bd.200d.27a1~ " +
    "1f9d1.200d.1f9d1.200d.1f9d2 1f9d1.200d.1f9d1.200d.1f9d2.200d.1f9d2 1f9d1.200d.1f9d2 " +
    "1f9d1.200d.1f9d2.200d.1f9d2 26d3.200d.1f4a5|16:1f1e8.1f1f6 1fa89 1fa8f 1fabe 1fac6 1fadc 1fadf " +
    "1fae9|17:1f468.200d.1f430.200d.1f468~ 1f468.200d.1faef.200d.1f468~ 1f469.200d.1f430.200d.1f469~ " +
    "1f469.200d.1faef.200d.1f469~ 1f46f.200d.2640~ 1f46f.200d.2642~ 1f46f~ 1f6d8 1f93c.200d.2640~ " +
    "1f93c.200d.2642~ 1f93c~ 1f9d1.200d.1f430.200d.1f9d1~ 1f9d1.200d.1fa70 1f9d1.200d.1fa70~ " +
    "1f9d1.200d.1faef.200d.1f9d1~ 1fa8a 1fa8e 1fac8 1facd 1faea 1faef|18:1f6d9 1fa8b 1fa8c 1fa8d 1facc " +
    "1fadd 1faeb 1faf9 1faf9~ 1fafa 1fafa~",
} as const;

const FE0F = 0xfe0f;
const ZWJ = 0x200d;
const KEYCAP = 0x20e3;
const BLACK_FLAG = 0x1f3f4;
const CANCEL_TAG = 0xe007f;

const isModifier = (cp: number | undefined) => cp !== undefined && cp >= 0x1f3fb && cp <= 0x1f3ff;
const isRegion = (cp: number | undefined) => cp !== undefined && cp >= 0x1f1e6 && cp <= 0x1f1ff;
const isTagChar = (cp: number | undefined) => cp !== undefined && cp >= 0xe0020 && cp <= 0xe007e;
const isSpace = (cp: number) => /\s/.test(String.fromCodePoint(cp));
const hex = (cp: number) => cp.toString(16);

interface Tables {
  emoji: ReadonlySet<number>;
  text: ReadonlySet<number>;
  modifierBases: ReadonlySet<number>;
  zwjComponents: ReadonlySet<number>;
  flags: ReadonlySet<string>;
  keycaps: ReadonlySet<number>;
  tags: ReadonlySet<string>;
  zwj: ReadonlySet<string>;
  recent: ReadonlyMap<string, number>;
}

function rangeSet(source: string): Set<number> {
  const out = new Set<number>();
  for (const part of source.split(" ")) {
    if (part === "") continue;
    const [from, to = from] = part.split("-");
    for (let cp = parseInt(from, 16); cp <= parseInt(to, 16); cp += 1) out.add(cp);
  }
  return out;
}

const words = (source: string) => new Set(source.split(" ").filter((word) => word !== ""));

let parsed: Tables | null = null;
function tables(): Tables {
  if (parsed !== null) return parsed;
  const recent = new Map<string, number>();
  for (const group of BIG_EMOJI_TABLES.recent.split("|")) {
    const [version, keys = ""] = group.split(":");
    for (const key of words(keys)) recent.set(key, Number(version));
  }
  parsed = {
    emoji: rangeSet(BIG_EMOJI_TABLES.emoji),
    text: rangeSet(BIG_EMOJI_TABLES.textPresentation),
    modifierBases: rangeSet(BIG_EMOJI_TABLES.modifierBases),
    zwjComponents: rangeSet(BIG_EMOJI_TABLES.zwjComponents),
    flags: words(BIG_EMOJI_TABLES.flags),
    keycaps: new Set(Array.from(BIG_EMOJI_TABLES.keycaps, (ch) => ch.codePointAt(0) ?? -1)),
    tags: words(BIG_EMOJI_TABLES.tags),
    zwj: words(BIG_EMOJI_TABLES.zwj),
    recent,
  };
  return parsed;
}

interface Element {
  base: number;
  modified: boolean;
  end: number;
}

/** 이모지 한 알(바탕 + 피부색 또는 변이 선택자). 이음 안에서만 머리 · 수염 같은 부품을 받는다. */
function readElement(t: Tables, cps: readonly number[], at: number, inZwj: boolean): Element | null {
  const base = cps[at];
  if (base === undefined) return null;
  const known = t.emoji.has(base) || t.text.has(base) || (inZwj && t.zwjComponents.has(base));
  if (!known) return null;
  let end = at + 1;
  let modified = false;
  let selected = false;
  if (isModifier(cps[end])) {
    if (!t.modifierBases.has(base)) return null;
    modified = true;
    end += 1;
  } else if (cps[end] === FE0F) {
    selected = true;
    end += 1;
  }
  // 글자 꼴이 기본인 글자는 변이 선택자나 피부색이 붙어야 이모지로 선다.
  if (t.text.has(base) && !modified && !selected) return null;
  return { base, modified, end };
}

/** `at` 에서 이모지 한 덩어리를 읽는다. 끝 자리와 판 표의 열쇠(피부색을 뺀 뼈대)를 돌려준다. 목록 밖이면 null. */
function readCluster(t: Tables, cps: readonly number[], at: number): { end: number; key: string } | null {
  const first = cps[at];
  if (first === undefined) return null;
  if (isRegion(first)) {
    const second = cps[at + 1];
    if (second === undefined || !isRegion(second)) return null;
    const code = String.fromCharCode(first - 0x1f1e6 + 65, second - 0x1f1e6 + 65);
    return t.flags.has(code) ? { end: at + 2, key: `${hex(first)}.${hex(second)}` } : null;
  }
  if (t.keycaps.has(first)) {
    return cps[at + 1] === FE0F && cps[at + 2] === KEYCAP ? { end: at + 3, key: `${hex(first)}.${hex(KEYCAP)}` } : null;
  }
  if (first === BLACK_FLAG && isTagChar(cps[at + 1])) {
    let end = at + 1;
    while (isTagChar(cps[end])) end += 1;
    if (cps[end] !== CANCEL_TAG) return null;
    const key = cps.slice(at, end + 1).map(hex).join(".");
    return t.tags.has(key) ? { end: end + 1, key } : null;
  }
  const head = readElement(t, cps, at, false);
  if (head === null) return null;
  const elements = [head];
  let end = head.end;
  while (cps[end] === ZWJ) {
    const next = readElement(t, cps, end + 1, true);
    if (next === null) return null;
    elements.push(next);
    end = next.end;
  }
  const modified = elements.some((element) => element.modified) ? "~" : "";
  if (elements.length === 1) return { end, key: hex(head.base) + modified };
  if (!t.zwj.has(elements.map((element) => hex(element.base)).join("."))) return null;
  return { end, key: elements.map((element) => hex(element.base)).join(`.${hex(ZWJ)}.`) + modified };
}

/**
 * 본문이 이모지와 빈칸만으로 이루어졌으면 이모지 개수, 아니면 0. `limit` 개를 넘는 것을 알면 더 읽지 않고 `limit + 1` 을 돌려준다.
 * `maxVersion` 은 화면이 그릴 수 있는 Emoji 판이다(더 새 이모지는 목록 밖으로 본다).
 */
export function emojiOnlyCount(body: string, maxVersion: number, limit = BIG_EMOJI_MAX): number {
  const t = tables();
  const cps = Array.from(body, (ch) => ch.codePointAt(0) ?? 0);
  let count = 0;
  let at = 0;
  while (at < cps.length) {
    if (isSpace(cps[at])) {
      at += 1;
      continue;
    }
    const cluster = readCluster(t, cps, at);
    if (cluster === null) return 0;
    const since = t.recent.get(cluster.key);
    if (since !== undefined && since > maxVersion) return 0;
    count += 1;
    if (count > limit) return count;
    at = cluster.end;
  }
  return count;
}

/** 크게 그릴 글인가: 이모지만 1 ~ 3개. 빈 본문 · 빈칸뿐인 본문은 거짓이다. 저장되는 본문은 건드리지 않는다(그리는 크기만). */
export function isBigEmojiBody(body: string | null | undefined, maxVersion: number): boolean {
  if (body === null || body === undefined) return false;
  const count = emojiOnlyCount(body, maxVersion);
  return count >= 1 && count <= BIG_EMOJI_MAX;
}
