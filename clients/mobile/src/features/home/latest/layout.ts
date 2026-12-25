/**
 * 새 홈(답할 것 카드 · 「사람」 「채널」 두 칸, #8126)을 세우는가. 켜져 있어도 대화마다 마지막 글을 주는 서버에서만 서고, 그 길이 없는 옛 서버의 홈은
 * 채널 · DM 묶음 그대로다(`useLatestConversations`). 꺼지면 이 폴더의 읽기(`conversations/latest` · 고정 · 도는 일)도 나가지 않는다. 끄는 곳은 캡처 하네스뿐이다.
 */
export const LATEST_HOME = {on: true};
