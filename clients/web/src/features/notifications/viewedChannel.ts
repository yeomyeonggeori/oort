// =============================================================================
// 주소가 아닌 자리에서 보고 있는 대화 (#8125). 「바로 시키기」 칸은 1:1 대화를 열지 않고 그 답을 보여 준다. 알림 판정
// (`DesktopNotifications`)은 주소로 「보고 있는 대화」를 정하므로, 칸이 열려 있는 동안 여기에 적는다. 스레드 패널의
// `viewedThread`와 같은 규칙이다: 「창이 앞인가」는 판정이 따로 가지고, 여기는 열려 있는가만 안다.
// =============================================================================

let viewed: { readonly channelId: string } | null = null;

/** 칸이 이 대화를 보여 준다. 돌려주는 함수는 그만 보여 줌이다(다른 대화가 이어받았으면 지우지 않는다). */
export function viewChannel(channelId: string): () => void {
  const mine = { channelId };
  viewed = mine;
  return () => {
    if (viewed === mine) viewed = null;
  };
}

export function isChannelViewed(channelId: string): boolean {
  return viewed !== null && viewed.channelId.toLowerCase() === channelId.toLowerCase();
}
