import { describe, expect, it } from "vitest";
import lexicon from "./suggestLexicon.json";
import { expressionMeaningForTag, expressionsForWord, expressionSuggestItems, expressionSuggestLine, indexExpressionSuggest, readExpressionSuggestText } from "./suggestMeaning";

// 실제 대화가 아닌 예문. 유사한 업무 문장이 한 뜻이라도 잘못 건드리면 실패한다.
const cases: [keyof typeof lexicon.meanings, string[], string][] = [
  ["laugh", ["ㅋㅋ", "웃겨", "빵터짐", "웃기네", "웃겼어요"], "웃긴 자료"],
  ["sad", ["슬퍼", "눈물나", "ㅠㅠ", "속상해", "엉엉"], "슬픈 사연"],
  ["thanks", ["고마워", "감사합니다", "ㄱㅅ", "땡큐", "감사해요"], "감사팀"],
  ["congrats", ["축하해요", "ㅊㅋ", "추카", "경축", "축하드립니다"], "축하금 신청"],
  ["sorry", ["미안", "죄송해요", "ㅈㅅ", "쏘리", "사과드립니다"], "미안하다고"],
  ["tired", ["피곤해", "힘들어", "지쳤어", "한숨", "지침"], "피곤한데"],
  ["sleepy", ["졸려", "잠와", "하암", "쿨쿨", "졸립다"], "졸린 눈"],
  ["night", ["잘자", "굿밤", "꿀잠", "굿나잇", "주무세요"], "야간 근무"],
  ["hungry", ["배고파", "출출해", "꼬르륵", "허기져", "배고픔"], "배고프지 않아요"],
  ["angry", ["화나", "열받아", "빡쳐", "킹받네", "짜증나"], "화난다고"],
  ["surprise", ["헐", "헉", "깜짝이야", "깜놀", "놀랐어요"], "놀라운 소식"],
  ["good", ["좋아", "최고야", "굿", "신나", "행복해"], "좋아요를"],
  ["ok", ["넵", "ㅇㅋ", "알겠어요", "오케이", "인정"], "확인 버튼"],
  ["hello", ["안녕", "안녕하세요", "하이", "반가워", "굿모닝"], "안녕하신지"],
  ["bye", ["잘가", "내일봐요", "빠이", "또봐", "ㅂㅂ"], "바이러스"],
  ["cheer", ["화이팅", "힘내", "응원해요", "아자아자", "가즈아"], "응원단"],
  ["praise", ["수고했어요", "고생했어", "잘했어요", "잘했다", "ㅅㄱ"], "수고비"],
  ["please", ["제발", "부탁해요", "굽신굽신", "도와주세요", "플리즈"], "부탁드린 자료"],
  ["love", ["사랑해", "하뚜", "애정해요", "러브유", "뽀뽀"], "사랑하는"],
  ["wait", ["잠시만요", "잠깐만", "기다려줘", "기둘", "ㄱㄷ"], "대기열"],
  ["sweat", ["당황했어", "난감해", "땀", "삐질", "아차"], "당황스러운"],
  ["think", ["고민중", "생각중", "헷갈려", "애매하네", "흐음"], "고민거리"],
  ["done", ["끝났다", "다했어", "완료했어요", "끝냈어", "해결했습니다"], "완료일"],
  ["scared", ["무서워", "두렵다", "소름돋아", "덜덜", "오싹해"], "공포증"],
  ["stuffy", ["답답해", "갑갑해", "막막하네", "속터져", "답답하다"], "답답한"],
  ["clap", ["박수", "짝짝", "박수쳐", "기립박수", "박수갈채"], "박수근"],
  ["nervous", ["긴장돼", "떨려", "불안해", "조마조마", "초조해"], "긴장감"],
  ["smug", ["으쓱", "에헴", "뻔뻔해", "당당하다", "능청스럽네"], "담당자"],
  ["ship", ["배포했어요", "출시됐어요", "배포완료", "릴리스완료", "배포끝"], "배포 일정"],
  ["overtime", ["야근", "야근각", "야근중", "밤샜어", "철야"], "야근비"],
  ["checked", ["확인했어요", "확인했습니다", "봤어요", "잘 받았어요", "확인완료"], "확인 요청서"],
  ["acknowledged", ["접수했어요", "접수했습니다", "접수했어", "접수완료", "접수했음"], "접수 기간"],
  ["away", ["잠시 자리 비워요", "금방 올게요", "잠깐 다녀올게요", "자리비움", "잠시 비울게요"], "자리 배치도"],
  ["meeting", ["회의 중이에요", "미팅중", "회의중입니다", "회의 중", "통화중이에요"], "회의록 공유드립니다"],
  ["again", ["또 회의야", "또 회의", "또 미팅이야", "회의 또", "회의만 하네"], "회의 일정 변경"],
  ["almost", ["거의 다 됐어요", "거의 다 했어", "거의 끝났어요", "다 돼가요", "막바지예요"], "거의 다 된 상태"],
  ["stuck", ["막혔어요", "막힘", "막혔다", "안 풀려요", "막혀버렸어"], "차량 통행 제한"],
  ["retry", ["다시 해 볼게요", "재시도할게요", "다시 할게요", "다시 갑니다", "다시 도전"], "재시도 횟수"],
  ["fixed", ["고쳤어요", "수정했어요", "고쳤다", "버그 잡았다", "수정완료"], "수정 요청"],
  ["bug", ["버그", "버그다", "버그났어", "버그예요", "버그 발견"], "버그 목록"],
  ["rollback", ["롤백했어요", "되돌렸어요", "롤백합니다", "롤백완료", "되돌릴게요"], "롤백 계획"],
  ["unsaved", ["저장 안 했어", "저장을 깜빡했어", "저장 못 했어요", "저장 안 됨", "다 날아갔어"], "저장 위치"],
  ["deadline", ["마감", "마감이야", "마감임박", "마감이다", "마감 코앞"], "마감일 변경"],
  ["urgent", ["급해요", "급하다", "급해", "빨리요", "초긴급"], "긴급 점검 안내"],
  ["monday", ["월요일", "월요병", "월요일이다", "벌써 월요일", "월욜"], "월요일 회의 일정"],
  ["friday", ["금요일", "불금", "드디어 금요일", "금욜이다", "금요일이야"], "금요일까지"],
  ["offwork", ["퇴근해요", "퇴근합니다", "칼퇴", "퇴근할게요", "퇴근이다"], "퇴근 시간 변경"],
  ["commute", ["출근했어요", "출근길", "출근합니다", "출근완료", "출근중"], "출근 시간 기록"],
  ["remote", ["재택", "재택근무중", "재택이에요", "재택합니다", "재택근무예요"], "재택근무 규정"],
  ["late", ["지각이다", "늦었어요", "지각각", "좀 늦을게요", "지각했어"], "지각 처리 기준"],
  ["vacation", ["휴가", "휴가예요", "휴가중", "연차입니다", "휴가 갑니다"], "휴가 신청서"],
  ["lunch", ["점심", "점심 먹자", "맛점", "점심 먹으러 가요", "맛점하세요"], "점심시간 변경 안내"],
  ["coffee", ["커피", "커피 한잔", "아아 수혈", "커피 마실래", "커피가 필요해"], "커피머신 고장"],
  ["snack", ["간식", "간식타임", "당 떨어져", "과자 먹자", "간식 먹자"], "간식비 정산"],
  ["midnight", ["야식", "야식 먹자", "야식각", "야식 땡긴다", "야식타임"], "야식비 한도"],
  ["cold", ["추워", "춥다", "춥네요", "얼어 죽겠다", "추워요"], "추운 날씨"],
  ["hot", ["더워", "덥다", "더워요", "녹겠다", "쪄죽겠다"], "더운 공기"],
  ["rain", ["비 온다", "비와", "비 오네요", "비가 와요", "비오네"], "비용"],
  ["sick", ["아파", "아파요", "몸살났어요", "컨디션이 안 좋아요", "감기걸렸어"], "아픈 부위"],
  ["rest", ["쉬어요", "좀 쉴게요", "쉬자", "쉬어가요", "쉬세요"], "휴식 공간"],
  ["peek", ["눈치", "눈치보여", "눈치보는중", "슬금슬금", "눈치 보이네"], "눈치채면"],
  ["innocent", ["모른 척", "시치미", "모르는척", "못 본 척", "난 몰라"], "모르는 사람"],
  ["secret", ["비밀", "비밀이야", "비밀이에요", "우리끼리만", "비밀로 해줘"], "비밀번호"],
  ["awesome", ["대박", "대박이다", "대박이네", "대박이야", "대박이에요"], "대박상사"],
  ["disbelief", ["어이없어", "어이가 없다", "황당해", "기가 막혀", "얼탱이없네"], "황당한 일"],
  ["envy", ["부럽다", "부러워", "부럽네요", "부럽", "부럽습니다"], "부러운 점"],
  ["proud", ["자랑", "자랑할래", "뿌듯해", "뿌듯하다", "자랑해도 돼"], "자랑스러운"],
  ["blush", ["민망해", "민망하다", "민망하네", "부끄러워", "창피해"], "민망한 상황"],
  ["awkward", ["머쓱", "머쓱해", "뻘쭘해", "멋쩍어", "멋쩍다"], "어색한 부분"],
  ["refuse", ["거절할게요", "사양할게요", "패스할게요", "전 패스", "싫어요"], "거절 사유"],
  ["nope", ["안 돼요", "안돼", "안됩니다", "안 돼", "절대 안돼"], "안 되는 이유"],
  ["unsure", ["글쎄요", "글쎄", "글쎄다", "글쎄용", "글쎄올시다"], "글쓰기"],
  ["unknown", ["모르겠어요", "몰라요", "몰라", "모르겠다", "잘 모르겠어"], "모르는 단어"],
  ["curious", ["궁금해", "궁금하다", "궁금해요", "궁금한데요", "뭐야"], "궁금한 점"],
  ["expect", ["기대돼", "기대된다", "기대돼요", "기대합니다", "기대되네요"], "기대 효과"],
  ["excited", ["설레", "설레요", "설렌다", "설레네", "심쿵"], "설계도"],
  ["waiting", ["기다릴게요", "기다리고 있어요", "기다리는 중", "기다릴게", "대기중"], "대기 시간"],
  ["nudge", ["답장해줘", "답장 주세요", "계신가요", "답장좀", "어디세요"], "답장 기한"],
  ["apology", ["미안하지만", "죄송하지만", "죄송한데", "미안한데", "미안한데요"], "사과문"],
  ["fine", ["괜찮아요", "괜찮아", "정말 괜찮아", "진짜 괜찮아요", "괜찮습니다"], "괜찮은지"],
  ["notfine", ["안 괜찮아", "안 괜찮아요", "사실 안 괜찮아", "괜찮지 않아", "괜찮은 척"], "괜찮지 않은 경우"],
  ["holding", ["참는중", "참고 있어요", "참자", "참아야지", "꾹 참고 있어"], "참고 자료"],
  ["exhausted", ["녹초", "파김치", "완전 방전", "기진맥진", "넉다운"], "방전 전압"],
  ["escape", ["도망가자", "도망갈래", "튀자", "도망가는중", "도망쳐"], "도망가는"],
  ["help", ["살려줘", "살려주세요", "살려주세여", "사람살려", "살려줘요"], "지원 요청서"],
  ["handoff", ["맡겼어요", "맡겼어", "맡겼습니다", "넘겼어요", "부탁해 뒀어요"], "담당자 변경"],
  ["yourcall", ["알아서 해줘", "알아서 해주세요", "맡길게요", "믿고 맡길게요", "편한 대로 해요"], "위임장"],
  ["lying", ["누워있어", "누웠어요", "눕고싶다", "드러눕자", "누워있는중"], "누워 있는 사진"],
  ["newyear", ["새해", "새해 복 많이 받으세요", "새해복", "새복많", "해피뉴이어"], "새해 예산안"],
  ["birthday", ["생일", "생축", "생일 축하해", "생일축하합니다", "생일 축하드려요"], "생일자 목록"],
  ["flowers", ["꽃다발", "축하꽃", "꽃 받으세요", "축하 꽃다발", "꽃을 드립니다"], "꽃병"],
  ["toast", ["건배", "짠", "건배하자", "건배해요", "치얼스"], "건배사"],
  ["focus", ["집중중", "집중할게요", "몰입중", "집중하자", "열일중"], "집중 시간 설정"],
  ["workout", ["운동중", "오운완", "운동 가요", "운동완료", "헬스장 갑니다"], "운동장"],
  ["money", ["돈", "돈이 없어", "돈주세요", "텅장", "돈벌자"], "비용 정산"],
  ["payday", ["월급", "월급날", "월급 들어왔다", "월급날이다", "월급루팡"], "월급 명세서"],
  ["parcel", ["택배", "택배왔다", "배송완료", "택배 왔어요", "택배도착"], "택배사 연락처"],
  ["weekend", ["주말", "주말이다", "즐거운 주말", "즐주", "주말 잘 보내세요"], "주말 근무표"],
  ["giggle", ["킥킥", "히히", "헤헤", "키득키득", "풉"], "키보드"],
  ["tears", ["울컥", "울고싶다", "울었어", "울먹울먹", "울고싶어"], "울산"],
  ["bow", ["꾸벅", "꾸벅인사", "고개숙여 감사드립니다", "감사인사", "감사의 인사"], "인사 평가"],
  ["nap", ["낮잠", "낮잠잘래", "한숨 잘게요", "좀 잘게요", "낮잠중"], "낮잠 시간"],
  ["drool", ["군침", "맛있겠다", "침고여", "맛있어", "냠냠"], "맛있는 메뉴"],
  ["fuming", ["분노", "폭발직전", "분노한다", "울화통터져", "화가 난다"], "분노 조절"],
  ["wave", ["손인사", "손흔들기", "손흔들어요", "손을 흔들어요", "손인사해요"], "손잡이"],
  ["encouragement", ["토닥토닥", "토닥", "잘될거야", "괜찮을거야", "기운내"], "위로 이동"],
  ["heart", ["하트", "하트하트", "손하트", "하트뿅", "핑크하트"], "하트 모양"],
  ["shiver", ["얼어붙었어", "꽁꽁 얼었어", "추워서 떨려", "얼겠다", "손이 시려"], "동결 기준"],
  ["breaktime", ["쉬는시간", "잠깐 쉬자", "쉬었다 가자", "휴식중", "쉬는중입니다"], "휴식 시간 안내"],
  ["umbrella", ["우산", "우산 챙기세요", "우산 챙겨", "우산없어", "우산 가져가요"], "우산 대여소"],
  ["welcome", ["환영해요", "어서 오세요", "환영합니다", "어서 와", "웰컴"], "환영 인사말"],
  ["anytime", ["별말씀을요", "천만에요", "뭘요", "아닙니다", "별거 아니에요"], "별말 없이"],
  ["agree", ["맞아요", "저도요", "그러게요", "동의합니다", "공감해요"], "번호가 맞아요"],
  ["volunteer", ["제가 할게요", "해 둘게요", "해 놓을게요", "제가 해 볼게요", "맡을게요"], "내일 결재할게요"],
  ["later", ["이따 답할게요", "나중에 볼게요", "이따 볼게요", "확인해 볼게요", "좀 이따 연락할게요"], "이따 회의실에서"],
  ["working", ["작업 중이에요", "하는 중이에요", "진행 중", "하고 있어요", "작업하고 있습니다"], "작업 중지 안내"],
  ["checking", ["확인 중이에요", "보고 있어요", "검토 중", "살펴보는 중입니다", "확인하고 있어요"], "확인 중인 항목"],
  ["start", ["시작할게요", "ㄱㄱ", "시작합니다", "고고", "출발"], "시작 시간"],
  ["sent", ["보냈어요", "올렸어요", "전송 완료", "보내 드렸어요", "공유했어요"], "회의록 올렸어요"],
  ["final", ["진짜 최종", "최최종", "최종본", "이게 진짜 최종", "최종입니다"], "최종 일정"],
  ["success", ["해냈어요", "드디어", "성공", "해냈다", "드디어 됐다"], "로그인 성공"],
  ["hug", ["안아 줄게요", "꼬옥", "안아 줘", "포옹", "꼭 안아 드릴게요"], "포옹 장면"],
  ["getwell", ["얼른 나으세요", "쾌차하세요", "푹 쉬세요", "몸조리 잘하세요", "빨리 나아"], "쾌유 기원 문구"],
  ["myfault", ["제 실수예요", "제가 잘못했어요", "내 탓이야", "제 잘못입니다", "제가 놓쳤네요"], "실수로 닫은 창"],
  ["question", ["질문 있어요", "질문이 있습니다", "질문 하나만요", "물어봐도 돼요", "질문이요"], "질문 목록"],
  ["share", ["링크 주세요", "공유해 주세요", "보내 주세요", "자료 좀 주세요", "여기요"], "회의록 공유드립니다"],
  ["review", ["리뷰 부탁해요", "봐 주세요", "검토 부탁드립니다", "확인 부탁해요", "한번 봐 줘"], "리뷰 요청 목록"],
  ["error", ["오류 났어요", "에러예요", "오류 발생", "터졌어요", "에러가 나요"], "오류 메시지"],
  ["confused", ["이해가 안 돼요", "무슨 말이에요", "이해 못 했어요", "뭔 소리야", "이해 불가"], "이해 관계자"],
  ["silence", ["답이 없네요", "감감무소식", "읽씹", "답장이 안 와요", "아무도 없나요"], "답이 없는 문제"],
  ["overload", ["할 일이 산더미", "바빠요", "정신없어", "일이 너무 많아요", "일 폭탄"], "많은 업무량"],
  ["launch", ["오픈했어요", "런칭했어요", "론칭합니다", "서비스 오픈", "드디어 오픈"], "오픈 일정"],
  ["really", ["진짜요?", "정말요?", "실화냐", "레알?", "진심이야?"], "진짜 이름"],
  ["speechless", ["할 말이 없어요", "말문이 막혔어요", "어버버", "말잇못", "말을 잃었다"], "말이 없는 편"],
  ["green", ["시험 초록", "테스트 통과", "전부 통과", "테스트 성공", "초록불"], "신호등이 초록불"],
  ["red", ["시험 빨강", "테스트 실패", "테스트 깨졌어요", "빌드 실패", "빨간불"], "신호등이 빨간불"],
  ["down", ["서버 죽음", "서버가 죽었어요", "서버 다운", "서버 터졌어요", "장애 발생"], "서버 점검"],
  ["hotfix", ["긴급 수정", "핫픽스", "긴급 패치", "급한 수리", "불 끄는 중"], "핫픽스 일정"],
  ["local", ["제 자리에선 돼요", "제 컴에선 돼요", "로컬에선 돼요", "저는 되는데요", "내 컴에서는 돼"], "로컬 환경"],
  ["approved", ["코드 좋아요", "코드 좋네요", "승인합니다", "머지하세요", "리뷰 완료"], "코드 검토 일정"],
  ["command", ["해 줘", "실행해 줘", "시작해 주세요", "진행해 줘", "처리해 주세요"], "실행 결과"],
  ["againplease", ["다시 해 줘", "한 번 더 해 주세요", "다시 해 봐", "재시도해 줘", "다시 부탁해요"], "다시 보기"],
  ["stop", ["멈춰", "그만", "중지해 줘", "멈춰 주세요", "중단해"], "정지 버튼"],
  ["allow", ["허락할게", "해도 돼요", "허용합니다", "진행해도 돼", "해도 좋아요"], "접근 권한 허용"],
  ["random", ["엉뚱해요", "뜬금없네", "갑자기?", "뜬금포", "웬일이야"], "엉뚱한 답"],
  ["joke", ["농담이에요", "장난이야", "뻥이야", "농담입니다", "장난이에요"], "농담 같은 말"],
  ["nonsense", ["아무 말", "아무말 대잔치", "헛소리", "주절주절", "아무 말이나 해 봐"], "아무 말 없이"],
  ["holiday", ["명절 잘 보내세요", "즐거운 추석", "풍성한 한가위", "즐거운 명절", "연휴 잘 보내요"], "명절 배송 안내"],
  ["snow", ["눈 와요", "눈이 온다", "눈 오네요", "첫눈", "눈 내린다"], "눈 검사"],
  ["salute", ["충성", "예썰", "분부대로", "명을 받들겠습니다", "넵 대장님"], "고객 충성도"],
  ["melted", ["녹았어요", "흐물흐물", "축 늘어짐", "녹아내렸어요", "바닥과 한 몸"], "회의 녹음"],
  ["enroute", ["가는 중이에요", "곧 도착해요", "뛰어가는 중", "거의 도착", "가고 있어요"], "도착지 입력"],
  ["reschedule", ["회의를 옮겨요", "미팅 미룰까요", "시간 바꿀까요", "회의 취소", "다음에 하시죠"], "주문 취소됐어요"],
  ["mute", ["음소거", "지금 말 못 해요", "통화 어려워요", "마이크 꺼짐", "안 들려요"], "마이크 설정"],
];

const empty = indexExpressionSuggest([]);
function read(text: string) {
  const { word } = readExpressionSuggestText(text, null, empty, true);
  return word && word !== "pending" ? word : null;
}

describe("닫힌 낱말표", () => {
  it("모든 뜻에 예문과 한 단계 이웃이 있다", () => {
    expect(cases.map(([key]) => key)).toEqual(Object.keys(lexicon.meanings));
    for (const [key, entry] of Object.entries(lexicon.meanings)) {
      expect(entry.neighbors.length).toBeGreaterThan(0);
      for (const neighbor of entry.neighbors) {
        expect(neighbor).not.toBe(key);
        expect(Object.hasOwn(lexicon.meanings, neighbor)).toBe(true);
      }
    }
  });

  it.each(cases)("%s — 말 다섯, 헷갈리는 말, 영어, 직접 붙인 열쇠", (key, hits, miss) => {
    const item = { id: "1", name: "fox_one", displayName: "", tags: [key] };
    const index = indexExpressionSuggest([item]);
    expect(expressionMeaningForTag(key)).toBe(key);
    expect(read(miss), miss).toBeNull();
    const { en } = lexicon.meanings[key];
    expect(new Set(en).size).toBeGreaterThanOrEqual(3);
    expect(en.length).toBeLessThanOrEqual(8);
    for (const text of [...hits, ...en]) {
      const word = read(text);
      expect(word?.meaning, text).toBe(key);
      expect(expressionMeaningForTag(text), text).toBe(key);
      expect(expressionSuggestItems(index, word!), text).toEqual([item]);
    }
  });
});

describe("표에 없는 꼴과 업무 문장", () => {
  it("영어는 낱말 그대로만, 붙여 친 웃음·눈물은 본뜻을 유지한다", () => {
    for (const [text, meaning] of [
      ["LGTM", "checked"], ["오늘은 WFH", "remote"], ["brbㅋㅋ", "away"],
      ["급해요ㅠㅠ", "urgent"], ["회의 중이에요ㅋㅋ", "meeting"], ["거의 다 됬어요", "almost"],
      ["다시 해 볼께요", "retry"], ["생일ㅊㅋ", "birthday"], ["확인햇어요", "checked"],
    ]) expect(read(text)?.meaning, text).toBe(meaning);
    for (const text of ["lgtms", "l-g-t-m", "lgtmlgtm", "개brb", "coffeehouse", "wfh로그", "@brb", "`lgtm", "not good"]) {
      expect(read(text), text).toBeNull();
    }
    expect(expressionMeaningForTag("constructor")).toBeNull();
  });

  it("이름말은 손이 쉴 때만, 이어진 문장은 그대로 둔다", () => {
    for (const text of ["배포", "점심", "커피", "회의", "마감", "돈", "월급", "비", "택배", "bug", "deadline"]) {
      expect(read(text)?.sure, text).toBe(false);
    }
    for (const text of ["네이버 로그인이 안 돼요", "오류 원인을 찾았어요", "뉴스 봤어요?", "답답한 흐름을 고쳤어요",
      "고맙긴 한데 이번엔 괜찮아요", "회의록 공유드립니다", "점심시간 변경 안내", "배포 일정", "커피머신 고장", "비용"]) {
      expect(read(text), text).toBeNull();
    }
  });
});

function picture(id: string, tag: string, gif = false) {
  return { id, name: id, displayName: "", tags: [tag], media: { large: { mime: gif ? "image/gif" : "image/png" } } };
}
const deadline = { meaning: "deadline", keyword: "마감" };
const ids = (items: readonly { id: string }[]) => items.map((item) => item.id);

describe("추천 한 줄", () => {
  it("이웃은 정확한 그림 뒤에 둘만, 이웃의 이웃은 넣지 않는다", () => {
    const neighbors = [picture("a", "급해요"), picture("b", "urgent", true), picture("c", "긴급"), picture("d", "땀")];
    const exact = picture("z", "deadline");
    const use = { picked: { deadline: ["c"] }, recent: ["b"], favorites: ["a"] };
    expect(ids(expressionSuggestItems(indexExpressionSuggest([...neighbors, exact]), deadline, use))).toEqual(["z", "c", "b"]);
    expect(ids(expressionSuggestItems(indexExpressionSuggest(neighbors), deadline, use))).toEqual(["c", "b"]);
    const many = [..."uvwxy"].map((id) => picture(id, "마감"));
    expect(expressionSuggestItems(indexExpressionSuggest([...neighbors, ...many]), deadline, use)).toEqual(many);
    expect(expressionsForWord(indexExpressionSuggest(neighbors), "마감")).toEqual([]);
  });

  it("축하와 위로, 괜찮음과 안 괜찮음은 섞이지 않는다", () => {
    const index = indexExpressionSuggest([picture("one", "축하"), picture("two", "토닥"), picture("yes", "괜찮아"), picture("no", "안 괜찮아")]);
    for (const [text, id] of [["축하해요", "one"], ["토닥토닥", "two"], ["괜찮아", "yes"], ["안 괜찮아", "no"]]) {
      const { word } = readExpressionSuggestText(text, null, index, true);
      expect(word && word !== "pending" && ids(expressionSuggestItems(index, word)), text).toEqual([id]);
    }
  });

  it("여러 세트면 두 장씩, 단일 세트면 다섯 장까지 GIF도 함께 선다", () => {
    const cats = [..."abcdef"].map((letter) => picture("cat_" + letter, "마감", letter === "f"));
    const dogs = [..."abc"].map((letter) => picture("dog_" + letter, "마감"));
    const use = { recent: ["cat_c"], favorites: ["dog_b"] };
    expect(ids(expressionSuggestItems(indexExpressionSuggest(cats), deadline, use))).toEqual(["cat_c", "cat_a", "cat_b", "cat_d", "cat_f"]);
    // 다른 앞머리가 하나뿐인 낱개는 두 번째 세트가 아니다.
    expect(expressionSuggestItems(indexExpressionSuggest([...cats, dogs[0]]), deadline, use)).toHaveLength(5);
    expect(ids(expressionSuggestItems(indexExpressionSuggest([...cats, ...dogs]), deadline, use))).toEqual(["cat_c", "dog_b", "cat_f", "dog_a"]);
  });

  it("앞 낱말과 이웃까지 합쳐도 한 세트에서 둘, 이웃은 마지막에만 선다", () => {
    const catalog = [picture("cat_a", "마감"), picture("cat_b", "마감"), picture("cat_c", "급해"), picture("fox_a", "급해")];
    const previous = [picture("cat_z", "커피"), picture("dog_z", "커피")];
    const index = indexExpressionSuggest([...catalog, ...previous, picture("dog_y", "주말")]);
    expect(ids(expressionSuggestLine(index, deadline, {}, { previous }).items)).toEqual(["cat_a", "cat_b", "dog_z", "fox_a"]);
    expect(ids(expressionSuggestLine(index, deadline, {}, { previous, muted: ["urgent"] }).items)).toEqual(["cat_a", "cat_b", "dog_z"]);
  });
});

describe("업무 답변의 경계", () => {
  it("다른 말끝과 띄어쓰기에서도 같은 상황을 찾는다", () => {
    for (const [key, variants] of [
      ["reschedule", ["미팅 시간을 바꿀 수 있을까요", "회의를 미뤄도 될까요", "10분만 미뤄용"]],
      ["reschedule", ["회의를 내일로 미룰까요", "미팅 다음 주로 옮겨도 될까요", "회의 시간 10분만 미뤄요"]],
      ["mute", ["지금은 통화가 어렵습니다", "마이크가 꺼져 있습니다", "채팅으로 할게용"]],
      ["enroute", ["지금 가고 있어여", "달려가는 중입니다", "10분 후 도착해요"]],
      ["lunch", ["오늘 점심 뭐 시킬까요", "저메추 부탁드려요", "메뉴 추천해 주실래요"]],
      ["coffee", ["카페인 충전 중입니다", "커피 마시러 가실래요", "카페인이 필요해용"]],
      ["melted", ["녹아내렸네요", "축 늘어졌습니다", "흐물흐물해졌어요"]],
      ["overtime", ["야근하고 있어요", "집에 못 갑니다", "오늘도 야근각"]],
      ["commute", ["사무실에 도착했어요", "자리로 돌아왔습니다", "복귀했어용"]],
      ["vacation", ["연차 마렵네요", "오전 반차 냈습니다", "반반차 쓸게요"]],
      ["sick", ["몸이 안 좋아서 쉴게요", "병가 냈어요", "아파서 하루 쉴게요"]],
      ["salute", ["분부를 받들겠습니다", "명령을 받들겠다", "넵 대장님"]],
      ["fine", ["괜찮을 것 같네요", "ㄱㅊㄱㅊ", "괜찮을 거 같아요"]],
      ["encouragement", ["그럴 수도 있잖아요", "누구나 실수할 수 있죠"]],
      ["urgent", ["얼른 해 주세용", "빨리 좀 해 줘요", "ㅃㄹㅃㄹ"]],
      ["nudge", ["확인해 주셨나요", "혹시 확인해 보셨을까요", "읽어 보셨어요"]],
      ["deadline", ["마감까지 시간이 없네요", "발등에 불 떨어졌어요", "마감이 다가왔습니다"]],
      ["review", ["PR 한 번 봐 주세요", "피알 좀 봐 줘"]],
      ["red", ["CI 깨졌어요", "CI 실패했습니다"]],
    ] as const) {
      for (const variant of variants) {
        for (const text of [variant, variant.replaceAll(" ", "")]) {
          expect(read(text)?.meaning, text).toBe(key);
          expect(expressionMeaningForTag(text), text).toBe(key);
        }
      }
    }
  });

  it("영어 답변은 등록한 단어 경계를 지킨다", () => {
    for (const [text, key] of [
      ["NP", "anytime"], ["omw", "enroute"], ["GG", "praise"], ["gm!", "hello"],
      ["My   bad!", "myfault"], ["You’re on mute", "mute"], ["On my wayㅋㅋ", "enroute"],
    ]) {
      expect(read(text)?.meaning, text).toBe(key);
      expect(expressionMeaningForTag(text), text).toBe(key);
    }
    for (const text of ["n p", "my-bad", "m ybad", "np-hard", "not on my way", "@my bad", "https://host/my bad"]) {
      expect(read(text), text).toBeNull();
    }
  });

  it("짧은 답변은 단독으로만 읽고 이름말은 손이 쉬기를 기다린다", () => {
    for (const text of ["도착", "취소", "시간", "갈게요", "왔어요", "살았다", "축", "벽", "아아아"]) {
      expect(read(text), text).not.toBeNull();
      expect(read("자료 " + text), text).toBeNull();
      expect(readExpressionSuggestText(text + " 자료", text.length, empty, true).word, text).toBeNull();
    }
    for (const text of ["도착", "취소", "시간", "축", "벽", "아아아", "반차", "음소거", "회의 취소", "가는 중"]) {
      expect(read(text)?.sure, text).toBe(false);
    }
    for (const text of ["안녕히", "작업중지", "작업 중지", "서버 과부하", "배터리 방전", "퇴근 못 해요",
      "전단 배포", "카드 승인", "결제 취소", "주문 취소됐어요", "날짜를 읽어 주시겠어요?",
      "내일 갈게요오", "문자가 왔어요오", "나무가 살았다아", "다른 아아아ㅠㅠ"]) {
      expect(read(text), text).toBeNull();
    }
    for (const [text, key] of [
      ["안녕히 가세요", "bye"], ["작업 중지해 주세요", "stop"], ["업무 과부하", "overload"],
      ["launch", "launch"], ["축하", "congrats"], ["집중", "focus"], ["눈치", "peek"], ["택배 도착", "parcel"],
    ]) expect(read(text)?.meaning, text).toBe(key);
  });

  it("띄어쓰기·말끝·웃음과 눈물이 달라져도 긴 구절의 뜻을 먼저 읽는다", () => {
    for (const [key, variants] of [
      ["volunteer", ["제가 해 둘게요", "제가해놓을게용", "내가 해 볼께", "제가 맡아 볼게요ㅋㅋ"]],
      ["checking", ["확인해 보는 중입니다", "검토하고 있어요", "살펴보고 있슴다", "확인 중이에용"]],
      ["working", ["하고 있어여", "작업하는 중이야", "처리 중입니다", "작업중임"]],
      ["later", ["이따가 답장할게요", "좀 있다 볼게", "확인하고 답드릴게요"]],
      ["sent", ["보내 드렸습니다", "올려 놨어요", "전송했어용"]],
      ["success", ["해냈습니다", "드디어 해냈어", "성공했어용"]],
      ["laugh", ["빵 터졌어요", "빵터졌습니다", "웃음 터졌어요"]],
      ["down", ["서버가 죽었네요", "서버 터졌습니다", "서버가 뻗었어요ㅠㅠ"]],
      ["confused", ["이해가 잘 안 돼요", "이해를 못 했어요", "이해가 안 됩니다"]],
      ["againplease", ["다시 해 주세용", "한 번만 더 해 줘요", "다시 시도해 주실래요"]],
    ] as const) {
      for (const variant of variants) {
        for (const text of [variant, variant.replaceAll(" ", "")]) expect(read(text)?.meaning, text).toBe(key);
      }
    }
  });

  it("같은 꼬리표가 있어도 단독 답변을 문장 끝에서 떼어 읽지 않는다", () => {
    for (const [prefix, reply] of [
      ["이 번호가", "맞아요"], ["내일 사무실로", "와"], ["마지막", "음"], ["그 부분은 내일", "할게요"],
      ["시안", "최종"], ["로그인", "성공"], ["설정 위치는", "여기요"], ["힘내기", "싫다"],
      ["거의", "안 됨"], ["늦은", "점심"], ["빨리", "퇴근"], ["모집", "마감"], ["길", "막힘"],
      ["test", "pass"], ["position", "fixed"], ["git", "remote"],
    ]) {
      const index = indexExpressionSuggest([{ id: "x", name: "fox", displayName: "", tags: [reply] }]);
      expect(read(reply), reply).not.toBeNull();
      for (const text of [prefix + " " + reply, prefix + " " + reply.replaceAll(" ", "")]) {
        expect(read(text), text).toBeNull();
        expect(readExpressionSuggestText(text, null, index, true).word, text).toBeNull();
      }
    }
  });

  it("「안 해요」는 단독 답변일 때만 거절이고, 「검토해 볼게요」는 나중에 답한다는 말이다", () => {
    for (const text of ["안 해요", "안해용"]) expect(read(text)?.meaning, text).toBe("refuse");
    for (const text of ["기대는 안 해요", "그건 안 해요", "걱정 안 해요"]) expect(read(text), text).toBeNull();
    for (const text of ["검토해 볼게요", "이따 검토해 볼게용", "검토할게요", "검토해 보겠습니다", "검토하겠습니다"]) {
      for (const one of [text, text.replaceAll(" ", "")]) expect(read(one)?.meaning, one).toBe("later");
    }
    for (const text of ["검토 자료", "검토한 내용"]) expect(read(text), text).toBeNull();
  });

  it("물음과 자음이 붙은 일반 낱말은 건너뛰고 배포와 명사형은 기다린다", () => {
    for (const text of ["괜찮나요", "괜찮나요?", "괜찮아요?", "정말 괜찮아요?", "ㅋㅋ오톡", "ㅅㄱ표시", "ㄱㄱ목록"]) {
      expect(read(text), text).toBeNull();
    }
    for (const text of ["월요일 배포", "나중 배포", "작업 중", "확인 중", "전송 완료", "보냈음", "최종", "성공", "시험 빨강"]) {
      expect(read(text)?.sure, text).toBe(false);
    }
  });
});

it("답변과 진행 상황은 띄어쓰기와 무관하게 같은 뜻으로 읽는다", () => {
  for (const [text, key] of [
    ["맞아요", "agree"], ["저도요", "agree"], ["제가 할게요", "volunteer"], ["확인 중이에요", "checking"],
    ["하는 중이에요", "working"], ["시작할게요", "start"], ["ㄱㄱ", "start"], ["보냈어요", "sent"],
    ["올렸어요", "sent"], ["진짜 최종", "final"], ["드디어", "success"], ["해냈어요", "success"],
    ["환영해요", "welcome"], ["별말씀을요", "anytime"], ["질문 있어요", "question"], ["링크 주세요", "share"],
    ["이따 볼게요", "later"], ["제 실수예요", "myfault"], ["얼른 나으세요", "getwell"], ["안아 줄게요", "hug"],
    ["굿잡", "praise"], ["와", "surprise"], ["진짜요?", "really"], ["답이 없네요", "silence"],
    ["할 일이 산더미", "overload"], ["오픈했어요", "launch"], ["시험 초록", "green"], ["다시 해 줘", "againplease"],
    ["멈춰", "stop"], ["허락할게", "allow"], ["농담이에요", "joke"], ["지금 확인하는 중입니다", "checking"],
    ["방금 보내 드렸어요", "sent"], ["지금 하고 있어요", "working"], ["이건 제가 할게요", "volunteer"],
  ]) {
    for (const variant of [text, text.replaceAll(" ", "")]) expect(read(variant)?.meaning, variant).toBe(key);
  }
  expect(readExpressionSuggestText("맞아요 그 번호가", 2, empty, true).word).toBeNull();
  expect(readExpressionSuggestText("오늘 진심", null, indexExpressionSuggest([
    { id: "a", name: "fox_a", displayName: "", tags: ["진심"] },
  ]), true).word).toMatchObject({ keyword: "진심" });
});
